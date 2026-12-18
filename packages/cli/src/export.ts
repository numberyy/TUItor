import type { ExportState, Item } from "@tuitor/schemas";

// The Anki export bridge (v0.4 ecosystem bridge — "ride it, don't build it"). MVP = EXPORT ONLY.
//
// FORMAT: a tab-separated .txt of Anki "Basic" notes — front<TAB>back<TAB>tags, one note per line,
// tags space-joined. This is the zero-dependency, library-free import path Anki has shipped forever
// (File -> Import, "Fields separated by: Tab"), so it is the stable "ride it" choice. A .apkg writer
// (its own SQLite schema + zip) and an AnkiConnect HTTP client are DEFERRED — they buy round-tripping
// and live sync we do not need for an MVP export, and AnkiConnect would mean network egress.
//
// LOCAL-FIRST: this module only DERIVES rows; the caller writes a local file the learner named. There
// is no upload, no HTTP, no network egress on any export path — learner data leaves the machine only
// as the LLM API call (ADR / roadmap 07), and an export is not that.
//
// GRADE INVARIANT (documented, no code needed): FsrsGrade = [again, hard, good, easy] is already 1:1
// with Anki's four buttons, so review history would need NO remap — but a Basic-note TSV import carries
// no scheduling/grade state anyway (Anki schedules the imported notes fresh), so this export ships the
// CONTENT only. The grade subset is a no-op here precisely because the formats already match.

export type AnkiRow = { front: string; back: string; tags: string[] };
export type AnkiBuild = { rows: AnkiRow[]; skipped: number };

// Anki's Tab-separated text import is line- and tab-delimited, so a TAB or newline inside a field would
// break the row. Anki reads an HTML field, so we collapse the structural whitespace to its HTML/space
// equivalent rather than dropping characters: tabs -> a space, newlines -> <br>. (No quoting mode — the
// headerless TSV path does not support it; sanitizing the two delimiters keeps every row well-formed.)
function escapeField(text: string): string {
  return text.replace(/\t/g, " ").replace(/\r?\n/g, "<br>");
}

// PURE: derive the Anki rows from the exported Items + Concept-id -> label map. Per Item: front = the
// prompt; back depends on the body format — flashcard.back; mcq options[answerIndex]; cloze the filled
// text (blanks substituted into `text`, else the blanks joined). code_task and explain_back have no
// clean textual answer (one runs/grades by execution, the other is judged against a rubric), so they are
// SKIPPED and COUNTED — never silently dropped (the count is reported to the learner). tags = each linked
// Concept's label (id resolved through `labels`, unresolved ids dropped from tags), each label's
// whitespace collapsed so a multi-word label stays one space-joined Anki tag.
export function buildAnkiRows(items: Item[], labels: Record<string, string>): AnkiBuild {
  const rows: AnkiRow[] = [];
  let skipped = 0;
  for (const item of items) {
    const back = backOf(item.body);
    if (back === null) {
      skipped++;
      continue;
    }
    const tags = item.conceptLinks
      .map((id) => labels[id])
      .filter((label): label is string => label !== undefined)
      .map((label) => escapeField(label).replace(/\s+/g, "_"));
    rows.push({ front: escapeField(item.prompt), back: escapeField(back), tags });
  }
  return { rows, skipped };
}

// PURE: serialize the durable learner state to JSONL (v0.5 DATA-OWNERSHIP: own your data, local-first).
// One JSON object per line, each tagged with a "kind" (subject | track | concept | item | grade |
// exchange) so the file is greppable and re-importable later — a flat, line-delimited stream rather
// than one nested document, so a partial read still yields whole records. Order: subjects, then
// tracks, then concepts, then items, then grades, then exchanges, so the containers precede what
// references them. An EMPTY state yields an empty
// string (the caller writes an empty file, never a crash — degradation lands somewhere useful). No network
// egress anywhere: the caller writes a local file the learner named.
export function toJsonl(state: ExportState): string {
  const lines: string[] = [];
  // Container-before-reference order so a re-import resolves refs in one pass: Subjects, then the Tracks
  // that reference them, then Concepts, Items, and the grades that reference Items.
  for (const s of state.subjects) lines.push(JSON.stringify({ kind: "subject", ...s }));
  for (const t of state.tracks) lines.push(JSON.stringify({ kind: "track", ...t }));
  for (const c of state.concepts) lines.push(JSON.stringify({ kind: "concept", ...c }));
  for (const i of state.items) lines.push(JSON.stringify({ kind: "item", item: i }));
  for (const g of state.grades) lines.push(JSON.stringify({ kind: "grade", ...g }));
  for (const e of state.exchanges) lines.push(JSON.stringify({ kind: "exchange", ...e }));
  return lines.join("\n");
}

// The clean textual answer for a body format, or null when the format has none (code_task, explain_back).
function backOf(body: Item["body"]): string | null {
  switch (body.format) {
    case "flashcard":
      return body.back;
    case "mcq":
      return body.options[body.answerIndex] ?? null;
    case "cloze":
      return fillCloze(body.text, body.blanks);
    default:
      return null;
  }
}

// Substitute the cloze blanks into the gapped text so the back reads as the completed sentence. The
// common gap markers ({{c1::...}} / {{...}} / ___) are replaced in order by the blanks; any leftover
// blanks (more blanks than gaps) are appended. With no recognizable gap the back is the blanks joined.
function fillCloze(text: string, blanks: string[]): string {
  let i = 0;
  const filled = text.replace(/\{\{[^}]*\}\}|_{2,}/g, () => blanks[i++] ?? "____");
  if (i === 0) return blanks.join(", ");
  const rest = blanks.slice(i);
  return rest.length > 0 ? `${filled} (${rest.join(", ")})` : filled;
}

// Serialize the rows to the Anki-importable TSV body. An empty build yields an empty string (the caller
// writes a headerless/empty file — never a crash).
export function toAnkiTsv(rows: AnkiRow[]): string {
  return rows.map((r) => `${r.front}\t${r.back}\t${r.tags.join(" ")}`).join("\n");
}
