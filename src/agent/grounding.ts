// Every number in an answer must appear in the retrieved text or in the question.
// Catches the model filling gaps from its own training data (e.g. guessing a salary figure).

const NUM_RE = /\d[\d,]*(?:\.\d+)?/g;
const WORD_RE = /[a-z]+/g;
const WORD_NUMBERS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", fifteen: "15", twenty: "20", thirty: "30", once: "1", twice: "2", first: "1",
  second: "2", third: "3", single: "1", half: "0.5", hundred: "100", fortnight: "2", fortnightly: "2",
};

// Models like to use no-break/thin spaces and non-breaking hyphens ("1 hour", "full‑time").
// Plain characters give API clients predictable text.
export const cleanText = (text: string) => text.replace(/[    ]/g, " ").replace(/[‐‑]/g, "-");

function norm(token: string): string {
  let t = token.replaceAll(",", "");
  if (t.includes(".")) t = t.replace(/0+$/, "").replace(/\.$/, "") || "0";
  return t;
}

export function numbersIn(text: string): Set<string> {
  const nums = new Set([...text.matchAll(NUM_RE)].map((m) => norm(m[0])));
  for (const n of [...nums]) if (n.includes(".")) n.split(".").forEach((p) => nums.add(p)); // "5.3" also allows 5 and 3
  for (const w of text.toLowerCase().match(WORD_RE) ?? []) if (WORD_NUMBERS[w]) nums.add(WORD_NUMBERS[w]);
  return nums;
}

export function ungroundedNumbers(answer: string, sources: string[], question: string): Set<string> {
  const allowed = new Set<string>();
  for (const s of [...sources, question]) for (const n of numbersIn(s)) allowed.add(n);
  return new Set([...answer.matchAll(NUM_RE)].map((m) => norm(m[0])).filter((n) => !allowed.has(n)));
}
