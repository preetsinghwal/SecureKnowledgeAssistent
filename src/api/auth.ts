// API-key auth for /ask and /mcp. Every failure (missing, malformed, unknown, revoked) gets the same 401.
// On success the principal is attached to the request - the team always comes from the key, never the body.
// Also does per-key rate limiting and the Host/Origin check for /mcp.
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type pg from "pg";
import type { AuditLog } from "../audit.js";
import type { Settings } from "../config.js";
import { DUMMY_HASH, digestsMatch, hashKey, parseKeyId } from "../security/keys.js";
import { principalFor, TEAM_SCOPES, type Principal } from "../security/policy.js";

export const UNAUTHORIZED = { error: "unauthorized" } as const;

declare module "express-serve-static-core" {
  interface Request {
    requestId?: string;
    principal?: Principal;
    // read by the MCP transport as authInfo
    auth?: { token: string; clientId: string; scopes: string[]; extra?: Record<string, unknown> };
  }
}

export class KeyStore {
  constructor(private pool: pg.Pool, private pepper: string) {}

  async verify(presented: string | undefined): Promise<Principal | null> {
    const keyId = parseKeyId(presented);
    if (!keyId || !presented) return null;
    const { rows } = await this.pool.query("SELECT key_hash, team, revoked_at FROM api_keys WHERE key_id = $1", [keyId]);
    const row = rows[0];
    const ok = digestsMatch(hashKey(presented, this.pepper), row ? row.key_hash : DUMMY_HASH); // same work for unknown ids
    if (!row || !ok || row.revoked_at !== null || !Object.prototype.hasOwnProperty.call(TEAM_SCOPES, row.team)) return null;
    return principalFor(keyId, row.team);
  }
}

/** Sliding one-minute window per key. In-process; use Redis when running several replicas. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private limit: number) {}

  allow(keyId: string): { ok: boolean; retryAfter: number } {
    const now = Date.now();
    const q = (this.hits.get(keyId) ?? []).filter((t) => now - t < 60_000);
    if (q.length >= this.limit) {
      this.hits.set(keyId, q);
      return { ok: false, retryAfter: Math.max(1, Math.ceil((60_000 - (now - q[0])) / 1000)) };
    }
    q.push(now);
    this.hits.set(keyId, q);
    return { ok: true, retryAfter: 0 };
  }
}

export function extractKey(req: Request): string | undefined {
  const k = req.headers["x-api-key"];
  if (typeof k === "string" && k.trim()) return k.trim();
  const auth = req.headers.authorization;
  if (auth && auth.slice(0, 7).toLowerCase() === "bearer ") return auth.slice(7).trim();
  return undefined;
}

const globToRegex = (pattern: string) =>
  new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$", "i");

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction) {
  req.requestId = randomUUID().replaceAll("-", "");
  res.setHeader("x-request-id", req.requestId);
  next();
}

export function authMiddleware(deps: { keystore: KeyStore; audit: AuditLog; settings: Settings; limiter?: RateLimiter }) {
  const limiter = deps.limiter ?? new RateLimiter(deps.settings.rateLimitPerMinute);
  const hostRes = deps.settings.mcpAllowedHosts.map(globToRegex);
  const originRes = deps.settings.mcpAllowedOrigins.map(globToRegex);

  const auditSafe = async (entry: Parameters<AuditLog["write"]>[0]) => {
    try {
      await deps.audit.write(entry);
    } catch (e) { // never let an audit failure turn a 401 into something more revealing
      console.error("audit write failed", (e as Error).message);
    }
  };

  return async (req: Request, res: Response, next: NextFunction) => {
    // mounted on /ask and /mcp, so req.path is relative to the mount point; baseUrl is the mount
    const mount = req.baseUrl || req.path;
    const iface = mount.startsWith("/mcp") ? "mcp" : "api";
    const tool = mount.replace(/^\//, "") || "root";
    const requestId = req.requestId!;
    try {
      const principal = await deps.keystore.verify(extractKey(req));
      if (!principal) {
        await auditSafe({ requestId, interface: iface, tool, outcome: "unauthorized", statusCode: 401 });
        res.status(401).setHeader("www-authenticate", 'ApiKey realm="ska"').json(UNAUTHORIZED);
        return;
      }
      if (iface === "mcp") {
        const host = req.headers.host ?? "";
        const origin = req.headers.origin;
        if (!hostRes.some((r) => r.test(host)) || (origin !== undefined && !originRes.some((r) => r.test(origin)))) {
          await auditSafe({ requestId, interface: iface, tool, outcome: "rejected", principal, statusCode: 403 });
          res.status(403).json({ error: "forbidden_origin" });
          return;
        }
      }
      const { ok, retryAfter } = limiter.allow(principal.keyId);
      if (!ok) {
        await auditSafe({ requestId, interface: iface, tool, outcome: "rate_limited", principal, statusCode: 429 });
        res.status(429).setHeader("retry-after", String(retryAfter)).json({ error: "rate_limited" });
        return;
      }
      req.principal = principal;
      req.auth = { token: "verified", clientId: principal.keyId, scopes: [], extra: { principal } };
      next();
    } catch (e) {
      next(e);
    }
  };
}
