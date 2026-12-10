# Secure Knowledge Assistant

Answers employee questions from company documents, with the document and section cited for every answer.
Each caller only sees what their team is allowed to read, and the assistant says "I don't know" when the
documents don't have the answer. It runs as an **MCP server** (for Claude and other MCP clients) and as a
**REST API** (`POST /ask`) from one Docker Compose stack.

Node.js 22 + TypeScript, Express, LangGraph.js, the MCP TypeScript SDK, Postgres with pgvector, and local
ONNX models via transformers.js.

Evaluation results: [`eval/report.md`](eval/report.md).

## Running it

You need Docker with Compose v2.

```bash
cp .env.example .env
# fill in the LLM key (see "Choosing the model" below) and replace the demo API keys and the pepper
docker compose up --build
```

On start-up the API container creates the schema, ingests `data/docs/`, seeds the demo keys from
`SKA_BOOTSTRAP_KEYS` and listens on `http://127.0.0.1:8000`. The first build downloads the models
(~150 MB) into the image, so later starts work offline.

```bash
curl -s http://127.0.0.1:8000/ask \
  -H "X-API-Key: <hr key>" -H "content-type: application/json" \
  -d '{"question": "How many days of annual leave do employees get?"}'
```

```json
{
  "answer": "Full-time employees receive 24 days of paid annual leave per calendar year.",
  "answered": true,
  "citations": [{ "doc_id": "hr-leave-policy", "title": "Leave Policy", "version": "2.0",
                  "section_id": "annual-leave", "section": "Annual Leave", "heading_path": "Leave Policy > Annual Leave" }],
  "request_id": "6f0c..."
}
```

On Windows PowerShell use `curl.exe`, not the `curl` alias.

### Web UI

Open **http://127.0.0.1:8000/** and paste an API key. The sidebar shows which documents that key can read.
- **Ask:** questions go through `POST /ask`, and you see the answer with its sources, or the standard
  "I don't know".
- **Search:** uses the MCP tools directly (`search_knowledge`, then *Open section* for
  `get_document_section`), so you can see what each key can and can't reach.

The key is only kept in the page's memory, never stored. The page is plain HTML/CSS/JS served by the API
with a strict Content-Security-Policy (no inline scripts, no external resources).

### Choosing the model

`POST /ask` needs an LLM; the MCP tools don't. Any OpenAI-compatible chat API works.

| Option | `.env` |
| --- | --- |
| Groq free tier (default) | `SKA_LLM_API_KEY=<key from console.groq.com>`, `SKA_LLM_MODEL=openai/gpt-oss-120b` |
| Gemini, OpenRouter, local Ollama | same, plus `SKA_LLM_BASE_URL` (Ollama needs no key) |

The retrieved passages are numbered in the prompt and the model marks which ones it used, like `[2]`.
The server turns those markers into citations and refuses answers that don't have any.

### Using it from Claude Code (MCP)

```bash
claude mcp add --transport http knowledge http://127.0.0.1:8000/mcp --header "X-API-Key: <your key>"
```

### Managing keys

```bash
docker compose exec api node dist/cli.js keys create --team finance --label alice   # prints the key once
docker compose exec api node dist/cli.js keys list
docker compose exec api node dist/cli.js keys revoke <keyId>                        # takes effect immediately
```

## How it works

```
 MCP client ──X-API-Key──┐               company apps ──POST /ask──┐
                         ▼                                         ▼
      ┌──────────────────────────── Express (one process) ─────────────────────────┐
      │ auth middleware: key -> principal { keyId, team, allowedTeams }            │──► audit_log
      │   /mcp -> MCP server (Streamable HTTP, stateless; 3 tools)                 │
      │   /ask -> LangGraph agent                                                  │
      │        both go through KnowledgeService(principal) - the only data access  │
      └──────────────────────────────────┬─────────────────────────────────────────┘
                                         ▼
          Postgres 17 + pgvector + full-text search, row-level security, least-privilege app role
```

