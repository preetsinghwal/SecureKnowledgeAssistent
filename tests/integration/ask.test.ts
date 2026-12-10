// POST /ask end to end in-process: auth -> LangGraph -> real hybrid retrieval on Postgres -> audit.
// The model is replaced by a scripted one that marks an excerpt relevant only if it contains an expected phrase
// and answers by quoting it. Everything else is the production code path, so these tests show what the
// server guarantees regardless of model quality. Needs the compose database (docker compose up -d db).
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CitedAnswer, LLM } from "../../src/agent/llm.js";
import { REFUSAL } from "../../src/agent/prompts.js";
import { createApp } from "../../src/api/app.js";
import { loadSettings } from "../../src/config.js";
import { getModels } from "../../src/retrieval/models.js";
import { KnowledgeService } from "../../src/retrieval/service.js";
import { keys } from "../system/helpers.js";

class ScriptedModel implements LLM {
  model = "scripted";
  constructor(private phrase: string) {}
  async jsonCall({ prompt, schema }: Parameters<LLM["jsonCall"]>[0]) {
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    const question = prompt.split("Question:\n")[1]?.split("\n\nExcerpts:")[0] ?? prompt;
    if ("route" in props) return { data: { route: "knowledge", queries: [question] }, usage: { inputTokens: 1, outputTokens: 1, calls: 1 } };
    if ("answerable" in props) {
      const rel = [...prompt.matchAll(/<excerpt id="(c\d+)" source="[^"]*">\n([\s\S]*?)\n<\/excerpt>/g)]
        .filter((m) => m[2].toLowerCase().includes(this.phrase.toLowerCase()))
        .map((m) => m[1]);
      return { data: { answerable: rel.length > 0, relevant: rel }, usage: { inputTokens: 1, outputTokens: 1, calls: 1 } };
    }
    return { data: { query: question }, usage: { inputTokens: 1, outputTokens: 1, calls: 1 } };
  }
  async citedAnswer({ documents }: Parameters<LLM["citedAnswer"]>[0]): Promise<CitedAnswer> {
    const sentence = documents[0].text.split(/(?<=\.)\s/).find((s) => s.toLowerCase().includes(this.phrase.toLowerCase()))!;
    return { text: sentence, citedIndexes: [0], usage: { inputTokens: 1, outputTokens: 1, calls: 1 } };
  }
}

const settings = loadSettings();
let pool: pg.Pool;
let service: KnowledgeService;
let dbUp = false;
try {
  const c = new pg.Client({ connectionString: settings.databaseUrl });
  await c.connect();
  await c.end();
  dbUp = true;
} catch {
  dbUp = false;
}

async function ask(phrase: string, key: string, question: string) {
  const { app } = await createApp({ settings, pool, service, llm: new ScriptedModel(phrase) });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    const port = (server.address() as AddressInfo).port;
    const r = await fetch(`http://127.0.0.1:${port}/ask`, {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify({ question }),
    });
    return { status: r.status, headers: r.headers, body: (await r.json()) as any };
  } finally {
    server.close();
  }
}

describe.skipIf(!dbUp)("POST /ask pipeline", () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: settings.databaseUrl, max: 4 });
    const { embedder, reranker } = await getModels(settings);
    service = new KnowledgeService(pool, embedder, reranker, settings);
  }, 300_000);
  afterAll(async () => pool?.end());

  it("HR gets the current leave entitlement with a citation", async () => {
    const { status, body } = await ask("24 days", keys.hr, "How many days of annual leave do employees get?");
    expect(status).toBe(200);
    expect(body.answered).toBe(true);
    expect(body.answer).toContain("24 days");
    expect(body.citations[0]).toMatchObject({ doc_id: "hr-leave-policy", version: "2.0" });
  });

  it("restricted and missing questions get byte-identical responses", async () => {
    const restricted = await ask("130,000", keys.finance, "What is the salary range for Band C?");
    const missing = await ask("pets", keys.finance, "What is the company's policy on pets in the office?");
    for (const r of [restricted, missing]) {
      expect(r.status).toBe(200);
      delete r.body.request_id;
    }
    expect(restricted.body).toEqual({ answer: REFUSAL, answered: false, citations: [] });
    expect(missing.body).toEqual(restricted.body);
    const names = (h: Headers) => [...h.keys()].filter((k) => !["x-request-id", "date", "etag"].includes(k)).sort();
    expect(names(restricted.headers)).toEqual(names(missing.headers));
  });

  it("the general key can't get leave days through the handbook's pointer section", async () => {
    expect((await ask("24 days", keys.general, "How many days of annual leave do employees get?")).body.answer).toBe(REFUSAL);
  });

  it("answers are audited without their content", async () => {
    const { body } = await ask("9:30 to 18:00", keys.general, "What are the office hours?");
    const c = new pg.Client({ connectionString: settings.adminDatabaseUrl });
    await c.connect();
    try {
      const row = (await c.query("SELECT tool, team, outcome, cited, query, detail::text AS detail FROM audit_log WHERE request_id=$1", [body.request_id])).rows[0];
      expect(row).toMatchObject({ tool: "ask", team: "general", outcome: "answered", query: "What are the office hours?" });
      expect(row.cited[0]).toMatch(/^(all-office-holiday-list|all-employee-handbook)#/);
      expect(row.detail ?? "").not.toContain("9:30"); // answer text is never stored
    } finally {
      await c.end();
    }
  });
});
