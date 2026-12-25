import type { KnowledgeConcept, KnowledgeOverview, LearnerProfile } from "@tuitor/schemas";
import { titleTrack } from "./flow";

// Offline, zero-token formatters for `tuitor profile` and `tuitor knowledge` (Spec 20 Part 4).

export function formatProfile(profile: LearnerProfile): string {
  const lines: string[] = ["Learner Profile", "===============", ""];

  lines.push("Preferences:");
  if (profile.preferences.length === 0) {
    lines.push('  (none yet — add one with `tuitor profile pref add "teach me visually"`)');
  } else {
    for (const p of profile.preferences) {
      const scope = p.scope === "global" ? "global" : p.scope;
      lines.push(`  • [${scope}] ${p.rule}  (${p.id})`);
    }
  }

  lines.push("", "Background anchors:");
  if (profile.anchors.length === 0) {
    lines.push(
      '  (none yet — add one with `tuitor profile anchor add "OS" "knows virtual memory & page tables"`)',
    );
  } else {
    for (const a of profile.anchors) {
      lines.push(`  • ${a.domain}: ${a.summary}  (${a.id})`);
    }
  }

  const s = profile.stats;
  lines.push("", "Stats (computed from local SQLite):");
  lines.push(`  Courses: ${s.tracks}`);
  lines.push(
    `  Concepts: ${s.conceptsMastered} mastered · ${s.conceptsInProgress} in progress · ${s.cardsDue} cards due`,
  );
  lines.push(`  Open misconceptions: ${s.openMisconceptions}`);
  if (s.accuracyByKind.length > 0) {
    const parts = s.accuracyByKind.map(
      (k) => `${k.kind} ${k.correct}/${k.total} (${Math.round((k.correct / k.total) * 100)}%)`,
    );
    lines.push(`  Check accuracy: ${parts.join(" · ")}`);
  }

  return `${lines.join("\n")}\n`;
}

function conceptRow(c: KnowledgeConcept): string {
  const lvl = c.provisional !== undefined ? `${c.provisional}?` : `${c.level}/${c.targetLevel}`;
  const due = c.due > 0 ? ` · ${c.due} due` : "";
  return `  • [${titleTrack(c.topic)}] ${c.label}  (${lvl}${due})`;
}

export function formatKnowledgeOverview(overview: KnowledgeOverview): string {
  const lines: string[] = ["Knowledge Overview", "==================", ""];

  lines.push(`Mastered & Fresh (${overview.masteredFresh.length}):`);
  if (overview.masteredFresh.length === 0) lines.push("  (none yet)");
  else for (const c of overview.masteredFresh) lines.push(conceptRow(c));

  lines.push("", `Mastered & Fading — due for refresh (${overview.masteredFading.length}):`);
  if (overview.masteredFading.length === 0) lines.push("  (none due)");
  else for (const c of overview.masteredFading) lines.push(conceptRow(c));

  lines.push("", `In Progress (${overview.inProgress.length}):`);
  if (overview.inProgress.length === 0) lines.push("  (none)");
  else for (const c of overview.inProgress) lines.push(conceptRow(c));

  lines.push("", `Open Misconceptions (${overview.openMisconceptions.length}):`);
  if (overview.openMisconceptions.length === 0) {
    lines.push("  (none)");
  } else {
    for (const m of overview.openMisconceptions) {
      lines.push(`  • [${titleTrack(m.topic)} · ${m.label}] ${m.misconception}`);
    }
  }

  if (overview.profile.preferences.length > 0) {
    lines.push("", "Active Preferences:");
    for (const p of overview.profile.preferences) lines.push(`  • ${p.rule}`);
  }

  return `${lines.join("\n")}\n`;
}
