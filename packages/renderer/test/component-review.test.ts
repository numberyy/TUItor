import { expect, test } from "bun:test";
import { Manifest } from "@tuitor/schemas";
import { type ComponentReviewProps, componentReviewPrefab } from "../src/prefabs/component-review";
import { mountInteractive, ScriptedClient, settle, setupRenderer } from "./helpers";

// Component-review widget tests (P1-6; ADR-0019/0020). The renderer-side review-to-unlock: in a TAINTED
// session a fresh quarantined Generated Component is Refused at mount with `approveComponent` as the
// alternative, and the agent has no approveComponent tool — so the LEARNER reviews the source and decides.
// Golden frames prove the identity + source + both choices render; the wiring tests prove [y] calls
// approveComponent with the EXACT reviewed source (C2), [n]/[esc] approve nothing, the decision is
// single-flight, a Refusal renders verbatim, and onResolve fires with the verdict. No tokens, no socket.

const SOURCE = `export const component = ({ ctx, container }) => {
  container.add(new BoxRenderable(ctx, { id: "x", border: true }));
};`;

const PROPS: ComponentReviewProps = {
  name: "viz",
  version: "1.0.0",
  source: SOURCE,
};

test("the component-review manifest propsSchema is consistent (required ⊆ properties)", () => {
  expect(() => Manifest.parse(componentReviewPrefab.manifest)).not.toThrow();
  const schema = componentReviewPrefab.manifest.propsSchema as {
    properties: Record<string, unknown>;
    required: string[];
  };
  for (const field of schema.required) {
    expect(Object.keys(schema.properties)).toContain(field);
  }
});

const WIDTHS = [40, 80, 120] as const;

for (const width of WIDTHS) {
  test(`golden component-review @ ${width} cols (identity + source + y/N shown)`, async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(width, 20);
    try {
      const root = componentReviewPrefab.mount({
        ctx: renderer,
        props: PROPS,
        client: new ScriptedClient(),
      });
      renderer.root.add(root);
      await renderOnce();
      const frame = captureCharFrame();
      expect(frame).toContain("viz@1.0.0"); // the identity the trust check named
      expect(frame).toContain("BoxRenderable"); // the source is shown verbatim for the human to read
      expect(frame).toContain("[y]"); // the approve affordance
      expect(frame).toContain("[n]"); // the decline affordance
      expect(frame).toMatchSnapshot();
    } finally {
      renderer.destroy();
    }
  });
}

test("[y] approves through approveComponent with the EXACT reviewed source (C2), and onResolve(true) fires", async () => {
  const client = new ScriptedClient([
    { method: "approveComponent", reply: { ok: { approved: "viz@1.0.0", session: "s" } } },
  ]);
  let resolved: boolean | undefined;
  const props = { ...PROPS, onResolve: (a: boolean) => (resolved = a) };
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    componentReviewPrefab,
    props,
    client,
  );
  mockInput.pressKey("y");
  await settle();
  await renderOnce();
  const call = client.last("approveComponent");
  // The approval carries the identity AND the exact source the human read (C2) — an approval unlocks one
  // reviewed source, not the name@version identity.
  expect(call?.params).toEqual({ name: "viz", version: "1.0.0", source: SOURCE });
  expect(resolved).toBe(true);
  expect(captureCharFrame()).toContain("approved");
  dispose();
});

test("[n] declines: approveComponent is never called and onResolve(false) fires", async () => {
  const client = new ScriptedClient();
  let resolved: boolean | undefined;
  const props = { ...PROPS, onResolve: (a: boolean) => (resolved = a) };
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    componentReviewPrefab,
    props,
    client,
  );
  mockInput.pressKey("n");
  await settle();
  await renderOnce();
  expect(client.count("approveComponent")).toBe(0); // nothing approved on a decline (ADR-0019)
  expect(resolved).toBe(false);
  expect(captureCharFrame()).toContain("declined");
  dispose();
});

test("[esc] also declines (a quick reject without reaching for n)", async () => {
  const client = new ScriptedClient();
  let resolved: boolean | undefined;
  const props = { ...PROPS, onResolve: (a: boolean) => (resolved = a) };
  const { renderer, dispose } = await mountInteractive(componentReviewPrefab, props, client);
  // Drive the escape key through the handler directly: the mock input's escape encoding is not a plain
  // {name:"escape"} keypress, so reach the pane's onKeyDown the way the live host's key routing does.
  const pane = renderer.root.getChildren()[0] as unknown as {
    onKeyDown?: (k: { name: string; ctrl: boolean; meta: boolean }) => void;
  };
  pane.onKeyDown?.({ name: "escape", ctrl: false, meta: false });
  await settle();
  expect(client.count("approveComponent")).toBe(0);
  expect(resolved).toBe(false);
  dispose();
});

test("the decision is single-flight — a double-press approves exactly once", async () => {
  const client = new ScriptedClient([
    { method: "approveComponent", reply: { ok: { approved: "viz@1.0.0", session: "s" } } },
  ]);
  const { mockInput, dispose } = await mountInteractive(componentReviewPrefab, PROPS, client);
  mockInput.pressKey("y");
  mockInput.pressKey("y");
  mockInput.pressKey("n");
  await settle();
  expect(client.count("approveComponent")).toBe(1);
  dispose();
});

test("a Refusal (no reviewed source on record) renders verbatim and leaves the pane un-resolved", async () => {
  const client = new ScriptedClient([
    {
      method: "approveComponent",
      reply: {
        refusal: {
          refused: "approveComponent",
          reason: "cannot approve viz@1.0.0: no reviewed source supplied and none stored",
          permitted: [],
        },
      },
    },
  ]);
  let resolved: boolean | undefined;
  const props = { ...PROPS, onResolve: (a: boolean) => (resolved = a) };
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    componentReviewPrefab,
    props,
    client,
  );
  mockInput.pressKey("y");
  await settle();
  await renderOnce();
  expect(captureCharFrame()).toContain("no reviewed source");
  expect(resolved).toBeUndefined(); // un-resolved: onResolve never fired, so a re-press can retry
  dispose();
});

test("a thrown Dispatch failure surfaces loudly on the status line, never wedges the widget", async () => {
  const client = new ScriptedClient([
    { method: "approveComponent", reply: { throws: "socket gone" } },
  ]);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    componentReviewPrefab,
    PROPS,
    client,
  );
  mockInput.pressKey("y");
  await settle();
  await renderOnce();
  expect(captureCharFrame()).toContain("review failed: socket gone");
  dispose();
});
