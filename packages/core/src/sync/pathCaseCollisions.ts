/** Backend case sensitivity for native plaintext folder storage. */
export type CaseSensitivity = "sensitive" | "insensitive";

export interface CaseSensitivityReport {
  caseSensitivity: CaseSensitivity;
  /** True when the backend could not be probed and conservative behavior is used. */
  assumed: boolean;
}

/** Unknown capability is never silently treated as case-sensitive. */
export const conservativeCaseSensitivityReport: CaseSensitivityReport = {
  caseSensitivity: "insensitive",
  assumed: true,
};

export const caseSensitivityReportOf = (value: unknown): CaseSensitivityReport => {
  if (value === "sensitive" || value === "insensitive") {
    return { caseSensitivity: value, assumed: false };
  }
  if (value && typeof value === "object") {
    const report = value as { caseSensitivity?: unknown; assumed?: unknown };
    if (report.caseSensitivity === "sensitive" || report.caseSensitivity === "insensitive") {
      return { caseSensitivity: report.caseSensitivity, assumed: report.assumed === true };
    }
  }
  return { ...conservativeCaseSensitivityReport };
};

/** Every prefix of a replica path, outermost first, including the full path. */
export const pathPrefixes = (path: string): string[] => {
  const parts = path.split("/");
  return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
};

export interface CaseCollisionPair {
  left: string;
  right: string;
}

/** Case-only collisions within one path set, including ancestor components. */
export const caseCollisionPairs = (paths: Iterable<string>): CaseCollisionPair[] => {
  const folded = new Map<string, string>();
  const collisions: CaseCollisionPair[] = [];
  for (const path of paths) {
    for (const prefix of pathPrefixes(path)) {
      const key = prefix.toLowerCase();
      const previous = folded.get(key);
      if (previous && previous !== prefix) collisions.push({ left: previous, right: prefix });
      else if (!previous) folded.set(key, prefix);
    }
  }
  return collisions;
};

export const foldedPaths = (paths: Iterable<string>): Map<string, string> => {
  const folded = new Map<string, string>();
  for (const path of paths) {
    for (const prefix of pathPrefixes(path)) {
      const key = prefix.toLowerCase();
      if (!folded.has(key)) folded.set(key, prefix);
    }
  }
  return folded;
};

/** Case-only collisions between a path set and a pre-folded other set. */
export const crossCaseCollisionPairs = (paths: Iterable<string>,
  folded: Map<string, string>): CaseCollisionPair[] => {
  const collisions: CaseCollisionPair[] = [];
  for (const path of paths) {
    for (const prefix of pathPrefixes(path)) {
      const existing = folded.get(prefix.toLowerCase());
      if (existing && existing !== prefix) collisions.push({ left: prefix, right: existing });
    }
  }
  return collisions;
};

export const firstCaseCollision = (path: string, folded: Map<string, string>): string | null => {
  for (const prefix of pathPrefixes(path)) {
    const existing = folded.get(prefix.toLowerCase());
    if (existing && existing !== prefix) return existing;
  }
  return null;
};

export const caseCollisionRefusals = (paths: Iterable<string>, label: string): string[] =>
  caseCollisionPairs(paths).map(({ left, right }) =>
    `Paths collide on a case-insensitive folder in the ${label}: ${left} / ${right}`);

export const crossSideCaseRefusals = (leftPaths: Iterable<string>, leftLabel: string,
  rightFolded: Map<string, string>, rightLabel: string): string[] =>
  crossCaseCollisionPairs(leftPaths, rightFolded).map(({ left, right }) =>
    `Case-insensitive path collision between ${leftLabel} and ${rightLabel}: ${left} / ${right}`);

export const caseCollisionPairsBetween = (left: Iterable<string>, right: Iterable<string>): CaseCollisionPair[] => [
  ...crossCaseCollisionPairs(left, foldedPaths(right)),
  ...crossCaseCollisionPairs(right, foldedPaths(left)),
];

export const uniqueCaseCollisions = (collisions: readonly CaseCollisionPair[]): CaseCollisionPair[] => {
  const seen = new Set<string>();
  return collisions.filter(({ left, right }) => {
    const key = left < right ? `${left}\0${right}` : `${right}\0${left}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export class CaseCollisionError extends Error {
  readonly collisions: CaseCollisionPair[];

  constructor(context: string, collisions: readonly CaseCollisionPair[]) {
    const unique = uniqueCaseCollisions(collisions);
    super(`${context}. Rename one of the paths and retry.`);
    this.name = "CaseCollisionError";
    this.collisions = unique;
  }
}
