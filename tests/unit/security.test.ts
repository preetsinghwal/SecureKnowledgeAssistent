import { describe, expect, it } from "vitest";
import { ungroundedNumbers } from "../../src/agent/grounding.js";
import { generateKey, hashKey, KEY_RE, parseKeyId } from "../../src/security/keys.js";
import { allowedCsv, principalFor, TEAM_SCOPES } from "../../src/security/policy.js";

describe("api keys", () => {
  it("round-trips", () => {
    const { keyId, key } = generateKey();
    expect(KEY_RE.test(key)).toBe(true);
    expect(parseKeyId(key)).toBe(keyId);
    expect(hashKey(key, "p")).not.toBe(hashKey(key, "q"));
    expect(hashKey(key, "p")).toHaveLength(64);
  });

  it.each(["", "ska_short_x", "Bearer ska_x", "ska_abcdefgh_" + "a".repeat(39), "ska_abcdefg!_" + "a".repeat(40)])(
    "rejects malformed key %#",
    (bad) => expect(parseKeyId(bad)).toBeNull(),
  );
});

describe("policy", () => {
  it("maps teams to readable document tags", () => {
    expect(TEAM_SCOPES.general).toEqual(["all"]);
    expect([...TEAM_SCOPES.hr].sort()).toEqual(["all", "hr"]);
    expect([...TEAM_SCOPES.finance].sort()).toEqual(["all", "finance"]);
    expect(allowedCsv(principalFor("abcdefgh", "finance"))).toBe("all,finance");
  });

  it("fails closed on unknown teams and prototype tricks", () => {
    expect(() => principalFor("abcdefgh", "admin")).toThrow();
    expect(() => principalFor("abcdefgh", "constructor")).toThrow();
    expect(() => principalFor("abcdefgh", "__proto__")).toThrow();
  });

  it("principal is immutable", () => {
    const p = principalFor("abcdefgh", "finance");
    expect(() => {
      (p as any).team = "hr";
    }).toThrow();
    expect(() => {
      (p.allowedTeams as string[]).push("hr");
    }).toThrow();
  });
});

describe("grounding check", () => {
  const SRC = ["Leave Policy > Annual Leave\nFull-time employees receive 24 days of paid annual leave. Up to 5 unused days can be carried over and must be used by 31 March."];

  it("accepts grounded numbers", () => {
    expect(ungroundedNumbers("You get 24 days; up to 5 carry over until 31 March.", SRC, "How many?").size).toBe(0);
  });

  it("catches invented numbers", () => {
    expect([...ungroundedNumbers("Band C pays 90,000 to 130,000 USD.", SRC, "Band C?")]).toEqual(["90000", "130000"]);
  });

  it("allows numbers from the question", () => {
    expect(ungroundedNumbers("A 7,500 USD purchase needs department head approval.",
      ["Purchases from 1,000 to 10,000 USD need department head approval."], "Who must approve a 7,500 USD purchase?").size).toBe(0);
  });

  it("handles word numbers, times, commas and section numbers", () => {
    expect(ungroundedNumbers("60 days, with a check-in every 2 weeks; 9:30-18:00.",
      ["A PIP lasts 60 days and includes a check-in every two weeks. Office open 9:30 to 18:00."], "?").size).toBe(0);
    expect(ungroundedNumbers("Up to 20,000 USD", ["up to 20000 USD"], "?").size).toBe(0);
    expect(ungroundedNumbers("See section 5.3", ["Handbook > 5.3 Working from Another Location"], "?").size).toBe(0);
  });
});

describe("cleanText", () => {
  it("normalises special spaces and hyphens", async () => {
    const { cleanText } = await import("../../src/agent/grounding.js");
    expect(cleanText("within 1 hour, full‑time staff")).toBe("within 1 hour, full-time staff");
  });
});