**Ingestion** (`src/ingest`). Each file needs front matter with `title`, `doc_id`, `team`, `date` and
`version`; anything invalid is rejected, never defaulted to `all`. Documents are split on `##` sections, or
on `###` subsections where a chapter has them, and each chunk keeps its heading path
("Employee Handbook 2026 > 5. Remote and Hybrid Working > 5.3 ..."). Only the highest version of each
`doc_id` is indexed, so the old Leave Policy is kept as history but never searched. Glossary, FAQ and
quick-reference sections are tagged so they rank below the main sections that state the same facts.

**Retrieval** (`src/retrieval`). Vector search (bge-small) and Postgres full-text search, merged with
reciprocal rank fusion, then reranked with a MiniLM cross-encoder. Both models run locally, so document text
never goes to a third-party embedding API.

**Agent** (`src/agent`), generated from code with `node dist/cli.js graph`:

```mermaid
graph TD;
    START([start]) --> route;
    route -. knowledge .-> retrieve;
    route -. smalltalk .-> smalltalk;
    route -. sources .-> sources;
    retrieve --> grade;
    grade -. answerable .-> generate;
    grade -. "not answerable, no rewrite yet" .-> rewrite;
    grade -. "not answerable after rewrite" .-> refuse;
    rewrite --> retrieve;
    generate --> verify;
    verify -. grounded .-> END([end]);
    verify -. "insufficient / uncited / unknown number" .-> refuse;
    refuse --> END;
    smalltalk --> END;
    sources --> END;
```

- **route** classifies the question and splits compound questions into up to 3 searches.
- **grade** asks the model which excerpts actually *state* the answer. A section that only points to another
  policy ("see the Leave Policy") doesn't count. When the best rerank score is very low, this call is skipped.
- **rewrite** runs at most once.
- **generate** answers only from the graded excerpts and cites them.
- **verify** refuses answers with no citation, or with a number that isn't in the retrieved text. That stops
  the model filling gaps from its own training data, for example guessing a salary band.
- **refuse** always returns the same fixed sentence.

The caller's principal is passed to the graph as runtime context, not state, so nothing the model returns
can change whose documents are searched.

## Security

- **Keys:** `ska_<keyId>_<40 random chars>`. Only an HMAC-SHA256 of the key is stored, and comparisons are
  constant-time. Missing, malformed, unknown, wrong and revoked keys all get the same `401`, on every MCP
  request too (`initialize`, `tools/list`, `tools/call`). Keys are read from `X-API-Key` or
  `Authorization: Bearer`, never from the URL.
- **Access control:**
  - `hr` reads `hr` + `all`, `finance` reads `finance` + `all`, `general` reads `all`.
  - The rule is applied in the SQL `WHERE` clause and again by Postgres row-level security.
  - The app connects as a role that can read content and only insert into the audit log.
  - No API or tool accepts a team parameter; `/ask` rejects unknown body fields with 422.
- **Restricted looks like missing:**
  - Restricted rows are never search candidates, so results and timing depend only on what the caller can
    read.
  - `get_document_section` for a restricted id returns exactly what a made-up id returns.
  - Refusals are one fixed string, and answers never point to policies the caller can't see.
- **Prompt injection:** document text is treated as data in the prompts. More importantly, the injected note in
  the holiday list can't make the server fetch HR rows for a general key.
- **Audit log:** one row per call with time, request id, endpoint/tool, key id (never the key), team, query,
  outcome, cited section ids, latency and token counts. It never stores answers or document text. If the audit
  write fails, `/ask` returns 503 instead of an unaudited answer.
- **Hardening:**
  - 64 KB body limit and a per-key rate limit.
  - Host/Origin allow-list on `/mcp`.
  - Read-only container running as a non-root user.
  - Ports bound to 127.0.0.1.

## API

