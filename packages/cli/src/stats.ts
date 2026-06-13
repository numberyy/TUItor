import { METRICS_MIN_ATTEMPTS, type OffloadingMetrics } from "@tuitor/schemas";

// `tuitor stats` output (v0.2; roadmap 02 §5, doc 8/D-9). Pure formatter — the CLI reads the
// metrics over Dispatch and hands them here. Plain numbers, NO judgement copy: the dashboard
// reports, it does not scold. Below the attempt floor the rates are undefined, so they print "not
// enough data yet (n/m attempts)" rather than a misleading rate off a thin sample (a 1/1
// immediate-reveal rate would read as 100% offloading — noise, not signal).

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

export function formatStats(m: OffloadingMetrics): string {
  const scope = m.track ? `track ${m.track}` : "all tracks";
  const lines = [
    `offloading health (${scope}, ${m.attempts} attempts)`,
    rateLine("immediate-reveal rate", m.immediateRevealRate, m.attempts),
    rateLine("mean hint depth", m.meanHintDepth, m.attempts, "n"),
    rateLine("unassisted-success ratio", m.unassistedSuccessRatio, m.attempts),
  ];
  return lines.join("\n");
}
