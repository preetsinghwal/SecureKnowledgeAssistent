// Picks the one searchable version per doc_id. Done across all teams before access rules apply,
// so an older copy with a different team tag can't stay "current" for someone.
import { compareVersions, isSuperseded, type ParsedDocument } from "./parse.js";

export class IngestError extends Error {}

export interface VersionPlan {
  latest: Map<string, ParsedDocument>;
  allVersions: ParsedDocument[];
  warnings: string[];
}

export function planVersions(docs: ParsedDocument[]): VersionPlan {
  const plan: VersionPlan = { latest: new Map(), allVersions: [...docs], warnings: [] };
  const groups = new Map<string, ParsedDocument[]>();
  for (const d of docs) groups.set(d.docId, [...(groups.get(d.docId) ?? []), d]);

  for (const [docId, versions] of groups) {
    versions.sort((a, b) => compareVersions(b.version, a.version) || b.date.localeCompare(a.date));
    if (versions.length > 1 && compareVersions(versions[0].version, versions[1].version) === 0) {
      throw new IngestError(
        `${docId}: two files claim version ${versions[0].version} (${versions[0].path}, ${versions[1].path})`,
      );
    }
    const top = versions[0];
    const teams = [...new Set(versions.map((v) => v.team))].sort();
    if (teams.length > 1) plan.warnings.push(`${docId}: team changed across versions [${teams}]; latest uses '${top.team}'`);
    if (isSuperseded(top)) {
      // The highest version says it is superseded: something is missing. Fail closed.
      plan.warnings.push(`${docId}: latest version ${top.version} is marked superseded; document excluded`);
      continue;
    }
    for (const older of versions.slice(1)) {
      if (!isSuperseded(older)) plan.warnings.push(`${docId}: version ${older.version} not marked superseded; using ${top.version}`);
    }
    plan.latest.set(docId, top);
  }
  for (const w of plan.warnings) console.warn(`[ingest] ${w}`);
  return plan;
}