**`POST /ask`**: header `X-API-Key`; body `{"question": "..."}` (1-1000 characters).
- `200`: `{ answer, answered, citations, request_id }`. A refusal has `answered: false` and `citations: []`.
- Errors: `401`, `413` (too large), `422` (invalid body), `429` (rate limited), `503` (model unavailable).

**MCP tools** at `/mcp`:

| Tool | Arguments | Returns |
| --- | --- | --- |
| `search_knowledge` | `query`, `top_k` (1-10) | matching sections with `doc_id`, `section_id`, title, version, text and score; or `{ results: [], message: "No matching content found." }` |
| `get_document_section` | `doc_id`, `section` (id like `annual-leave`, number like `5.3`, or chapter like `5`) | the section text, or `{ found: false, message: "No matching content found." }` |
| `list_sources` | none | documents the caller can read (latest versions), with their sections |

`GET /healthz` and `GET /readyz` need no key.

## Tests and evaluation

```bash
npm ci
npm test                    # unit tests, nothing needs to be running
docker compose up -d
npm run test:system         # black-box: attacks A1-A6, Part F source lists, RLS, audit log, web UI
npm run test:integration    # /ask end to end against the real database, scripted model
npm run eval -- retrieval   # retrieval accuracy + ablations
npm run eval -- chunking    # Part G chunking comparison
npm run eval -- answers     # end to end through POST /ask (needs the LLM key); add --delay-ms for free tiers
npm run eval -- report      # writes eval/report.md
```

The gold set in [`eval/gold.yaml`](eval/gold.yaml) is the assessment answer key: expected facts, every
acceptable citation, the key for each question, and strings from restricted documents that must never reach
someone without access.

## Configuration

All settings are `SKA_*` environment variables (see `src/config.ts`). The ones you're most likely to change:

| Variable | Default | |
| --- | --- | --- |
| `SKA_LLM_BASE_URL` | `https://api.groq.com/openai/v1` | |
| `SKA_LLM_MODEL` | `openai/gpt-oss-120b` | |
| `SKA_LLM_API_KEY` | | |
| `SKA_KEY_PEPPER` | dev value | changing it invalidates every key |
| `SKA_SUMMARY_PENALTY` | `3` | how far FAQ/glossary sections are pushed down |
| `SKA_GRADE_FLOOR` | `-4` | below this rerank score the grader call is skipped |
| `SKA_ONNX_THREADS` | `4` | |
| `SKA_RATE_LIMIT_PER_MINUTE` | `120` | per key |

## Scaling notes

- **Search:** about 240 chunks are scanned exactly. For a much bigger corpus, add per-team HNSW indexes (or
  move to a dedicated vector store) and keep the team filter inside the index query.
- **Access model:** for real permissions, replace the single `team` tag with an ACL array synced from the
  source system, stored apart from the vectors so a permission change doesn't need re-embedding.
- **Multiple replicas:** the API is stateless (the MCP transport too). The rate limiter is in-process, so move
  it to Redis when running more than one.
- **Ingestion:** it already re-embeds only changed chunks. For large volumes, move it to a queue worker.

## Known limitations

- The embedder is English-only.
- The verify step checks numbers, not every claim; a second model pass as a faithfulness check would catch
  more, at extra cost.
- Questions about superseded versions get "I don't know", because only the current version is searchable.
  That's deliberate.

## Layout

```
src/
  config.ts            settings
  security/            key format/hashing, team policy
  ingest/              front matter, chunker, versions, sync
  retrieval/           local models, KnowledgeService
  agent/               LangGraph graph, prompts, model adapters, grounding check
  api/                 Express app, auth middleware
  mcp/                 MCP tools
  audit.ts, db.ts, cli.ts, server.ts
  sql/schema.sql       tables, app role, row-level security
public/                web UI (index.html, app.js, styles.css)
data/docs/             sample documents (the answer key is deliberately not here)
eval/                  gold set, runner, report
tests/unit, tests/integration, tests/system
docs/graph.mmd         agent graph, generated
```
