import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { MapNode, OverviewMapProps, PlanItem } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Overview-map Prefab (slice R3; catalog §4 — the persistent surface a long-running curriculum keeps
// pinned). A small node-link map of the territory with a moving "you are here" marker, plus the plan
// checklist (the Syllabus rendered as progress). This is the curriculum's spine made visible (§3b):
// the agent moves the marker and advances the checklist by re-mounting the panel with new props (the
// persistent panel is re-mounted on each refresh, the same posture the pinned status bar takes — the
// map is display-only, never a Tab target). A node-link map has no canonical char-grid embedding, so
// the renderer lays it out as a deterministic adjacency listing: each node once with its out-edges
// beneath, the `youAreHere` node marked ◉ and bold, the checklist below with done/in-progress/
// untouched glyphs. Determinism: a frame is a pure function of the props, so a base map and a map
// with the cursor moved snapshot stably. The ladder lands: a render that throws falls to the
// mechanical markdown outline (mapMarkdown).

export type { OverviewMapProps } from "@tuitor/schemas";

export const overviewMapPrefab: PrefabDef<OverviewMapProps> = {
  manifest: prefabManifest({
    name: "overview-map",
    description:
      "A persistent territory map with a moving 'you are here' marker and the plan checklist.",
    propsSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        nodes: { type: "array", items: { type: "object" } },
        edges: { type: "array", items: { type: "object" } },
        youAreHere: { type: "string" },
        plan: { type: "array", items: { type: "object" } },
      },
      required: ["version", "nodes", "edges"],
    },
    events: [],
  }),
  mount({ ctx, props }) {
    const root = new BoxRenderable(ctx, {
      id: "overview-map",
      border: true,
      borderColor: theme.border,
      title: props.title ?? "map",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
    });
    try {
      root.add(new TextRenderable(ctx, { wrapMode: "none", content: mapText(props) }));
      if (props.plan && props.plan.length > 0) {
        root.add(new TextRenderable(ctx, { wrapMode: "none", content: planText(props.plan) }));
      }
    } catch {
      // The mechanical markdown floor — the panel always shows something, never a blank.
      root.add(
        new TextRenderable(ctx, {
          wrapMode: "word",
          content: { chunks: [fg(theme.text)(mapMarkdown(props))] } as StyledText,
        }),
      );
    }
    return root;
  },
};

// The node-link map as a deterministic adjacency listing: each node once (in declared order), the
// `youAreHere` node marked ◉ + bold accent, a "dim" node de-emphasized, a "highlight" node bold; the
// out-edges of each node listed beneath with a └→ connector. No 2D embedding (no canonical char-grid
// layout) — stable and readable beats a flapping pseudo-layout.
function mapText(props: OverviewMapProps): StyledText {
  const byId = new Map(props.nodes.map((n) => [n.id, n] as const));
  const chunks: TextChunk[] = [];
  const marker = (n: MapNode): TextChunk => {
    const here = n.id === props.youAreHere;
    if (here) return bold(fg(theme.accent)(`◉ ${n.label}`));
    if (n.state === "highlight") return bold(fg(theme.title)(`○ ${n.label}`));
    if (n.state === "dim") return dim(`○ ${n.label}`);
    return fg(theme.text)(`○ ${n.label}`);
  };
  for (const n of props.nodes) {
    chunks.push(marker(n), plain("\n"));
    for (const e of props.edges.filter((edge) => edge.from === n.id)) {
      const to = byId.get(e.to);
      chunks.push(fg(theme.border)("  └→ "), fg(theme.muted)(to?.label ?? e.to), plain("\n"));
    }
  }
  return { chunks: chunks.length > 0 ? chunks : [dim("(empty map)\n")] } as StyledText;
}

// One glyph per plan status — the Syllabus as progress (done ▣, in progress ▶, untouched ☐).
const PLAN_GLYPH: Record<PlanItem["status"], string> = {
  done: "▣",
  in_progress: "▶",
  untouched: "☐",
};

function planText(plan: PlanItem[]): StyledText {
  const chunks: TextChunk[] = [dim("\nplan\n")];
  for (const item of plan) {
    const glyph = PLAN_GLYPH[item.status];
    const color =
      item.status === "done"
        ? theme.correct
        : item.status === "in_progress"
          ? theme.accent
          : theme.muted;
    chunks.push(fg(color)(`${glyph} `));
    chunks.push(
      item.status === "in_progress" ? bold(fg(theme.text)(item.label)) : fg(theme.text)(item.label),
    );
    chunks.push(plain("\n"));
  }
  return { chunks } as StyledText;
}

function plain(s: string): TextChunk {
  return fg(theme.text)(s);
}

// Mechanical markdown degradation (the bottom of the ladder for the map): the nodes (the marked one
// flagged "you are here"), the edges, and the plan checklist, as plain markdown. No model; it always
// succeeds. Exported so the degrade-to-markdown landing is assertable.
export function mapMarkdown(props: OverviewMapProps): string {
  const byId = new Map(props.nodes.map((n) => [n.id, n.label] as const));
  const out: string[] = [`**${props.title ?? "map"}**`];
  for (const n of props.nodes) {
    const here = n.id === props.youAreHere ? " — you are here" : "";
    out.push(`- ${n.label}${here}`);
  }
  for (const e of props.edges) {
    out.push(`  - ${byId.get(e.from) ?? e.from} → ${byId.get(e.to) ?? e.to}`);
  }
  if (props.plan && props.plan.length > 0) {
    out.push("", "plan:");
    for (const item of props.plan) {
      const mark = item.status === "done" ? "[x]" : item.status === "in_progress" ? "[~]" : "[ ]";
      out.push(`- ${mark} ${item.label}`);
    }
  }
  return out.join("\n");
}
