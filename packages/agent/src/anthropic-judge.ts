import Anthropic from "@anthropic-ai/sdk";
import type { JudgeRequest } from "@tuitor/schemas";
import type { ProviderModelConfig } from "./config";
import { buildJudgePrompt, type JudgePort } from "./judge-port";

// The model-backed JudgePort (prerequisites §3): one Messages API call per JudgeRequest against a
// haiku-class model, returning the model's raw text for the judge loop to parse + validate. The
// lighter path than a full pi agent session — the judge grades one explanation against a fixed
// rubric, a single stateless call with no tools, no conversation, no append-only context. The API
// key lives here in the judge process, never in the daemon (doc 6's key-in-client posture). The
// model never sees learner memory beyond the one explanation it is grading.
export class AnthropicJudge implements JudgePort {
  private readonly client: Anthropic;

  constructor(private readonly config: ProviderModelConfig) {
    // The key is passed in-memory from env config and never written by us (local-first: the key
    // leaves the machine only as this provider call).
    this.client = new Anthropic({ apiKey: config.apiKey });
  }

  async judge(request: JudgeRequest): Promise<unknown> {
    const message = await this.client.messages.create({
      model: this.config.model,
      max_tokens: 1024,
      messages: [{ role: "user", content: buildJudgePrompt(request) }],
    });
    // The fixed prompt demands a single JSON object; return the concatenated text for the loop to
    // parse (it tolerates surrounding prose and retries once before deferring to the learner).
    return message.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
  }
}
