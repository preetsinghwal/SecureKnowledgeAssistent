// Which document tags each key team can read. Enforced in SQL and by row-level security - never by a prompt.

export const DOC_TEAMS: ReadonlySet<string> = new Set(["hr", "finance", "all"]);

export const TEAM_SCOPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  hr: Object.freeze(["all", "hr"]),
  finance: Object.freeze(["all", "finance"]),
  general: Object.freeze(["all"]),
});

/** Who is calling. Built only by the auth layer from a verified API key. Immutable. */
export interface Principal {
  readonly keyId: string;
  readonly team: string;
  readonly allowedTeams: readonly string[];
}

export function principalFor(keyId: string, team: string): Principal {
  const scopes = Object.prototype.hasOwnProperty.call(TEAM_SCOPES, team) ? TEAM_SCOPES[team] : undefined;
  if (!scopes) throw new Error("unknown team"); // fail closed
  return Object.freeze({ keyId, team, allowedTeams: scopes });
}

export const allowedCsv = (p: Principal): string => p.allowedTeams.join(",");
