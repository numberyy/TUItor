import type { Message, Tool, ToolCall } from "@earendil-works/pi-ai";
import { KnowledgeOverview, type TrackState } from "@tuitor/schemas";
import {
  createFileScope,
  createUrlScope,
  extractUserUrls,
  type FetchWebOptions,
  type FileScope,
  fetchWebSlice,
  readFileSlice,
  searchFilesInScope,
  searchKnowledgeOverview,
  type UrlScope,
} from "@tuitor/tools";
import { z } from "zod";

// Bounded on-demand world tools for `@tuitor/agent` (Spec 20 PR 3, ADR-0042).
// - Normal turns with no user-named paths/URLs and single-track context expose ZERO world tools
//   (strictly 1 model call per learner action, preserving ADR-0031).
// - When world tools apply, read-only calls run in parallel, capped at MAX_READ_STEPS = 2 steps
//   per learner turn, 25 s per tool call, and Tool Result Clearing at ~11,000 chars.
// - Security boundaries (`FileScope` via `realpathSync` + `UrlScope` + DNS SSRF blocklist) are
//   constructed exclusively from user-authored inputs (CLI flags, topic, learner replies, pending
//   notes) — NEVER from tutor text, web pages, or file contents.

export const MAX_READ_STEPS = 2;
export const TOOL_RESULT_CHAR_BUDGET = 11_000;
export const TOOL_TIMEOUT_MS = 25_000;

export const WORLD_TOOL_NAMES = new Set([
  "read_file",
  "search_files",
  "fetch_web",
  "recall_knowledge",
]);

const ReadFileArgs = z.object({
  path: z.string().min(1).describe("file path inside the learner-named files or directories"),
  startLine: z.number().int().min(1).optional().describe("first 1-based line number to read"),
  endLine: z.number().int().min(1).optional().describe("last 1-based line number (max 120 lines)"),
  startPage: z.number().int().min(1).optional().describe("PDF only: first 1-based page"),
  endPage: z.number().int().min(1).optional().describe("PDF only: last 1-based page"),
});

const SearchFilesArgs = z.object({
  query: z.string().min(1).describe("text substring to search for across allowed files"),
  dir: z.string().min(1).optional().describe("optional subdirectory inside allowed directories"),
  glob: z.string().min(1).optional().describe("optional filename filter, e.g. '*.py' or '*.ts'"),
});

const FetchWebArgs = z.object({
  url: z.string().min(1).describe("exact URL the learner typed in their topic or messages"),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("character offset into the extracted text for reading a follow-up slice"),
});

const RecallKnowledgeArgs = z.object({
  query: z
    .string()
    .min(1)
    .describe("topic, concept, or keyword to look up across the learner's other courses"),
});

function makeTool(name: string, description: string, schema: z.ZodType): Tool {
  return {
    name,
    description,
    parameters: z.toJSONSchema(schema) as Tool["parameters"],
  };
}

export const READ_FILE_TOOL = makeTool(
  "read_file",
  "Read a bounded line range (up to 4,000 chars / 120 lines) or PDF page range directly from a learner-named local file.",
  ReadFileArgs,
);

export const SEARCH_FILES_TOOL = makeTool(
  "search_files",
  "Search for a text substring across learner-named local files/directories (skips secrets, dotfiles, binaries, .gitignore).",
  SearchFilesArgs,
);

export const FETCH_WEB_TOOL = makeTool(
  "fetch_web",
  "Fetch and extract clean Markdown or YouTube captions (3,500-char slice + outline) from a URL explicitly typed by the learner.",
  FetchWebArgs,
);

export const RECALL_KNOWLEDGE_TOOL = makeTool(
  "recall_knowledge",
  "Look up concepts, mastery levels, misconceptions, and anchors across the learner's other courses.",
  RecallKnowledgeArgs,
);

export type WorldToolContext = {
  tools: Tool[];
  fileScope: FileScope;
  urlScope: UrlScope;
  canRecall: boolean;
  allowedFilesSummary: string[];
  allowedUrlsSummary: string[];
};

// Collect ONLY learner-authored text so tutor output or fetched pages can NEVER widen tool scopes.
function learnerAuthoredTexts(state: TrackState): string[] {
  const texts: string[] = [state.topic];
  for (const e of state.exchanges) {
    if (e.reply?.kind === "text") texts.push(e.reply.text);
    for (const c of e.clarifications ?? []) texts.push(c.question);
  }
  for (const note of state.pendingNotes ?? []) texts.push(note);
  return texts;
}

export function buildWorldToolContext(state: TrackState, cwd = process.cwd()): WorldToolContext {
  const userTexts = learnerAuthoredTexts(state);
  // Local filesystem access comes ONLY from explicit CLI flags (`--file` / `--dir`) or explicit
  // `/read <path>` session grants (`state.allowedPaths`) — NEVER auto-scraped from prose!
  const rawPaths = [...(state.allowedPaths ?? [])];
  const rawUrls = [...(state.allowedUrls ?? []), ...extractUserUrls(userTexts)];
  const fileScope = createFileScope(rawPaths, cwd);
  const urlScope = createUrlScope(rawUrls);
  const canRecall = state.hasOtherTracks === true;

  const tools: Tool[] = [];
  if (fileScope.files.length > 0 || fileScope.dirs.length > 0) {
    tools.push(READ_FILE_TOOL, SEARCH_FILES_TOOL);
  }
  if (urlScope.allowed.size > 0) {
    tools.push(FETCH_WEB_TOOL);
  }
  if (canRecall) {
    tools.push(RECALL_KNOWLEDGE_TOOL);
  }

  return {
    tools,
    fileScope,
    urlScope,
    canRecall,
    allowedFilesSummary: [...fileScope.dirs, ...fileScope.files],
    allowedUrlsSummary: [...urlScope.allowed],
  };
}

