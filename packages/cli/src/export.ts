import type { TrackExport } from "@tuitor/schemas";

// Pure, zero-token Markdown study-note exporter (`tuitor export [topic] [--out <file>]`).
// Formats a Track's skill map, grounded source files, misconceptions, and graded Q&A cards
// (including syntax-tagged code snippets and model answers) into portable Markdown.

export function formatTrackMarkdown(data: TrackExport): string {
  const lines: string[] = [`# ${data.topic}`, ""];
  const date = new Date(data.exportedAtMs).toISOString().slice(0, 10);
  const progress =
    data.overall !== undefined ? `${Math.round(data.overall * 100)}%` : "no skill map yet";
  lines.push(
    `- **Phase:** ${data.phase}`,
    `- **Progress:** ${progress} (target level ${data.targetLevel})`,
    `- **Exported:** ${date}`,
  );
  if (data.sources.length > 0) {
    lines.push(
      `- **Grounded sources:** ${data.sources.map((s) => `\`${s.path}\` (${s.language})`).join(", ")}`,
    );
  }
  lines.push("");

  if (data.concepts.length > 0) {
    lines.push(
      "## Skill Map",
      "",
      "| Concept | Level | Due | Misconceptions |",
      "| --- | --- | --- | --- |",
    );
    for (const c of data.concepts) {
      const lvl =
        c.provisional !== undefined ? `${c.level}/5 (placement ${c.provisional}?)` : `${c.level}/5`;
      const misc = c.misconceptions.length > 0 ? c.misconceptions.join("; ") : "—";
      lines.push(
        `| ${escapeCell(c.label)} (\`${c.id}\`) | ${lvl} | ${c.due} | ${escapeCell(misc)} |`,
      );
    }
    lines.push("");
  }

  const weak = data.concepts.filter((c) => c.misconceptions.length > 0);
  if (weak.length > 0) {
    lines.push("## Misconceptions Seen", "");
    for (const c of weak) {
      lines.push(`- **${c.label}:** ${c.misconceptions.join("; ")}`);
    }
    lines.push("");
  }

  if (data.cards.length > 0) {
    lines.push("## Study Notes & Review Cards", "");
    const byConcept = new Map<string, TrackExport["cards"]>();
    for (const card of data.cards) {
      const list = byConcept.get(card.concept) ?? [];
      list.push(card);
      byConcept.set(card.concept, list);
    }
    for (const [concept, cards] of byConcept) {
      const label = cards[0]?.label ?? concept;
      lines.push(`### ${label} (\`${concept}\`)`, "");
      for (const card of cards) {
        const badge = card.verdict ? ` [${card.verdict}]` : "";
        lines.push(
          `#### Turn ${card.turn} · Level ${card.targetLevel} (${card.question.form})${badge}`,
          "",
        );
        if (card.question.snippet) {
          const s = card.question.snippet;
          const start = s.startLine ?? 1;
          const end = start + s.code.replace(/\r\n/g, "\n").split("\n").length - 1;
          if (s.filename) {
            const span = start === end ? `${start}` : `${start}–${end}`;
            lines.push(`*${s.filename}:${span}*`, "");
          }
          lines.push(`\`\`\`${s.language}`, s.code, "```", "");
        }
        lines.push(`**Q:** ${card.question.text}`, "");
        if (card.question.kind === "code" && card.question.code) {
          lines.push(`**Model answer (${card.question.code.language}):**`, "");
          lines.push(`\`\`\`${card.question.code.language}`, card.question.modelAnswer, "```", "");
        } else {
          lines.push(`**Answer:** ${card.question.modelAnswer}`, "");
        }
        if (card.misconception) {
          lines.push(`> **Misconception:** ${card.misconception}`, "");
        }
        if (card.explain) {
          lines.push(`> **Explanation:** ${card.explain}`, "");
        }
      }
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function escapeCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}
