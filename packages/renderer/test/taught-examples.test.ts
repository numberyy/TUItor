import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MANIFEST_VERSION, type Manifest } from "@tuitor/schemas";
// Test-only reach across the package boundary: the taught examples LIVE in the agent package's tool
// descriptions, but only the renderer can prove they still mount. A relative import (not a package
// dep) keeps @tuitor/renderer's dependency graph honest — the product code never needs the agent.
import { TUTORING_TOOLS } from "../../agent/src/tools";
import { type ComponentCrash, PluginHost } from "../src/plugin-host";
import { setupRenderer } from "./helpers";

// Taught-example integrity (T3): the generateComponent tool description embeds a "MINIMAL CORRECT
// EXAMPLE" and an "ANIMATION EXAMPLE" as literal source the agent is taught to imitate. If opentui's
// API drifts (a renamed option, a changed StyledText shape), the tutor keeps teaching itself broken
// patterns and every generated component floors — with no test going red anywhere. These tests
// extract the two example sources FROM THE DESCRIPTION TEXT at test time and mount them through the
// real PluginHost with the real temp-file loader (the same loader shape live.ts uses, so bare
// @opentui/core imports resolve). Zero-token: the description string is data; no model is called.

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

// Pull one backtick-quoted example out of the description. Throws loudly if the marker or the
// backtick framing drifts — a reworded description must come back here and keep the guard alive,
// not silently stop testing the taught source.
function extractExample(marker: "MINIMAL CORRECT EXAMPLE" | "ANIMATION EXAMPLE"): string {
  const gen = TUTORING_TOOLS.find((t) => t.method === "generateComponent");
  if (!gen) throw new Error("generateComponent tool missing from TUTORING_TOOLS");
  const m = new RegExp(`${marker} — \`([^\`]+)\``).exec(gen.description);
  if (!m?.[1]) {
    throw new Error(
      `could not extract the "${marker}" source from the generateComponent description — ` +
        "the taught example drifted out from under this integrity test; re-anchor the regex",
    );
  }
  return m[1];
}

// The animation example is taught as a continuation of the minimal one (the description states the
// canonical import earlier), so it carries no import line of its own. Prepend the minimal example's
// import when absent — asserting the minimal example really does open with the canonical import, so
// a drift there fails here too.
function animationSource(): string {
  const src = extractExample("ANIMATION EXAMPLE");
  if (src.includes('"@opentui/core"')) return src;
  const imp = /^import [^;]+ from "@opentui\/core";/.exec(
    extractExample("MINIMAL CORRECT EXAMPLE"),
  );
  if (!imp)
    throw new Error("the MINIMAL CORRECT EXAMPLE no longer opens with the @opentui/core import");
  return `${imp[0]}\n${src}`;
}

function manifest(name: string): Manifest {
  return {
    manifestVersion: MANIFEST_VERSION,
    name,
    version: "1.0.0",
    description: "A taught example that would have shown a card.",
    propsSchema: { type: "object" },
    events: [],
    capabilities: ["none"],
    provenance: { sessionId: "test-session", tainted: false },
  };
}

// The live loader shape (live.ts / the M5 e2e test in livedriver.test.ts): temp .tsx under
// import.meta.dir → file-URL dynamic import → rmSync finally. Rooted here so the example's bare
// `@opentui/core` import resolves against the workspace node_modules, exactly as in a real session.
const realLoad = async (source: string) => {
  const dir = mkdtempSync(join(import.meta.dir, ".tuitor-taught-"));
  const file = join(dir, "component.tsx");
  writeFileSync(file, source);
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
};

async function mountTaught(name: string, source: string, props?: unknown) {
  const setup = await setupRenderer(64, 18);
  disposers.push(() => setup.renderer.destroy());
  const crashes: ComponentCrash[] = [];
  const host = await PluginHost.mount(
    setup.renderer,
    { name, version: "1.0.0", source, manifest: manifest(name) },
    { handle: "taught", props, sink: () => {}, report: (c) => crashes.push(c), load: realLoad },
  );
  setup.renderer.root.add(host.root);
  await setup.renderOnce();
  return { setup, host, crashes };
}

// The static example must render its own text through the real loader — not the Floor. Mutation-check:
// break any taught API use in the description (e.g. rename `content` or the fg() chunk shape) and the
// mount crashes → Floor → RED, i.e. the description can no longer drift silently.
test("the taught MINIMAL CORRECT EXAMPLE mounts and renders its text (taught-example integrity)", async () => {
  const { setup, host, crashes } = await mountTaught(
    "taught-static",
    extractExample("MINIMAL CORRECT EXAMPLE"),
    { label: "TAUGHT-LABEL" },
  );
  expect(crashes).toEqual([]);
  expect(host.isFloored()).toBe(false);
  const f = setup.captureCharFrame();
  // The example reads props.label and renders it — the exact pattern the agent is taught.
  expect(f).toContain("TAUGHT-LABEL");
  expect(f).not.toContain("would have shown a card");
});

// The animation example must render AND advance: PluginHost bumps its frame counter once per driven
// frame and the taught tick swaps content at Math.floor(frame / 8), so driving past frame 8 must
// replace "frame 0 art" with "frame 1 art". Mutation-check: break the taught content-swap shape
// (`body.content = { chunks: [...] }`) and the tick throws → Floor → RED; freeze the frame counter
// and the content never changes → RED.
test("the taught ANIMATION EXAMPLE mounts, renders, and advances frames (taught-example integrity)", async () => {
  const { setup, host, crashes } = await mountTaught("taught-anim", animationSource());
  expect(host.isFloored()).toBe(false);
  const before = setup.captureCharFrame();
  expect(before).toContain("frame 0 art"); // the precomputed frames[0] rendered
  // One frame already ran in mountTaught; drive 11 more (frame counter → 12), crossing the
  // frame/8 threshold into frames[1] with margin, while staying below the frames[2] boundary at 16.
  for (let i = 0; i < 11; i++) await setup.renderOnce();
  expect(crashes).toEqual([]); // the tick survived every supervised frame
  expect(host.isFloored()).toBe(false);
  const after = setup.captureCharFrame();
  expect(after).toContain("frame 1 art"); // the swap fired — the animation actually advances
  expect(after).not.toContain("frame 0 art");
});
