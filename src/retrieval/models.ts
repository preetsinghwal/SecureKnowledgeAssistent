// Local embedding + reranking models (ONNX via transformers.js). Running them in-process means
// document text never leaves the deployment for embedding.
import { AutoModelForSequenceClassification, AutoTokenizer, env, pipeline } from "@huggingface/transformers";
import type { Settings } from "../config.js";

function configureEnv(s: Settings) {
  env.cacheDir = s.modelsDir;
  env.allowRemoteModels = s.allowModelDownload;
}

export interface Embedder {
  modelName: string;
  embedPassages(texts: string[]): Promise<Float32Array[]>;
  embedQuery(query: string): Promise<Float32Array>;
}

export interface Reranker {
  modelName: string;
  score(query: string, docs: string[]): Promise<number[]>;
  warmUp(): Promise<void>;
}

const sessionOptions = (s: Settings) => (s.onnxThreads > 0 ? { intraOpNumThreads: s.onnxThreads, interOpNumThreads: 1 } : {});

export async function loadEmbedder(s: Settings): Promise<Embedder> {
  configureEnv(s);
  const extractor = await pipeline("feature-extraction", s.embedModel, {
    dtype: s.modelDtype as "q8",
    session_options: sessionOptions(s),
  });
  const embed = async (texts: string[]): Promise<Float32Array[]> => {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 16) {
      const t = await extractor(texts.slice(i, i + 16), { pooling: "cls", normalize: true });
      const dim = t.dims[1];
      const data = t.data as Float32Array;
      for (let r = 0; r < t.dims[0]; r++) out.push(data.slice(r * dim, (r + 1) * dim));
    }
    return out;
  };
  return {
    modelName: s.embedModel,
    embedPassages: embed,
    embedQuery: async (q) => (await embed([s.embedQueryPrefix + q]))[0],
  };
}

export async function loadReranker(s: Settings): Promise<Reranker> {
  configureEnv(s);
  const tokenizer = await AutoTokenizer.from_pretrained(s.rerankModel);
  const model = await AutoModelForSequenceClassification.from_pretrained(s.rerankModel, {
    dtype: s.modelDtype as "q8",
    session_options: sessionOptions(s),
  });

  // Scores in input order. Batches are grouped by length because every pair in a batch gets padded
  // to the longest one - mixing one long section into a big batch made reranking about 2x slower.
  async function score(query: string, docs: string[]): Promise<number[]> {
    if (!docs.length) return [];
    const order = docs.map((_, i) => i).sort((a, b) => docs[a].length - docs[b].length);
    const out = new Array<number>(docs.length);
    for (let i = 0; i < order.length; i += s.rerankBatchSize) {
      const idx = order.slice(i, i + s.rerankBatchSize);
      const inputs = tokenizer(new Array(idx.length).fill(query), {
        text_pair: idx.map((j) => docs[j]),
        padding: true,
        truncation: true,
      });
      const { logits } = await model(inputs);
      const rows = logits.tolist() as number[][];
      idx.forEach((j, k) => (out[j] = rows[k][0]));
    }
    return out;
  }

  return {
    modelName: s.rerankModel,
    score,
    async warmUp() {
      const doc = "Handbook > Section\n" + "word ".repeat(120);
      for (const n of [1, 8, 16]) await score("warm up query", new Array(n).fill(doc));
    },
  };
}

let cached: Promise<{ embedder: Embedder; reranker: Reranker }> | undefined;
let cachedKey = "";

/** Load both models once per process (keyed on the settings that affect them). */
export function getModels(s: Settings) {
  const key = [s.embedModel, s.rerankModel, s.modelsDir, s.modelDtype, s.embedQueryPrefix, s.onnxThreads, s.rerankBatchSize].join("|");
  if (!cached || key !== cachedKey) {
    cachedKey = key;
    cached = Promise.all([loadEmbedder(s), loadReranker(s)]).then(([embedder, reranker]) => ({ embedder, reranker }));
  }
  return cached;
}
