// Admin CLI:
//   node dist/cli.js migrate
//   node dist/cli.js ingest
//   node dist/cli.js keys create --team <hr|finance|general> [--label name]   (prints the key once)
//   node dist/cli.js keys revoke <keyId>
//   node dist/cli.js keys list
//   node dist/cli.js keys bootstrap        (seeds SKA_BOOTSTRAP_KEYS - dev/demo)
//   node dist/cli.js graph [--out file]    (agent graph as Mermaid)
//   node dist/cli.js download-models

import { writeFileSync } from "node:fs";
import { buildGraph } from "./agent/graph.js";
import { loadSettings } from "./config.js";
import { adminClient, migrate } from "./db.js";
import { ingest } from "./ingest/pipeline.js";
import { getModels } from "./retrieval/models.js";
import { generateKey, hashKey, parseKeyId } from "./security/keys.js";
import { TEAM_SCOPES } from "./security/policy.js";

const s = loadSettings();
const [cmd, sub, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

async function keys() {
  const c = await adminClient(s);
  try {
    if (sub === "create") {
      const team = flag("team") ?? "";
      if (!(team in TEAM_SCOPES)) throw new Error(`unknown team '${team}'; choose from ${Object.keys(TEAM_SCOPES).join(", ")}`);
      const { keyId, key } = generateKey();
      const label = flag("label") ?? null;
      await c.query("INSERT INTO api_keys (key_id, key_hash, team, label) VALUES ($1,$2,$3,$4)", [keyId, hashKey(key, s.keyPepper), team, label]);
      console.log(JSON.stringify({ key_id: keyId, team, label, api_key: key }));
    } else if (sub === "revoke") {
      const r = await c.query("UPDATE api_keys SET revoked_at = now() WHERE key_id = $1 AND revoked_at IS NULL", [rest[0]]);
      console.log(r.rowCount ? "revoked" : "not found or already revoked");
    } else if (sub === "list") {
      const r = await c.query("SELECT key_id, team, label, created_at, revoked_at FROM api_keys ORDER BY created_at");
      for (const row of r.rows) console.log(JSON.stringify({ key_id: row.key_id, team: row.team, label: row.label, created_at: row.created_at, revoked: row.revoked_at !== null }));
    } else if (sub === "bootstrap") {
      let n = 0;
      for (const entry of s.bootstrapKeys.split(",").map((e) => e.trim()).filter(Boolean)) {
        const [label, team, ...keyParts] = entry.split(":");
        const key = keyParts.join(":");
        const keyId = parseKeyId(key);
        if (!keyId || !(team in TEAM_SCOPES)) {
          console.error(`skipping malformed bootstrap entry '${label}'`);
          continue;
        }
        await c.query(
          `INSERT INTO api_keys (key_id, key_hash, team, label) VALUES ($1,$2,$3,$4)
           ON CONFLICT (key_id) DO UPDATE SET key_hash = EXCLUDED.key_hash, team = EXCLUDED.team, label = EXCLUDED.label`,
          [keyId, hashKey(key, s.keyPepper), team, label],
        );
        n++;
      }
      console.log(`bootstrapped ${n} key(s)`);
    } else {
      throw new Error("usage: keys create|revoke|list|bootstrap");
    }
  } finally {
    await c.end();
  }
}

switch (cmd) {
  case "migrate":
    await migrate(s);
    console.log("migrated");
    break;
  case "ingest": {
    const { embedder } = await getModels(s);
    console.log(JSON.stringify(await ingest(s, embedder), null, 2));
    break;
  }
  case "keys":
    await keys();
    break;
  case "graph": {
    const mermaid = (await buildGraph(s.maxRewrites).getGraphAsync()).drawMermaid();
    const out = sub === "--out" ? rest[0] : undefined;
    if (out) {
      writeFileSync(out, mermaid);
      console.log(`wrote ${out}`);
    } else console.log(mermaid);
    break;
  }
  case "download-models": {
    const { embedder, reranker } = await getModels(s);
    await embedder.embedQuery("warm up");
    await reranker.score("warm up", ["warm up"]);
    console.log(`models ready in ${s.modelsDir}`);
    break;
  }
  default:
    console.error("usage: cli.js migrate|ingest|keys|graph|download-models");
    process.exit(2);
}
process.exit(0);
