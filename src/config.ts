// Settings, all overridable with SKA_* env vars. Loads .env if present (real env vars take precedence).
import { existsSync } from "node:fs";

if (existsSync(".env") && !process.env.SKA_SKIP_DOTENV) {
  process.loadEnvFile(".env"); // does not override variables that are already set
}

const env = (name: string): string | undefined => {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
};
const str = (name: string, d: string) => env(name) ?? d;
const num = (name: string, d: number) => {
  const v = env(name);
  if (v === undefined) return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};
const bool = (name: string, d: boolean) => {
  const v = env(name);
  return v === undefined ? d : ["1", "true", "yes", "on"].includes(v.toLowerCase());
};
const list = (name: string, d: string[]) => {
  const v = env(name);
  return v === undefined ? d : v.split(",").map((s) => s.trim()).filter(Boolean);
};

export interface Settings {
  // databases
  databaseUrl: string; // request path: least-privilege role, subject to row-level security
  adminDatabaseUrl: string; // migrations, ingestion and key management only
  appDbPassword: string;
  dbPoolMax: number;
  // documents and models
  docsDir: string;
  modelsDir: string;
  embedModel: string;
  embedDim: number;
  embedQueryPrefix: string;
  rerankModel: string;
  modelDtype: string;
  onnxThreads: number;
  rerankBatchSize: number;
  maxChunkWords: number;
  allowModelDownload: boolean;
  // retrieval
  retrievalMode: "hybrid" | "dense" | "sparse";
  rerankEnabled: boolean;
  candidateK: number;
  rrfK: number;
  summaryPenalty: number;
  searchMinScore: number;
  searchMaxTopK: number;
  // agent
  agentTopK: number;
  agentMaxChunks: number;
  gradeFloor: number;
  maxRewrites: number;
  askTimeoutMs: number;
  // LLM
  llmModel: string;
  llmBaseUrl: string;
  llmApiKey?: string;
  llmTimeoutMs: number;
  llmMaxWaitMs: number;
  // API / security
  port: number;
  keyPepper: string;
  maxQuestionChars: number;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  mcpAllowedHosts: string[];
  mcpAllowedOrigins: string[];
  bootstrapKeys: string;
}

export function loadSettings(overrides: Partial<Settings> = {}): Settings {
  const s: Settings = {
    databaseUrl: str("SKA_DATABASE_URL", "postgresql://ska_app:ska_app_dev@127.0.0.1:5433/ska"),
    adminDatabaseUrl: str("SKA_ADMIN_DATABASE_URL", "postgresql://ska_owner:ska_owner_dev@127.0.0.1:5433/ska"),
    appDbPassword: str("SKA_APP_DB_PASSWORD", "ska_app_dev"),
    dbPoolMax: num("SKA_DB_POOL_MAX", 10),

    docsDir: str("SKA_DOCS_DIR", "data/docs"),
    modelsDir: str("SKA_MODELS_DIR", ".models"),
    embedModel: str("SKA_EMBED_MODEL", "Xenova/bge-small-en-v1.5"),
    embedDim: num("SKA_EMBED_DIM", 384),
    // BGE v1.5 retrieval instruction for short queries; passages get no prefix.
    embedQueryPrefix: env("SKA_EMBED_QUERY_PREFIX") ?? "Represent this sentence for searching relevant passages: ",
    rerankModel: str("SKA_RERANK_MODEL", "Xenova/ms-marco-MiniLM-L-6-v2"),
    // 8-bit weights: scores within 0.1 of fp32, noticeably faster
    modelDtype: str("SKA_MODEL_DTYPE", "q8"),
    // all cores is slower for models this small
    onnxThreads: num("SKA_ONNX_THREADS", 4),
    rerankBatchSize: num("SKA_RERANK_BATCH_SIZE", 8),
    maxChunkWords: num("SKA_MAX_CHUNK_WORDS", 450),
    allowModelDownload: bool("SKA_ALLOW_MODEL_DOWNLOAD", true),

    retrievalMode: str("SKA_RETRIEVAL_MODE", "hybrid") as Settings["retrievalMode"],
    rerankEnabled: bool("SKA_RERANK_ENABLED", true),
    // candidates per retriever; 12 was as accurate as 20 on the eval set and faster
    candidateK: num("SKA_CANDIDATE_K", 12),
    rrfK: num("SKA_RRF_K", 60),
    summaryPenalty: num("SKA_SUMMARY_PENALTY", 3.0), // subtracted from rerank logit for glossary/FAQ chunks
    searchMinScore: num("SKA_SEARCH_MIN_SCORE", -6.0),
    searchMaxTopK: num("SKA_SEARCH_MAX_TOP_K", 10),

    agentTopK: num("SKA_AGENT_TOP_K", 6),
    agentMaxChunks: num("SKA_AGENT_MAX_CHUNKS", 8),
    // skip the grader call when the best rerank score is below this (answerable questions score > +1.7)
    gradeFloor: num("SKA_GRADE_FLOOR", -4.0),
    maxRewrites: num("SKA_MAX_REWRITES", 1),
    askTimeoutMs: num("SKA_ASK_TIMEOUT_MS", 180_000),

    llmModel: str("SKA_LLM_MODEL", "openai/gpt-oss-120b"),
    llmBaseUrl: str("SKA_LLM_BASE_URL", "https://api.groq.com/openai/v1"),
    llmApiKey: env("SKA_LLM_API_KEY"),
    llmTimeoutMs: num("SKA_LLM_TIMEOUT_MS", 60_000),
    llmMaxWaitMs: num("SKA_LLM_MAX_WAIT_MS", 90_000), // time to wait out 429s within one call (free tiers)

    port: num("SKA_PORT", 8000),
    keyPepper: str("SKA_KEY_PEPPER", "dev-pepper-change-me"),
    maxQuestionChars: num("SKA_MAX_QUESTION_CHARS", 1000),
    maxBodyBytes: num("SKA_MAX_BODY_BYTES", 64 * 1024),
    rateLimitPerMinute: num("SKA_RATE_LIMIT_PER_MINUTE", 120),
    mcpAllowedHosts: list("SKA_MCP_ALLOWED_HOSTS", ["localhost:*", "127.0.0.1:*", "api:*"]),
    mcpAllowedOrigins: list("SKA_MCP_ALLOWED_ORIGINS", ["http://localhost:*", "http://127.0.0.1:*"]),
    bootstrapKeys: str("SKA_BOOTSTRAP_KEYS", ""),
  };
  return { ...s, ...overrides };
}
