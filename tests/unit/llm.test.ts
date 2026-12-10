// The OpenAI-compatible model adapter against mocked HTTP: checks the requests we send and how we read the replies.
import { describe, expect, it } from "vitest";
import { LLMError, LLMUnavailable } from "../../src/agent/llm.js";
import { extractCitations, OpenAICompatLLM } from "../../src/agent/openaiCompat.js";
import { loadSettings } from "../../src/config.js";

type Reply = [number, unknown, Record<string, string>?];

function mockFetch(replies: Reply[], seen: { url: string; headers: Headers; body: any }[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) });
    const [status, body, headers] = replies.shift()!;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  }) as typeof fetch;
}

const completion = (content: string, finish = "stop") => ({
  choices: [{ message: { role: "assistant", content }, finish_reason: finish }],
  usage: { prompt_tokens: 100, completion_tokens: 20 },
});
const compat = (replies: Reply[], seen: any[] = [], over = {}) =>
  new OpenAICompatLLM(loadSettings({ llmModel: "test-model", llmApiKey: "gsk_test",
    llmBaseUrl: "https://api.example.test/v1/", ...over }), mockFetch(replies, seen));

describe("OpenAICompatLLM (Groq, Gemini, Ollama...)", () => {
  it("sends JSON-mode requests and parses fenced JSON", async () => {
    const seen: any[] = [];
    const { data, usage } = await compat([[200, completion('```json\n{"route": "knowledge", "queries": ["q"]}\n```')]], seen)
      .jsonCall({ system: "sys", prompt: "p", schema: { type: "object", required: ["route", "queries"] } });
    expect(data).toEqual({ route: "knowledge", queries: ["q"] });
    expect(usage.calls).toBe(1);
    expect(seen[0].url).toBe("https://api.example.test/v1/chat/completions");
    expect(seen[0].headers.get("authorization")).toBe("Bearer gsk_test");
    expect(seen[0].body.response_format).toEqual({ type: "json_object" });
    expect(seen[0].body.messages[0].content).toContain("required");
  });

  it("retries once on bad JSON, then gives up", async () => {
    const ok = await compat([[200, completion("not json")], [200, completion('{"query": "x"}')]])
      .jsonCall({ system: "s", prompt: "p", schema: { type: "object", required: ["query"] } });
    expect(ok.data).toEqual({ query: "x" });
    expect(ok.usage.calls).toBe(2);
    await expect(compat([[200, completion("{}")], [200, completion("{}")]])
      .jsonCall({ system: "s", prompt: "p", schema: { type: "object", required: ["query"] } })).rejects.toBeInstanceOf(LLMError);
  });

  it("numbers excerpts and turns [n] markers into citations", async () => {
    const seen: any[] = [];
    const out = await compat([[200, completion("Employees get 24 days of annual leave [2]. Up to 5 days carry over [2, 1].")]], seen)
      .citedAnswer({ system: "sys", question: "Question: leave?",
        documents: [{ title: "A", text: "a" }, { title: "Leave Policy > Annual Leave", text: "24 days" }] });
    expect(out.text).toBe("Employees get 24 days of annual leave. Up to 5 days carry over.");
    expect(out.citedIndexes).toEqual([1, 0]);
    expect(seen[0].body.messages[1].content).toContain("[2] Leave Policy > Annual Leave");
  });

  it("drops out-of-range citation numbers", () => {
    expect(extractCitations("Fact [7]. Other [0]. Real [1].", 2)).toEqual({ clean: "Fact. Other. Real.", cited: [0] });
  });

  it("waits out a 429 within budget, gives up beyond it", async () => {
    const ok = await compat([[429, {}, { "retry-after": "0.5" }], [200, completion('{"query": "x"}')]])
      .jsonCall({ system: "s", prompt: "p", schema: { type: "object", required: ["query"] } });
    expect(ok.data).toEqual({ query: "x" });
    await expect(compat([[429, {}, { "retry-after": "30" }]], [], { llmMaxWaitMs: 1000 })
      .jsonCall({ system: "s", prompt: "p", schema: { type: "object" } })).rejects.toBeInstanceOf(LLMUnavailable);
  });

  it("maps auth errors, bad requests and truncation", async () => {
    const call = (r: Reply) => compat([r]).jsonCall({ system: "s", prompt: "p", schema: { type: "object" } });
    await expect(call([401, {}])).rejects.toBeInstanceOf(LLMUnavailable);
    const bad = await call([400, {}]).catch((e) => e);
    expect(bad).toBeInstanceOf(LLMError);
    expect(bad).not.toBeInstanceOf(LLMUnavailable);
    await expect(call([200, completion('{"qu', "length")])).rejects.toBeInstanceOf(LLMError);
  });
});

describe("citation markers from gpt-oss models", () => {
  it("accepts full-width brackets and the dagger form", () => {
    expect(extractCitations("Open 9:30 to 18:00, Monday to Friday【1, 4】.", 4)).toEqual({ clean: "Open 9:30 to 18:00, Monday to Friday.", cited: [0, 3] });
    expect(extractCitations("Five days 【2†L3-L5】 and more [1].", 2)).toEqual({ clean: "Five days and more.", cited: [1, 0] });
  });
});
