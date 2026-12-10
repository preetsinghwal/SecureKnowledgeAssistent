// Adapter for OpenAI-compatible chat APIs (Groq, Gemini, Ollama, OpenRouter...).
// No native citations here, so excerpts are numbered and the model tags sentences with [n]; we parse those.
// JSON mode + schema in the prompt for structured output. 429s are retried (free tiers rate-limit hard).
import type { Settings } from "../config.js";
import { addUsage, type CitedAnswer, emptyUsage, type LLM, LLMError, LLMUnavailable, type Usage } from "./llm.js";

// [2], [1, 3], and the full-width form gpt-oss models often use instead: 【1, 4】 or 【1†L3】
const MARKER_RE = /\s*[[【]\s*(\d{1,2}(?:\s*[,，]\s*\d{1,2})*)(?:†[^\]】]*)?\s*[\]】]/g;
export const CITE_INSTRUCTIONS =
  "The excerpts are numbered. After every sentence that uses an excerpt, add its number in square brackets, " +
  "for example [2] or [1, 3]. Cite only excerpts that state the fact.";

type FetchFn = typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OpenAICompatLLM implements LLM {
  model: string;
  private base: string;
  private headers: Record<string, string>;

  constructor(private s: Settings, private fetchFn: FetchFn = fetch) {
    this.model = s.llmModel;
    this.base = s.llmBaseUrl.replace(/\/+$/, "");
    this.headers = { "content-type": "application/json" };
    if (s.llmApiKey) this.headers.authorization = `Bearer ${s.llmApiKey}`;
  }

  private async chat(messages: { role: string; content: string }[], jsonMode: boolean, maxTokens: number): Promise<{ text: string; usage: Usage }> {
    const body: Record<string, unknown> = { model: this.model, messages, max_tokens: maxTokens };
    if (jsonMode) body.response_format = { type: "json_object" };
    const deadline = Date.now() + this.s.llmMaxWaitMs;
    for (let attempt = 1; ; attempt++) {
      let r: Response;
      try {
        r = await this.fetchFn(`${this.base}/chat/completions`, {
          method: "POST", headers: this.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(this.s.llmTimeoutMs),
        });
      } catch (e) {
        if (attempt < 3) {
          await sleep(1000 * attempt);
          continue;
        }
        throw new LLMUnavailable((e as Error).name);
      }
      if (r.status === 429 || r.status >= 500) {
        const wait = retryAfterMs(r, attempt);
        if (Date.now() + wait <= deadline) {
          await sleep(wait);
          continue;
        }
        throw new LLMUnavailable(`HTTP ${r.status}`);
      }
      if (r.status === 401 || r.status === 403) throw new LLMUnavailable(`HTTP ${r.status}`);
      if (r.status >= 400) throw new LLMError(`HTTP ${r.status}`);
      const data: any = await r.json();
      const choice = data.choices?.[0] ?? {};
      if (choice.finish_reason === "length") throw new LLMError("max_tokens");
      const u = data.usage ?? {};
      return {
        text: choice.message?.content ?? "",
        usage: { inputTokens: u.prompt_tokens ?? 0, outputTokens: u.completion_tokens ?? 0, calls: 1 },
      };
    }
  }

  async jsonCall({ system, prompt, schema, maxTokens = 4000 }: Parameters<LLM["jsonCall"]>[0]) {
    const sys = `${system}\n\nRespond with a single JSON object only, matching this JSON schema:\n${JSON.stringify(schema)}`;
    const messages = [{ role: "system", content: sys }, { role: "user", content: prompt }];
    let total = emptyUsage();
    for (let i = 0; i < 2; i++) { // one retry if the model returns malformed or incomplete JSON
      const { text, usage } = await this.chat(messages, true, maxTokens);
      total = addUsage(total, usage);
      const data = parseJson(text);
      if (data && typeof data === "object" && !Array.isArray(data) && (schema.required ?? []).every((k) => k in data)) {
        return { data, usage: total };
      }
    }
    throw new LLMError("invalid JSON from model");
  }

  async citedAnswer({ system, question, documents, maxTokens = 4000 }: Parameters<LLM["citedAnswer"]>[0]): Promise<CitedAnswer> {
    const excerpts = documents.map((d, i) => `[${i + 1}] ${d.title}\n${d.text}`).join("\n\n");
    const messages = [
      { role: "system", content: `${system}\n\n${CITE_INSTRUCTIONS}` },
      { role: "user", content: `Excerpts:\n\n${excerpts}\n\n${question}` },
    ];
    const { text, usage } = await this.chat(messages, false, maxTokens);
    const { clean, cited } = extractCitations(text, documents.length);
    return { text: clean, citedIndexes: cited, usage };
  }
}

/** Strip [n] markers; return clean text and valid 0-based document indexes in first-seen order. */
export function extractCitations(text: string, nDocs: number): { clean: string; cited: number[] } {
  const cited: number[] = [];
  for (const m of text.matchAll(MARKER_RE)) {
    for (const num of m[1].split(/[,，]/)) {
      const idx = Number(num.trim()) - 1;
      if (idx >= 0 && idx < nDocs && !cited.includes(idx)) cited.push(idx);
    }
  }
  const clean = text.replace(MARKER_RE, "").replace(/\s+([.,;:])/g, "$1").trim();
  return { clean, cited };
}

export function parseJson(text: string): any {
  let t = text.trim();
  if (t.startsWith("```")) t = t.replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    return JSON.parse(t);
  } catch {
    const m = /\{[\s\S]*\}/.exec(t);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function retryAfterMs(r: Response, attempt: number): number {
  const v = Number(r.headers.get("retry-after"));
  if (Number.isFinite(v) && v > 0) return Math.min(Math.max(v, 0.5), 30) * 1000;
  return Math.min(2 ** attempt, 20) * 1000;
}
