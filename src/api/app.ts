// Express app: POST /ask (LangGraph agent), /mcp (MCP over Streamable HTTP) and a small web UI at /, in one process.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { buildGraph, type AgentState } from "../agent/graph.js";
import { type LLM, LLMError, LLMUnavailable } from "../agent/llm.js";
import { OpenAICompatLLM } from "../agent/openaiCompat.js";
import { REFUSAL } from "../agent/prompts.js";
import { AuditLog } from "../audit.js";
import type { Settings } from "../config.js";
import { makePool } from "../db.js";
import { buildMcp } from "../mcp/server.js";
import { getModels } from "../retrieval/models.js";
import { KnowledgeService } from "../retrieval/service.js";
import { authMiddleware, KeyStore, requestIdMiddleware } from "./auth.js";

const AskBody = z.strictObject({ question: z.string().trim().min(1).max(1000) }); // unknown fields like "team" -> 422

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public");
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

export function defaultLlm(s: Settings): LLM | null {
  const local = /^http:\/\/(localhost|127\.0\.0\.1|host\.docker\.internal)/.test(s.llmBaseUrl); // e.g. Ollama, no key
  if (!s.llmApiKey && !local) {
    console.warn("SKA_LLM_API_KEY is empty: /ask will return 503 (MCP tools still work)");
    return null;
  }
  console.log(`LLM: ${s.llmModel} at ${new URL(s.llmBaseUrl).host}`);
  return new OpenAICompatLLM(s);
}

export interface AppDeps {
  settings: Settings;
  pool?: pg.Pool;
  service?: KnowledgeService;
  llm?: LLM | null;
}

export async function createApp(deps: AppDeps) {
  const s = deps.settings;
  const pool = deps.pool ?? makePool(s);
  let service = deps.service;
  if (!service) {
    const { embedder, reranker } = await getModels(s);
    service = new KnowledgeService(pool, embedder, reranker, s);
    await service.warmUp(); // first calls at new input shapes are slow; pay that at startup
  }
  const llm = deps.llm === undefined ? defaultLlm(s) : deps.llm;
  const audit = new AuditLog(pool);
  const graph = buildGraph(s.maxRewrites);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use(requestIdMiddleware);
  app.use((_req, res, next) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    next();
  });

  // Web UI: static files only, no key needed to load the page itself.
  app.use(express.static(PUBLIC_DIR, {
    index: "index.html",
    setHeaders: (res) => res.setHeader("content-security-policy", CSP),
  }));

  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get("/readyz", async (_req, res) => {
    try {
      await pool.query("SELECT 1");
      res.json({ status: "ok", llm_configured: llm !== null });
    } catch {
      res.status(503).json({ status: "db_unavailable" });
    }
  });

  // Everything below needs a valid key. Auth runs before the body is parsed.
  const auth = authMiddleware({ keystore: new KeyStore(pool, s.keyPepper), audit, settings: s });
  app.use(["/ask", "/mcp"], auth, express.json({ limit: s.maxBodyBytes }));

  app.post("/ask", async (req: Request, res: Response) => {
    const principal = req.principal!;
    const requestId = req.requestId!;
    const t0 = performance.now();
    const parsed = AskBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: "invalid_request", detail: parsed.error.issues.map((i) => i.message), request_id: requestId });
      return;
    }
    const question = parsed.data.question;
    const fail = async (status: number, error: string) => {
      await audit
        .write({ requestId, interface: "api", tool: "ask", principal, query: question, outcome: "error", statusCode: status,
          latencyMs: Math.round(performance.now() - t0), detail: { error } })
        .catch(() => undefined);
      res.status(status).json({ error, request_id: requestId });
    };
    if (!llm) return fail(503, "llm_unavailable");

    let state: Partial<AgentState>;
    try {
      state = await withTimeout(
        graph.invoke({ question }, { context: { principal, service, llm, settings: s } } as any) as Promise<AgentState>,
        s.askTimeoutMs,
      );
    } catch (e) {
      if (e instanceof LLMUnavailable || e instanceof TimeoutError) return fail(503, "llm_unavailable");
      else if (e instanceof LLMError) return fail(503, "llm_error");
      else throw e;
    }

    const outcome = state.outcome || "refused";
    const answered = outcome === "answered";
    const citations = answered ? (state.citations ?? []) : [];
    const answer = answered || outcome === "smalltalk" || outcome === "sources" ? state.answer || REFUSAL : REFUSAL;
    try {
      await audit.write({
        requestId, interface: "api", tool: "ask", principal, query: question, outcome, statusCode: 200,
        resultCount: citations.length, cited: citations.map((c) => `${c.doc_id}#${c.section_id}`),
        rewriteUsed: Boolean(state.rewriteUsed), latencyMs: Math.round(performance.now() - t0),
        detail: {
          route: state.routeTo, reason: state.reason || null, model: llm.model,
          input_tokens: state.usage?.inputTokens ?? 0, output_tokens: state.usage?.outputTokens ?? 0, llm_calls: state.usage?.calls ?? 0,
          max_score: Number.isFinite(state.maxScore) ? Math.round(state.maxScore! * 1000) / 1000 : null,
        },
      });
    } catch (e) {
      console.error("audit write failed; refusing to return an unaudited answer", (e as Error).message);
      res.status(503).json({ error: "audit_unavailable", request_id: requestId });
      return;
    }
    res.json({ answer, answered, citations, request_id: requestId });
  });

  // MCP: stateless Streamable HTTP, one server + transport per request.
  app.post("/mcp", async (req: Request, res: Response) => {
    const server = buildMcp(service!, audit, req.requestId!);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => {
    res.status(405).setHeader("allow", "POST").json({ error: "method_not_allowed" });
  });

  // Errors: never leak stack traces or content.
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err?.type === "entity.too.large") {
      res.status(413).json({ error: "payload_too_large", request_id: req.requestId });
      return;
    }
    if (err?.type === "entity.parse.failed") {
      res.status(400).json({ error: "invalid_json", request_id: req.requestId });
      return;
    }
    console.error("unhandled error", err?.message);
    res.status(500).json({ error: "internal_error", request_id: req.requestId });
  });

  return { app, pool, service, llm };
}

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError("timeout")), ms);
    }),
  ]);
}
