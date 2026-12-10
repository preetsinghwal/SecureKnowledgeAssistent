// What the agent needs from a model. The implementation is in openaiCompat.ts (Groq by default).

export class LLMError extends Error {}
/** Provider down, timed out, rate limited or not configured. Maps to HTTP 503. */
export class LLMUnavailable extends LLMError {}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  calls: number;
}
export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, calls: 0 });
export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  calls: a.calls + b.calls,
});

export interface DocumentIn {
  title: string;
  text: string;
}

export interface CitedAnswer {
  text: string;
  citedIndexes: number[];
  usage: Usage;
}

export type JsonSchema = { type: string; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };

export interface LLM {
  model: string;
  jsonCall(a: { system: string; prompt: string; schema: JsonSchema; maxTokens?: number }): Promise<{ data: Record<string, any>; usage: Usage }>;
  citedAnswer(a: { system: string; question: string; documents: DocumentIn[]; maxTokens?: number }): Promise<CitedAnswer>;
}
