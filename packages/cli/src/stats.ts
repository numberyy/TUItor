import {
  type LibraryOverview,
  METRICS_MIN_ATTEMPTS,
  type OffloadingMetrics,
  type RetentionTrend,
} from "@tuitor/schemas";

// `tuitor stats` output (v0.2; roadmap 02 §5, doc 8/D-9). Pure formatter — the CLI reads the
// metrics over Dispatch and hands them here. Plain numbers, NO judgement copy: the dashboard
// reports, it does not scold. Below the attempt floor the rates are undefined — a 1/1
// immediate-reveal rate would read as 100% offloading, noise, not signal — so instead of a
// misleading rate the sparse state prints ONE honest block (see sparseLines), not the same
// per-metric apology repeated down the screen.

// One rate line: the number to 2dp as a percent, or the honest "not enough data" when undefined.
function rateLine(
  label: string,
  value: number | undefined,
  attempts: number,
  suffix = "%",
): string {
  if (value === undefined) {
    return `  ${label}: not enough data yet (${attempts}/${METRICS_MIN_ATTEMPTS} attempts)`;
  }
  const shown = suffix === "%" ? `${(value * 100).toFixed(1)}%` : value.toFixed(2);
  return `  ${label}: ${shown}`;
}

// Below the attempt floor every rate is undefined at once, so the sparse state is ONE block, not
// the same "not enough data" line per metric: what IS known (the recorded count), what unlocks the
// numbers (the remaining graded attempts), and which commands produce them. Warm and honest, still
// no judgement copy.
function sparseLines(attempts: number): string[] {
  const remaining = METRICS_MIN_ATTEMPTS - attempts;
  const recorded = attempts === 1 ? "1 graded attempt" : `${attempts} graded attempts`;
  const more = remaining === 1 ? "1 more" : `${remaining} more`;
  return [
    `  ${recorded} recorded so far — ${more} unlock the rates`,
    "  (immediate-reveal rate, mean hint depth, unassisted-success ratio)",
    "  graded attempts come from lesson quizzes (`tuitor learn`) and due cards (`tuitor review`)",
  ];
}

export function formatStats(m: OffloadingMetrics, trend?: RetentionTrend): string {
  const scope = m.track ? `track ${m.track}` : "all tracks";
  const header = `offloading health (${scope}, ${m.attempts} attempts)`;
  if (m.attempts < METRICS_MIN_ATTEMPTS) {
    // The sparse block already explains the floor once; suppress the trend's duplicate apology
    // (retention still prints — it is gated on taught Items, not attempts).
    const lines = [header, ...sparseLines(m.attempts)];
    if (trend) lines.push("", ...trendLines(trend, { floorExplained: true }));
    return lines.join("\n");
  }
  const lines = [
    header,
    rateLine("immediate-reveal rate", m.immediateRevealRate, m.attempts),
    rateLine("mean hint depth", m.meanHintDepth, m.attempts, "n"),
    rateLine("unassisted-success ratio", m.unassistedSuccessRatio, m.attempts),
  ];
  if (trend) lines.push("", ...trendLines(trend));
  return lines.join("\n");
}

// The longitudinal learning-outcome block (Phase 5b/5c). The number that turns evidence-aligned
// design into measured evidence and surfaces the offloading/retention truth to the learner — so
// effortful friction reads as progress. Two signals, both plain numbers with the SAME honest "not
// enough data yet" floor the rates use:
//   - retention: of everything you were taught, how much is still recallable right now (the N-day
//     retention of taught Items, read live off the FSRS forgetting curve).
//   - the unassisted-success trend: the EARLY vs RECENT halves of your attempt history, and the
//     delta — a rising number means you are getting it right on your own MORE often over time.
// The delta is signed (a leading + on a gain) so improvement reads at a glance; no judgement copy.
// `floorExplained` means the sparse offloading block above already explained the attempt floor, so
// a below-floor trend omits its own duplicate "not enough data" line.
function trendLines(t: RetentionTrend, opts?: { floorExplained: boolean }): string[] {
  const scope = t.track ? `track ${t.track}` : "all tracks";
  const lines = [`learning outcome (${scope}, ${t.taughtItems} taught item(s))`];
  // Retention is gated on taught-and-reviewed Items, not the attempt floor: a single taught Item
  // already has a real current-recall number, so report it whenever there is one.
  lines.push(
    t.retention === undefined
      ? "  retention of taught items: no taught items reviewed yet"
      : `  retention of taught items: ${(t.retention * 100).toFixed(1)}%`,
  );
  if (t.unassistedSuccessDelta === undefined) {
    if (!opts?.floorExplained) {
      lines.push(
        `  unassisted-success trend: not enough data yet (${t.attempts}/${METRICS_MIN_ATTEMPTS} attempts)`,
      );
    }
  } else {
    const early = ((t.earlyUnassisted ?? 0) * 100).toFixed(1);
    const recent = ((t.recentUnassisted ?? 0) * 100).toFixed(1);
    const deltaPct = t.unassistedSuccessDelta * 100;
    const sign = deltaPct > 0 ? "+" : "";
    lines.push(
      `  unassisted-success trend: ${early}% → ${recent}% (${sign}${deltaPct.toFixed(1)}%)`,
    );
  }
  return lines;
}

// `tuitor library` output (M4; v0.3 prereqs §5: do not ship the library without the reuse metric). One
// line per stored Generated Component: its id, rung, and the reuse metric — usage_count, crash_count,
// and the reuse ratio (uses per session since bless). Plain numbers, no judgement. An empty library
// reads honestly as such. Pure formatter; the CLI reads libraryOverview over Dispatch and hands it here.
export function formatLibrary(o: LibraryOverview, nowMs: number): string {
  if (o.components.length === 0) {
    return "component library is empty (no Generated Components stored yet)";
  }
  const lines = [`component library (${o.components.length} component(s))`];
  for (const c of o.components) {
    // The reuse metric: uses per session since bless. Sessions-since-bless is approximated by elapsed
    // days since the bless stamp (the daemon does not count sessions here); a blessed-but-unused-recently
    // component reads low, a reused one reads high. Below bless (no stamp) the ratio is undefined.
    const reuse =
      c.blessedMs !== undefined && nowMs > c.blessedMs
        ? (c.usageCount / Math.max(1, Math.floor((nowMs - c.blessedMs) / 86_400_000))).toFixed(2)
        : "n/a";
    lines.push(
      `  ${c.id} [${c.rung}] — used ${c.usageCount}, crashed ${c.crashCount}, reuse/day ${reuse}`,
    );
  }
  // The bless affordance: quarantined components that have actually been reused without crashing are
  // exactly the ones worth making durable, so name the strongest candidate and the command. A HINT
  // only — blessing stays a human act at the CLI ceremony (ADR-0014: no auto-bless, ever); this line
  // just closes the loop the reuse metric opens. Top candidate = most-used, id as the deterministic
  // tiebreak (matching the daemon overview's ordering discipline).
  const candidates = o.components.filter(
    (c) => c.rung === "quarantined" && c.usageCount > 0 && c.crashCount === 0,
  );
  if (candidates.length > 0) {
    const top = candidates.reduce((a, b) =>
      b.usageCount > a.usageCount || (b.usageCount === a.usageCount && b.id < a.id) ? b : a,
    );
    lines.push(
      `  ${candidates.length} reused, crash-free component(s) are quarantined — make one durable: tuitor bless ${top.id}`,
    );
  }
  return lines.join("\n");
}
