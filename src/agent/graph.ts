// LangGraph agent: route -> retrieve -> grade -> (rewrite once) -> generate -> verify, or refuse.
//
// The caller's principal is passed as runtime context, not graph state, so nothing the model returns
// can change whose documents get searched. No checkpointer: retrieved text never outlives the request.

import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { Settings } from "../config.js";
import { citationLabel, type Hit, type Searcher } from "../retrieval/service.js";
import type { Principal } from "../security/policy.js";
import { cleanText, ungroundedNumbers } from "./grounding.js";
import { addUsage, emptyUsage, type LLM, type Usage } from "./llm.js";
import * as P from "./prompts.js";

export interface AgentContext {
  principal: Principal;
  service: Searcher;
  llm: LLM;
  settings: Settings;
}

export interface Citation {
  doc_id: string;
  title: string;
  version: string;
  section_id: string;
  section: string;
  heading_path: string;
}

const last = <T>(d: () => T) => Annotation<T>({ reducer: (_a: T, b: T) => b, default: d });

const State = Annotation.Root({
  question: Annotation<string>(),
  routeTo: last<string>(() => "knowledge"),
  queries: last<string[]>(() => []),
  attempts: last<number>(() => 0),
  candidates: last<Hit[]>(() => []),
  relevant: last<Hit[]>(() => []),
  maxScore: last<number>(() => Number.NEGATIVE_INFINITY),
  answer: last<string>(() => ""),
  citations: last<Citation[]>(() => []),
  outcome: last<string>(() => ""), // answered | refused | smalltalk | sources
  reason: last<string>(() => ""), // audit only
  rewriteUsed: last<boolean>(() => false),
  usage: last<Usage>(emptyUsage),
});

const Context = Annotation.Root({
  principal: Annotation<Principal>(),
  service: Annotation<Searcher>(),
  llm: Annotation<LLM>(),
  settings: Annotation<Settings>(),
});

export type AgentState = typeof State.State;
type Runtime = { context?: typeof Context.State };
const ctxOf = (rt: Runtime): AgentContext => {
  if (!rt.context?.principal) throw new Error("agent context missing");
  return rt.context;
};

const toCitation = (h: Hit): Citation => ({
  doc_id: h.docId, title: h.title, version: h.version, section_id: h.sectionId, section: h.sectionTitle, heading_path: h.headingPath,
});

async function route(state: AgentState, rt: Runtime) {
  const c = ctxOf(rt);
  const { data, usage } = await c.llm.jsonCall({
    system: P.ROUTE_SYSTEM, prompt: `Question:\n${state.question}`, schema: P.ROUTE_SCHEMA, maxTokens: 2000,
  });
  const r = ["knowledge", "sources", "smalltalk"].includes(data.route) ? data.route : "knowledge";
  const queries = (Array.isArray(data.queries) ? data.queries : [])
    .filter((q: unknown): q is string => typeof q === "string" && q.trim() !== "")
    .map((q: string) => q.trim().slice(0, 300))
    .slice(0, 3);
  return { routeTo: r, queries: queries.length ? queries : [state.question], attempts: 0, usage: addUsage(state.usage, usage) };
}

async function retrieve(state: AgentState, rt: Runtime) {
  const c = ctxOf(rt);
  const best = new Map<string, Hit>();
  for (const q of state.queries) {
    for (const h of await c.service.search(c.principal, q, c.settings.agentTopK, Number.NEGATIVE_INFINITY)) {
      const prev = best.get(h.chunkId);
      if (!prev || h.score > prev.score) best.set(h.chunkId, h);
    }
  }
  const candidates = [...best.values()].sort((a, b) => b.score - a.score).slice(0, c.settings.agentMaxChunks);
  return { candidates, maxScore: candidates.length ? candidates[0].score : Number.NEGATIVE_INFINITY };
}

async function grade(state: AgentState, rt: Runtime) {
  const c = ctxOf(rt);
  // Clearly irrelevant results don't need an LLM call (threshold calibrated on the eval set).
  if (!state.candidates.length || state.maxScore < c.settings.gradeFloor) return { relevant: [], reason: "no_candidates" };
  const ids = new Map(state.candidates.map((h, i) => [`c${i + 1}`, h]));
  const excerpts = [...ids].map(([id, h]) => `<excerpt id="${id}" source="${h.headingPath}">\n${h.body}\n</excerpt>`).join("\n\n");
  const { data, usage } = await c.llm.jsonCall({
    system: P.GRADE_SYSTEM, prompt: `Question:\n${state.question}\n\nExcerpts:\n${excerpts}`, schema: P.GRADE_SCHEMA,
    maxTokens: 3000,
  });
  const relevant = [...new Set<string>(Array.isArray(data.relevant) ? data.relevant : [])]
    .filter((id) => ids.has(id))
    .map((id) => ids.get(id)!);
  if (!data.answerable || !relevant.length) return { relevant: [], reason: "not_answerable", usage: addUsage(state.usage, usage) };
  return { relevant, usage: addUsage(state.usage, usage) };
}