export function statusLabelForWorldTool(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "read_file": {
      const p = typeof args.path === "string" ? (args.path.split("/").at(-1) ?? args.path) : "file";
      return `Reading ${p.slice(0, 32)}…`;
    }
    case "search_files": {
      const q = typeof args.query === "string" ? args.query.slice(0, 24) : "files";
      return `Searching "${q}"…`;
    }
    case "fetch_web": {
      const u = typeof args.url === "string" ? args.url : "page";
      try {
        return `Fetching ${new URL(u).hostname}…`;
      } catch {
        return "Fetching web page…";
      }
    }
    case "recall_knowledge":
      return "Checking knowledge overview…";
    default:
      return "Running tool…";
  }
}

export type WorldToolDeps = {
  fetchWebOptions?: FetchWebOptions;
  readKnowledgeOverview: () => Promise<KnowledgeOverview | undefined>;
  timeoutMs?: number;
};

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function executeWorldToolCall(
  call: ToolCall,
  ctx: WorldToolContext,
  deps: WorldToolDeps,
): Promise<{ text: string; isError: boolean }> {
  const timeoutMs = deps.timeoutMs ?? TOOL_TIMEOUT_MS;
  try {
    return await withTimeout(runTool(call, ctx, deps), timeoutMs, call.name);
  } catch (e) {
    return {
      text: JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }),
      isError: true,
    };
  }
}

async function runTool(
  call: ToolCall,
  ctx: WorldToolContext,
  deps: WorldToolDeps,
): Promise<{ text: string; isError: boolean }> {
  const args = call.arguments ?? {};
  switch (call.name) {
    case "read_file": {
      const parsed = ReadFileArgs.safeParse(args);
      if (!parsed.success) {
        return { text: JSON.stringify({ ok: false, error: parsed.error.message }), isError: true };
      }
      const res = readFileSlice(parsed.data, ctx.fileScope);
      return { text: JSON.stringify(res), isError: !res.ok };
    }
    case "search_files": {
      const parsed = SearchFilesArgs.safeParse(args);
      if (!parsed.success) {
        return { text: JSON.stringify({ ok: false, error: parsed.error.message }), isError: true };
      }
      const res = searchFilesInScope(
        { ...parsed.data, ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) },
        ctx.fileScope,
      );
      return { text: JSON.stringify(res), isError: !res.ok };
    }
    case "fetch_web": {
      const parsed = FetchWebArgs.safeParse(args);
      if (!parsed.success) {
        return { text: JSON.stringify({ ok: false, error: parsed.error.message }), isError: true };
      }
      const res = await fetchWebSlice(parsed.data, ctx.urlScope, deps.fetchWebOptions);
      return { text: JSON.stringify(res), isError: !res.ok };
    }
    case "recall_knowledge": {
      const parsed = RecallKnowledgeArgs.safeParse(args);
      if (!parsed.success) {
        return { text: JSON.stringify({ ok: false, error: parsed.error.message }), isError: true };
      }
      const overview = await deps.readKnowledgeOverview();
      if (!overview) {
        return {
          text: JSON.stringify({ ok: false, error: "knowledge overview unavailable" }),
          isError: true,
        };
      }
      const res = searchKnowledgeOverview(KnowledgeOverview.parse(overview), parsed.data.query);
      return { text: JSON.stringify(res), isError: false };
    }
    default:
      return {
        text: JSON.stringify({ ok: false, error: `unknown tool "${call.name}"` }),
        isError: true,
      };
  }
}

// Tool Result Clearing (Spec 20 PR 3, ADR-0042): keep total tool-result chars across a multi-step
// sequence within `budget` by replacing the oldest bulky tool outputs with compact placeholders
// while keeping the latest step's outputs intact.
export function clearOldToolResults(
  messages: Message[],
  budget = TOOL_RESULT_CHAR_BUDGET,
): Message[] {
  const resultIndices: number[] = [];
  let totalChars = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== "toolResult") continue;
    resultIndices.push(i);
    for (const part of m.content) {
      if (part.type === "text") totalChars += part.text.length;
    }
  }
  if (totalChars <= budget || resultIndices.length <= 1) return messages;

  const next = [...messages];
  // Clear oldest tool results first, preserving at least the most recent toolResult.
  for (let k = 0; k < resultIndices.length - 1 && totalChars > budget; k++) {
    const idx = resultIndices[k];
    if (idx === undefined) continue;
    const msg = next[idx];
    if (msg?.role !== "toolResult") continue;
    const oldLen = msg.content.reduce(
      (sum, part) => sum + (part.type === "text" ? part.text.length : 0),
      0,
    );
    const placeholder = `[Cleared earlier ${msg.toolName} result (${oldLen} chars) to stay within token budget]`;
    next[idx] = { ...msg, content: [{ type: "text", text: placeholder }] };
    totalChars = totalChars - oldLen + placeholder.length;
  }
  return next;
}
