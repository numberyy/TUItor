import {
  BoxRenderable,
  bold,
  dim,
  fg,
  type KeyEvent,
  type RenderContext,
  ScrollBoxRenderable,
  type StyledText,
  TextRenderable,
} from "@opentui/core";
import type { DispatchClient } from "../client";
import { type PrefabDef, prefabManifest } from "../prefab";
import { theme } from "../theme";

// Component-review Prefab (P1-6; ADR-0019/0020/0027 dec 3). The trust model's renderer-side
// review-to-unlock: in a RESTRICTED session a fresh quarantined Generated Component is Refused at mount
// with `approveComponent` as the alternative — but the agent has no approveComponent tool (C1) and the
// learner had no way to act, so T3 was dead in exactly the sessions where the trust ladder matters. This
// widget is the human review gate: it shows the component's identity and FULL source, and on [y] calls
// `approveComponent` (the renderer-only route) to add it to this session's in-memory approval envelope so
// the agent's re-mount clears. When the session was Restricted by an ingested source (trustPath set), it
// ALSO offers [a] "approve & always trust this source" (ADR-0027 slice 4): approve this component for the
// session AND persist that source path so the NEXT session ingesting it opens Trusted (skips the pane).
// [n]/[esc] declines (nothing approved). The widget decides no pedagogy and no policy — it shows the
// source the human must read and reports their verdict; the daemon holds the session approval (scoped to
// the session, dropped at close — every component is reviewed every time, ADR-0019/0027 — no persisted
// approved-hash) and the per-source-path always-trust list. Persisting trust is a HUMAN act here (the
// always-trust routes are renderer-only): a malicious file can never trust itself. The `onResolve`
// callback lets the live driver re-drive the mount the moment the human approves, without a model round-trip.

export type ComponentReviewProps = {
  // The component identity the trust check named when it Refused the mount.
  name: string;
  version: string;
  // The EXACT module source the daemon's Refusal carried — what the human reads and what
  // `approveComponent` records against the id (C2), so unreviewed code never mounts under a reviewed
  // identity. The mount check re-verifies the agent's artifact carries this same source.
  source: string;
  // The outside-source path that Restricted this session, when an ingest set one (ADR-0027 slice 4).
  // Present → the pane offers [a] "approve & always trust this source", which persists this path
  // (trustSource) so the next session ingesting it opens Trusted. Absent (a paste/memory_out
  // restriction has no single path) → only [y] session-scoped approve is offered. Persisting trust
  // here is the human's decision, never the agent's: trustSource is a renderer-only route.
  trustPath?: string;
  // Called once with the human's verdict after the daemon answered (approve → true, decline → false), so
  // the live driver can re-drive the now-approved mount (or drop the review pane). Optional so a golden
  // test can mount the bare widget.
  onResolve?: (approved: boolean) => void;
};

export const componentReviewPrefab: PrefabDef<ComponentReviewProps> = {
  manifest: prefabManifest({
    name: "component-review",
    description:
      "A review-to-unlock pane showing a quarantined component's source for the human's approve/decline.",
    propsSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        version: { type: "string" },
        source: { type: "string" },
        trustPath: { type: "string" },
      },
      required: ["name", "version", "source"],
    },
    events: [{ name: "reviewed", payloadSchema: { type: "object" } }],
  }),
  mount({ ctx, props, client }) {
    return new ComponentReviewRenderable(ctx, props, client);
  },
};

class ComponentReviewRenderable extends BoxRenderable {
  private resolved = false;
  private busy = false;
  private readonly statusLine: TextRenderable;

  constructor(
    ctx: RenderContext,
    private readonly props: ComponentReviewProps,
    private readonly client: DispatchClient,
  ) {
    super(ctx, {
      id: `component-review-${props.name}@${props.version}`,
      border: true,
      borderColor: theme.wrong,
      title: "review unreviewed component",
      titleColor: theme.title,
      flexDirection: "column",
      width: "100%",
      paddingLeft: 1,
      paddingRight: 1,
      focusable: true,
    });
    this.add(
      new TextRenderable(ctx, {
        wrapMode: "word",
        content: {
          chunks: [
            bold(fg(theme.text)(`${props.name}@${props.version}`)),
            dim("  (Restricted session — runs no unreviewed code, ADR-0019/0027)"),
          ],
        } as StyledText,
      }),
    );
    // The full source in a bounded scroll box — the human must be able to READ what they approve. A long
    // module scrolls rather than blowing past the pane; the source is shown verbatim, never elided.
    const sourceBox = new ScrollBoxRenderable(ctx, {
      width: "100%",
      maxHeight: 12,
      scrollY: true,
      flexShrink: 1,
    });
    for (const line of props.source.split("\n")) {
      sourceBox.add(
        new TextRenderable(ctx, {
          content: { chunks: [fg(theme.muted)(line.length > 0 ? line : " ")] } as StyledText,
        }),
      );
    }
    this.add(sourceBox);
    // The choices: [y] approve for this session, [n] decline, and — only when an ingested source
    // Restricted this session (trustPath set) — [a] approve AND always trust that source so the next
    // session ingesting it opens Trusted (ADR-0027 slice 4). A paste/memory_out restriction has no
    // single path to vouch for, so [a] is hidden there.
    this.statusLine = new TextRenderable(ctx, {
      content: {
        chunks: [
          dim(
            props.trustPath
              ? "approve and mount? [y] yes  [a] approve & always trust this source  [n] no"
              : "approve and mount? [y] yes  [n] no",
          ),
        ],
      } as StyledText,
    });
    this.add(this.statusLine);
    this.onKeyDown = (k) => this.handleKey(k);
  }

