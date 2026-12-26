// Incremental JSON scanner over streaming `tutor_turn` tool-call argument deltas.
// Extracts the top-level `"explain"` string value token-by-token (unescaping JSON escapes across
// arbitrary chunk boundaries) AND emits human-readable status labels as other top-level keys
// (`plan`, `grade`, `explainPicture`, `question`) begin streaming.
//
// Structured cards (question, picture, grade) are NEVER painted from partial JSON — only the
// `"explain"` prose streams live as an ephemeral preview, and cards mount exclusively after
// Registrar acceptance.

const STATUS_FOR_KEY: Record<string, string> = {
  plan: "Planning course…",
  grade: "Grading your answer…",
  explainPicture: "Building diagram…",
  question: "Preparing check…",
};

type Mode =
  | "idle"
  | "key"
  | "after_key"
  | "expect_value"
  | "explain_string"
  | "skip_string"
  | "skip_primitive";

export class PartialExplainExtractor {
  private depth = 0;
  private mode: Mode = "idle";
  private keyBuf = "";
  private currentKey = "";
  private escape = false;
  private unicodeBuf: string | undefined;
  private readonly announced = new Set<string>();

  constructor(
    private readonly onExplainDelta: (delta: string) => void,
    private readonly onStatus?: (label: string) => void,
  ) {}

  push(chunk: string): void {
    let out = "";
    const flush = () => {
      if (out.length > 0) {
        this.onExplainDelta(out);
        out = "";
      }
    };

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i] ?? "";

      if (this.mode === "explain_string" || this.mode === "skip_string" || this.mode === "key") {
        const result = this.consumeStringChar(ch);
        if (result === "end") {
          if (this.mode === "key") {
            this.currentKey = this.keyBuf;
            this.keyBuf = "";
            this.mode = "after_key";
          } else {
            flush();
            this.mode = "idle";
          }
        } else if (result !== undefined) {
          if (this.mode === "explain_string") out += result;
          else if (this.mode === "key") this.keyBuf += result;
        }
        continue;
      }

      if (this.mode === "after_key") {
        if (ch === ":") {
          const status = STATUS_FOR_KEY[this.currentKey];
          if (status && !this.announced.has(this.currentKey)) {
            this.announced.add(this.currentKey);
            this.onStatus?.(status);
          }
          this.mode = "expect_value";
        }
        continue;
      }

      if (this.mode === "expect_value") {
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
        if (ch === '"') {
          this.escape = false;
          this.unicodeBuf = undefined;
          this.mode = this.currentKey === "explain" ? "explain_string" : "skip_string";
        } else if (ch === "{" || ch === "[") {
          this.depth += 1;
          this.mode = "idle";
        } else {
          this.mode = "skip_primitive";
        }
        continue;
      }

      if (this.mode === "skip_primitive") {
        if (ch === "," || ch === "}" || ch === "]") {
          if (ch === "}" || ch === "]") this.depth = Math.max(0, this.depth - 1);
          this.mode = "idle";
        }
        continue;
      }

      // mode === "idle"
      if (ch === "{") {
        this.depth += 1;
      } else if (ch === "[") {
        this.depth += 1;
      } else if (ch === "}" || ch === "]") {
        this.depth = Math.max(0, this.depth - 1);
      } else if (ch === '"') {
        this.escape = false;
        this.unicodeBuf = undefined;
        if (this.depth === 1) {
          this.keyBuf = "";
          this.mode = "key";
        } else {
          this.mode = "skip_string";
        }
      }
    }

    flush();
  }

  private consumeStringChar(ch: string): string | "end" | undefined {
    if (this.unicodeBuf !== undefined) {
      this.unicodeBuf += ch;
      if (this.unicodeBuf.length < 4) return undefined;
      const code = Number.parseInt(this.unicodeBuf, 16);
      this.unicodeBuf = undefined;
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    }
    if (this.escape) {
      this.escape = false;
      switch (ch) {
        case '"':
          return '"';
        case "\\":
          return "\\";
        case "/":
          return "/";
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "u":
          this.unicodeBuf = "";
          return undefined;
        default:
          return ch;
      }
    }
    if (ch === "\\") {
      this.escape = true;
      return undefined;
    }
    if (ch === '"') return "end";
    return ch;
  }
}
