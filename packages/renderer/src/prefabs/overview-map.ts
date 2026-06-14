import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  type StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";
import type { MapNode, OverviewMapProps, PlanItem } from "@tuitor/schemas";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";
import { cueLine, REVISIT_CUE } from "./cue";

// Overview-map Prefab (slice R3; catalog §4 — the persistent surface a long-running curriculum keeps
// pinned). A small node-link map of the territory with a moving "you are here" marker, plus the plan
// checklist (the Syllabus rendered as progress). This is the curriculum's spine made visible (§3b):
// the agent moves the marker and advances the checklist by re-mounting the panel with new props (the
// persistent panel is re-mounted on each refresh, the same posture the pinned status bar takes). A
// node-link map has no canonical char-grid embedding, so the renderer lays it out as a deterministic
// adjacency listing: each node once with its out-edges beneath, the `youAreHere` node marked ◉ and
// bold, the checklist below with done/in-progress/untouched glyphs. Determinism: a frame is a pure
// function of the props (and the revisit cursor), so a base map and a map with the cursor moved
// snapshot stably. The ladder lands: a render that throws falls to the mechanical markdown outline
// (mapMarkdown).
//
// Revisit (G13/I3 — back-navigation across the lesson): when the live driver wires `onRevisit`, the
// map becomes the revisit SURFACE — focusable, with a cursor over the plan checklist ([↑↓]) and an
// [enter] that re-opens the selected prior Concept (which wakes the agent to re-teach it). Without
// `onRevisit` (a refresh-only re-mount, playback, or a planless map) it stays display-only and
// unfocusable, exactly as before — the cursor and the revisit cue appear only on the live path.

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
  mount({ ctx, props, onRevisit }) {
    return new OverviewMapRenderable(ctx, props, onRevisit);
  },
};

class OverviewMapRenderable extends BoxRenderable {
  // The plan rows the revisit cursor walks (in declared order); empty when there is no plan (the map
  // is then display-only — nothing to revisit). Public-readable so a test can assert the selection.
  private readonly rows: PlanItem[];
  // The selected plan row the [enter] revisit re-opens. Public for tests.
  cursor = 0;
  // Whether this mount is a live revisit surface (onRevisit wired): only then is the map focusable,
  // shows the cursor + revisit cue, and takes keys. A refresh-only/playback mount stays display-only.
  private readonly revisitable: boolean;
  // The plan checklist row — the only child re-stamped (its cursor moves); held so redrawPlan restamps
  // it in place. The map body + cue are static once drawn, so they are added without a held handle.
  private planTextView: TextRenderable | undefined;

  constructor(
    ctx: RenderContext,
    props: OverviewMapProps,
    private readonly onRevisit?: (concept: string) => void,
  ) {
    const rows = props.plan ?? [];
    const revisitable = onRevisit !== undefined && rows.length > 0;
    super(ctx, {
      id: "overview-map",
      border: true,
      borderColor: theme.border,
      title: props.title ?? "map",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: revisitable,
      focusedBorderColor: theme.accent,
    });
    this.rows = rows;
    this.revisitable = revisitable;
    try {
      this.add(new TextRenderable(ctx, { wrapMode: "none", content: mapText(props) }));
      if (rows.length > 0) {
        this.planTextView = new TextRenderable(ctx, {
          wrapMode: "none",
          content: this.planContent(),
        });
        this.add(this.planTextView);
      }
      // The revisit cue (G13/I3): only on the live revisit surface, and always carrying the standing
      // "[tab] message tutor" affordance (cueLine) so the tutor stays reachable while the map has focus.
      if (revisitable) {
        this.add(new TextRenderable(ctx, { content: cueLine(REVISIT_CUE) }));
      }
    } catch {
      // The mechanical markdown floor — the panel always shows something, never a blank.
      this.add(
        new TextRenderable(ctx, {
          wrapMode: "word",
          content: { chunks: [fg(theme.text)(mapMarkdown(props))] } as StyledText,
        }),
      );
    }
    if (revisitable) this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    // The cursor walks with [↑↓] (and shift-tab as the reverse synonym). Plain [tab] is deliberately
    // NOT bound: it is the host's universal "[tab] message tutor" cycle (the cue this map itself shows),
    // so consuming it here would break the one consistent affordance — the learner Tabs OFF the map to
    // reach the tutor, and walks the cursor with the arrows.
    if (k.name === "up" || (k.name === "tab" && k.shift)) {
      this.cursor = (this.cursor - 1 + this.rows.length) % this.rows.length;
      this.redrawPlan();
    } else if (k.name === "down") {
      this.cursor = (this.cursor + 1) % this.rows.length;
      this.redrawPlan();
    } else if (k.name === "return") {
      // Revisit the selected prior Concept (G13/I3): wakes the agent to re-open it (the renderer cannot
      // re-author a past Concept's widgets). The concept id is the durable handle the agent indexes by.
      const concept = this.rows[this.cursor]?.concept;
      if (concept) this.onRevisit?.(concept);
    }
  }

  private redrawPlan(): void {
    if (this.planTextView) this.planTextView.content = this.planContent();
  }

  // The plan checklist content at the current cursor (revisit surface) or with no cursor (display-only).
  private planContent(): StyledText {
    return planText(this.rows, this.revisitable ? this.cursor : -1);
  }
}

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

// The plan checklist. `cursor` is the revisit-selected row on the live revisit surface (G13/I3),
// marked with a leading "▸" and bold so the learner sees what an [enter] would re-open; -1 (the
// default / display-only mount) draws no cursor, so the refresh-only re-mount snapshots exactly as
// before.
function planText(plan: PlanItem[], cursor = -1): StyledText {
  const chunks: TextChunk[] = [dim("\nplan\n")];
  plan.forEach((item, i) => {
    const glyph = PLAN_GLYPH[item.status];
    const color =
      item.status === "done"
        ? theme.correct
        : item.status === "in_progress"
          ? theme.accent
          : theme.muted;
    const selected = i === cursor;
    chunks.push(selected ? bold(fg(theme.accent)("▸ ")) : plain("  "));
    chunks.push(fg(color)(`${glyph} `));
    chunks.push(
      selected || item.status === "in_progress"
        ? bold(fg(theme.text)(item.label))
        : fg(theme.text)(item.label),
    );
    chunks.push(plain("\n"));
  });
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
