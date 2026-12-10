// The request path uses a least-privilege role (ska_app); migrations, ingest and key admin use the owner.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Settings } from "./config.js";
import { allowedCsv, type Principal } from "./security/policy.js";

const here = dirname(fileURLToPath(import.meta.url));

export const makePool = (s: Settings) =>
  new pg.Pool({ connectionString: s.databaseUrl, max: s.dbPoolMax, idleTimeoutMillis: 30_000 });

/** Run `fn` in a transaction in which row-level security sees only the principal's teams. */
export async function scoped<T>(pool: pg.Pool, principal: Principal, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('ska.allowed_teams', $1, true)", [allowedCsv(principal)]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export async function adminClient(s: Settings): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: s.adminDatabaseUrl });
  await c.connect();
  return c;
}

/** A vector as the text literal Postgres accepts for the `vector` type. */
export const toVector = (v: ArrayLike<number>) => `[${Array.from(v).join(",")}]`;

export async function migrate(s: Settings): Promise<void> {
  const ddl = readFileSync(join(here, "sql", "schema.sql"), "utf8").replaceAll("{EMBED_DIM}", String(Math.trunc(s.embedDim)));
  const c = await adminClient(s);
  try {
    await c.query(ddl);
    // ALTER ROLE cannot take a bind parameter; quote the literal safely.
    await c.query(`ALTER ROLE ska_app PASSWORD ${c.escapeLiteral(s.appDbPassword)}`);
  } finally {
    await c.end();
  }
}