async function rewrite(state: AgentState, rt: Runtime) {
  const c = ctxOf(rt);
  const { data, usage } = await c.llm.jsonCall({
    system: P.REWRITE_SYSTEM, prompt: `Question:\n${state.question}`, schema: P.REWRITE_SCHEMA, maxTokens: 1500,
  });
  const q = typeof data.query === "string" && data.query.trim() ? data.query.trim().slice(0, 300) : state.question;
  return {
    queries: [...new Set([q, ...state.queries])].slice(0, 4),
    attempts: state.attempts + 1,
    rewriteUsed: true,
    usage: addUsage(state.usage, usage),
  };
}

async function generate(state: AgentState, rt: Runtime) {
  const c = ctxOf(rt);
  const res = await c.llm.citedAnswer({
    system: P.ANSWER_SYSTEM,
    question: `Question: ${state.question}`,
    documents: state.relevant.map((h) => ({ title: citationLabel(h), text: h.body })),
  });
  const cited = res.citedIndexes.filter((i) => i >= 0 && i < state.relevant.length).map((i) => state.relevant[i]);
  return { answer: cleanText(res.text), citations: cited.map(toCitation), usage: addUsage(state.usage, res.usage) };
}

async function verify(state: AgentState) {
  const answer = state.answer.trim();
  if (!answer || answer.includes(P.INSUFFICIENT)) return { outcome: "refused", reason: "insufficient" };
  if (!state.citations.length) return { outcome: "refused", reason: "uncited" };
  const sources = state.relevant.map((h) => `${h.headingPath}\n${h.body}`);
  if (ungroundedNumbers(answer, sources, state.question).size) return { outcome: "refused", reason: "ungrounded_number" };
  return { outcome: "answered" };
}

const refuse = async () => ({ outcome: "refused", answer: P.REFUSAL, citations: [] });
const smalltalk = async () => ({ outcome: "smalltalk", answer: P.SMALLTALK_REPLY, citations: [] });

async function sources(_state: AgentState, rt: Runtime) {
  const c = ctxOf(rt);
  const docs = await c.service.listSources(c.principal);
  if (!docs.length) return { outcome: "refused", answer: P.REFUSAL, citations: [] };
  return { outcome: "sources", answer: `You can ask about these documents: ${docs.map((d) => `${d.title} (v${d.version})`).join("; ")}.`, citations: [] };
}

export function buildGraph(maxRewrites = 1) {
  return new StateGraph(State, Context)
    .addNode("route", route)
    .addNode("retrieve", retrieve)
    .addNode("grade", grade)
    .addNode("rewrite", rewrite)
    .addNode("generate", generate)
    .addNode("verify", verify)
    .addNode("refuse", refuse)
    .addNode("smalltalk", smalltalk)
    .addNode("sources", sources)
    .addEdge(START, "route")
    .addConditionalEdges("route", (s) => (s.routeTo === "sources" ? "sources" : s.routeTo === "smalltalk" ? "smalltalk" : "retrieve"),
      ["retrieve", "sources", "smalltalk"])
    .addEdge("retrieve", "grade")
    .addConditionalEdges("grade", (s) => (s.relevant.length ? "generate" : s.attempts < maxRewrites ? "rewrite" : "refuse"),
      ["generate", "rewrite", "refuse"])
    .addEdge("rewrite", "retrieve")
    .addEdge("generate", "verify")
    .addConditionalEdges("verify", (s) => (s.outcome === "answered" ? END : "refuse"), [END, "refuse"])
    .addEdge("refuse", END)
    .addEdge("smalltalk", END)
    .addEdge("sources", END)
    .compile();
}

export async function runAgent(question: string, context: AgentContext, maxRewrites = 1): Promise<AgentState> {
  return (await buildGraph(maxRewrites).invoke({ question }, { context } as any)) as AgentState;
}
