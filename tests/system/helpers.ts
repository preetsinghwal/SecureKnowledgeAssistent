// Black-box helpers: talk to the running stack (docker compose up) over HTTP only,
// plus a direct Postgres connection for checks that must bypass the app (RLS, audit log).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import YAML from "yaml";
import { loadSettings } from "../../src/config.js";

// 127.0.0.1, not localhost: on Windows "localhost" tries IPv6 first and stalls ~2 s per connection.
export const BASE = process.env.SKA_TEST_BASE_URL ?? "http://127.0.0.1:8000";
export const settings = loadSettings();
export const gold = YAML.parse(readFileSync("eval/gold.yaml", "utf8"));

export const keys: Record<string, string> = Object.fromEntries(
  settings.bootstrapKeys.split(",").map((e) => e.trim()).filter(Boolean).map((e) => {
    const [, team, ...rest] = e.split(":");
    return [team, rest.join(":")];
  }),
);

export async function stackUp(): Promise<boolean> {
  try {
    return (await fetch(`${BASE}/readyz`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}

export const MCP_HEADERS = { accept: "application/json, text/event-stream", "content-type": "application/json" };
export const jsonrpc = (method: string, params: object = {}) => ({ jsonrpc: "2.0", id: randomUUID(), method, params });

export async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const t0 = performance.now();
  const r = await fetch(`${BASE}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const ms = performance.now() - t0;
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: r.status, headers: r.headers, json, text, ms };
}

/** Call one MCP tool with the official client; return the structured result. */
export async function mcpCall(key: string, tool: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: "system-tests", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { "x-api-key": key } } }));
  try {
    const r: any = await client.callTool({ name: tool, arguments: args });
    if (r.isError) throw new Error(`tool error: ${JSON.stringify(r.content)}`);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  } finally {
    await client.close();
  }
}

export const dump = (o: unknown) => JSON.stringify(o);
export const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
