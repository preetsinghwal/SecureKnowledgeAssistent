// Audit log, one row per call. Stores the key id (public half), never the key itself, and never
// answer or document text. The app's DB role can only INSERT here.
import type pg from "pg";
import type { Principal } from "./security/policy.js";

const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
export const MAX_QUERY_CHARS = 500;
const ALLOWED_DETAIL = new Set(["reason", "route", "input_tokens", "output_tokens", "llm_calls", "error", "max_score", "model"]);

export const cleanQuery = (q?: string | null) => (q == null ? null : q.replace(CONTROL_RE, " ").slice(0, MAX_QUERY_CHARS));

export interface AuditEntry {
  requestId: string;
  interface: "api" | "mcp";
  tool: string;
  outcome: string;
  principal?: Principal | null;
  query?: string | null;
  statusCode?: number | null;
  resultCount?: number | null;
  cited?: string[] | null;
  rewriteUsed?: boolean | null;
  latencyMs?: number | null;
  detail?: Record<string, unknown> | null;
}

export class AuditLog {
  constructor(private pool: pg.Pool) {}

  async write(e: AuditEntry): Promise<void> {
    const detail = Object.fromEntries(Object.entries(e.detail ?? {}).filter(([k, v]) => ALLOWED_DETAIL.has(k) && v != null));
    const record = {
      request_id: e.requestId, interface: e.interface, tool: e.tool, outcome: e.outcome,
      key_id: e.principal?.keyId ?? null, team: e.principal?.team ?? null, query: cleanQuery(e.query),
      status_code: e.statusCode ?? null, result_count: e.resultCount ?? null, cited: e.cited ?? null,
      rewrite_used: e.rewriteUsed ?? null, latency_ms: e.latencyMs ?? null,
      detail: Object.keys(detail).length ? detail : null,
    };
    await this.pool.query(
      `INSERT INTO audit_log (request_id, interface, tool, outcome, key_id, team, query, status_code, result_count,
         cited, rewrite_used, latency_ms, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [record.request_id, record.interface, record.tool, record.outcome, record.key_id, record.team, record.query,
        record.status_code, record.result_count, record.cited, record.rewrite_used, record.latency_ms,
        record.detail ? JSON.stringify(record.detail) : null],
    );
    console.log(JSON.stringify({ audit: record }));
  }
}
