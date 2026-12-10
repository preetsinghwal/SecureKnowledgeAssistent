-- Secure Knowledge Assistant schema. Idempotent: safe to run on every start.
-- Owner role (ska_owner) runs migrations and ingestion.
-- App role (ska_app) serves requests: read-only on content, insert-only on the audit log,
-- and row-level security limits it to the teams set per transaction in `ska.allowed_teams`.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
    doc_id        text        NOT NULL,
    version       text        NOT NULL,
    title         text        NOT NULL,
    team          text        NOT NULL CHECK (team IN ('hr', 'finance', 'all')),
    doc_date      date        NOT NULL,
    status        text        NOT NULL,
    source_path   text        NOT NULL,
    is_latest     boolean     NOT NULL DEFAULT false,
    ingested_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (doc_id, version)
);

-- Only the latest version of each document has chunks, so superseded text is never searchable.
CREATE TABLE IF NOT EXISTS chunks (
    chunk_id      text PRIMARY KEY,
    doc_id        text    NOT NULL,
    version       text    NOT NULL,
    team          text    NOT NULL CHECK (team IN ('hr', 'finance', 'all')),
    title         text    NOT NULL,
    section_id    text    NOT NULL,
    section_no    text,
    section_title text    NOT NULL,
    chapter_id    text,
    chapter_no    text,
    chapter_title text,
    heading_path  text    NOT NULL,
    section_kind  text    NOT NULL DEFAULT 'body',
    ord           integer NOT NULL,
    body          text    NOT NULL,
    content_hash  text    NOT NULL,
    embedding     vector({EMBED_DIM}) NOT NULL,
    tsv           tsvector GENERATED ALWAYS AS (to_tsvector('english', heading_path || ' ' || body)) STORED,
    UNIQUE (doc_id, section_id)
);
CREATE INDEX IF NOT EXISTS chunks_tsv_idx  ON chunks USING gin (tsv);
CREATE INDEX IF NOT EXISTS chunks_team_idx ON chunks (team);
-- No ANN index: ~240 chunks are scanned exactly in well under a millisecond, and exact
-- search has no filtered-HNSW recall loss. Add per-team partial HNSW indexes at scale.

CREATE TABLE IF NOT EXISTS api_keys (
    key_id      text PRIMARY KEY,
    key_hash    text        NOT NULL,
    team        text        NOT NULL CHECK (team IN ('hr', 'finance', 'general')),
    label       text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    revoked_at  timestamptz
);

CREATE TABLE IF NOT EXISTS audit_log (
    id           bigserial PRIMARY KEY,
    ts           timestamptz NOT NULL DEFAULT now(),
    request_id   text        NOT NULL,
    interface    text        NOT NULL,          -- api | mcp
    tool         text        NOT NULL,          -- ask | search_knowledge | get_document_section | list_sources | ...
    key_id       text,                          -- public half of the key, never the key
    team         text,
    query        text,                          -- caller input, truncated
    outcome      text        NOT NULL,          -- answered | refused | not_found | ok | unauthorized | rate_limited | error
    status_code  integer,
    result_count integer,
    cited        text[],                        -- chunk ids only, never content
    rewrite_used boolean,
    latency_ms   integer,
    detail       jsonb                          -- counters and enums only
);
CREATE INDEX IF NOT EXISTS audit_log_ts_idx ON audit_log (ts);

-- ---------------------------------------------------------------- app role
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ska_app') THEN
        CREATE ROLE ska_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO ska_app;
REVOKE ALL ON documents, chunks, api_keys, audit_log FROM ska_app;
GRANT SELECT ON documents, chunks, api_keys TO ska_app;
GRANT INSERT ON audit_log TO ska_app;                 -- append-only: no SELECT/UPDATE/DELETE
GRANT USAGE ON SEQUENCE audit_log_id_seq TO ska_app;

ALTER TABLE chunks    ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS team_scope ON chunks;
CREATE POLICY team_scope ON chunks FOR SELECT TO ska_app
    USING (team = ANY (string_to_array(current_setting('ska.allowed_teams', true), ',')));

DROP POLICY IF EXISTS team_scope ON documents;
CREATE POLICY team_scope ON documents FOR SELECT TO ska_app
    USING (is_latest AND team = ANY (string_to_array(current_setting('ska.allowed_teams', true), ',')));