  private handleKey(k: KeyEvent): void {
    if (this.busy || this.resolved) return;
    if (k.name === "y") void this.run(() => this.decide(true, false));
    // [a] approve AND always trust the source — only when an ingested source Restricted this session
    // (a path to vouch for). Ignored otherwise, so a stray [a] on a paste-restriction pane is a no-op.
    else if (k.name === "a" && this.props.trustPath !== undefined)
      void this.run(() => this.decide(true, true));
    else if (k.name === "n" || k.name === "escape") void this.run(() => this.decide(false, false));
  }

  // Run one async decision with the busy latch and a loud failure surface — a rejected Dispatch call can
  // never wedge the widget; the rejection shows on the status line, never swallowed by the `void` caller.
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await action();
    } catch (e) {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`review failed: ${(e as Error).message}`)],
      } as StyledText;
    } finally {
      this.busy = false;
    }
  }

  // Exactly one verdict per pane (`resolved`/`busy` latch a double-press). Approve → call approveComponent
  // (the renderer-only review-to-unlock) with the EXACT source the human read (C2); a Refusal is rendered
  // verbatim and leaves the pane un-resolved (nothing was approved). When `alwaysTrust` (the [a] choice),
  // also persist the source path via trustSource AFTER the approve lands, so the next session ingesting it
  // opens Trusted (ADR-0027 slice 4) — but always-trust NEVER widens this approval: the same component is
  // approved for this session, only the SOURCE is remembered. Decline approves nothing. Either way
  // `onResolve` fires so the live driver re-drives the mount or drops the pane.
  private async decide(approve: boolean, alwaysTrust: boolean): Promise<void> {
    if (!approve) {
      this.resolved = true;
      this.statusLine.content = {
        chunks: [fg(theme.muted)("declined — not mounted")],
      } as StyledText;
      this.props.onResolve?.(false);
      return;
    }
    const res = (
      await this.client.call({
        method: "approveComponent",
        params: { name: this.props.name, version: this.props.version, source: this.props.source },
      })
    ).result;
    if (res.outcome === "refusal") {
      this.statusLine.content = { chunks: [fg(theme.muted)(res.refusal.reason)] } as StyledText;
      return;
    }
    if (res.outcome === "error") {
      this.statusLine.content = {
        chunks: [fg(theme.wrong)(`review failed: ${res.error.message}`)],
      } as StyledText;
      return;
    }
    // Persist the source path AFTER the session approval landed (ADR-0027 slice 4). Only the human
    // reaches this — trustSource is renderer-only — so a malicious file can never trust itself. A
    // trustSource Refusal/error surfaces verbatim and leaves the pane un-resolved, so the component is
    // NOT mounted on a half-applied always-trust (the human can retry [y] to just approve this session).
    if (alwaysTrust && this.props.trustPath !== undefined) {
      const t = (
        await this.client.call({
          method: "trustSource",
          params: { path: this.props.trustPath },
        })
      ).result;
      if (t.outcome === "refusal") {
        this.statusLine.content = { chunks: [fg(theme.muted)(t.refusal.reason)] } as StyledText;
        return;
      }
      if (t.outcome === "error") {
        this.statusLine.content = {
          chunks: [fg(theme.wrong)(`always-trust failed: ${t.error.message}`)],
        } as StyledText;
        return;
      }
    }
    this.resolved = true;
    this.statusLine.content = {
      chunks: [
        fg(theme.correct)(
          alwaysTrust
            ? "approved & source always trusted — mounting"
            : "approved for this session — mounting",
        ),
      ],
    } as StyledText;
    this.props.onResolve?.(true);
  }
}
