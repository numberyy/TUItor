import type { KnowledgeOverview } from "@tuitor/schemas";

// Cross-track knowledge search over the learner's local SQLite KnowledgeOverview (Spec 20 PR 3).
// Lets the tutor recall concepts mastered, fading, or misconceptions from OTHER courses without
// bloating every turn's prompt prefix.

export const MAX_RECALL_CHARS = 2_000;

export function searchKnowledgeOverview(
  overview: KnowledgeOverview,
  query: string,
): { ok: true; summary: string; matchCount: number } {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  const score = (text: string): number => {
    if (tokens.length === 0) return 1;
    const lower = text.toLowerCase();
    return tokens.reduce((s, tok) => s + (lower.includes(tok) ? 1 : 0), 0);
  };

  const lines: string[] = [];
  let matchCount = 0;

  const allConcepts = [
    ...overview.masteredFresh.map((c) => ({ ...c, bucket: "mastered" })),
    ...overview.masteredFading.map((c) => ({ ...c, bucket: "fading" })),
    ...overview.inProgress.map((c) => ({ ...c, bucket: "in-progress" })),
  ]
    .map((c) => ({ c, s: score(`${c.topic} ${c.label} ${c.concept}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || b.c.level - a.c.level)
    .slice(0, 12);

  if (allConcepts.length > 0) {
    lines.push("Related concepts across your courses:");
    for (const { c } of allConcepts) {
      matchCount += 1;
      lines.push(`- [${c.topic}] ${c.label}: level ${c.level}/${c.targetLevel} (${c.bucket})`);
    }
  }

  const mis = overview.openMisconceptions
    .map((m) => ({ m, s: score(`${m.topic} ${m.label} ${m.misconception}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 6);

  if (mis.length > 0) {
    lines.push("Past misconceptions to watch for:");
    for (const { m } of mis) {
      matchCount += 1;
      lines.push(`- [${m.topic}] ${m.label}: ${m.misconception}`);
    }
  }

  const anchors = overview.profile.anchors
    .map((a) => ({ a, s: score(`${a.domain} ${a.summary}`) }))
    .filter((x) => x.s > 0);
  if (anchors.length > 0) {
    lines.push("Relevant background anchors:");
    for (const { a } of anchors) {
      matchCount += 1;
      lines.push(`- ${a.domain}: ${a.summary}`);
    }
  }

  const raw =
    lines.length > 0
      ? lines.join("\n")
      : `No matching prior concepts or misconceptions found for "${query}".`;
  const summary = raw.length > MAX_RECALL_CHARS ? `${raw.slice(0, MAX_RECALL_CHARS)}…` : raw;
  return { ok: true, summary, matchCount };
}
