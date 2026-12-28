import { normalizePath, relevanceOf } from "../contracts.ts";
import type { Expected, Grade, Grader } from "../contracts.ts";

export type RetrievalGrader = Extract<Grader, { type: "recall" | "precision" | "hit" | "ndcg" | "mrr" }>;

/** The files of an answer in their order, normalized, each at its first place only. With `k`, the first `k` of them. */
export function distinctFiles(files: string[], k = Infinity): string[] {
  return [...new Set(files.map(normalizePath))].slice(0, k);
}

/** The formulas are in docs/METHODOLOGY.md. The loader refuses a case without relevant files, so nothing divides by zero. */
export function gradeRetrieval(grader: RetrievalGrader, files: string[], expected: Expected): Grade {
  const relevance = relevanceOf(expected);
  const ranked = distinctFiles(files, grader.type === "mrr" ? undefined : grader.k);
  const grades = ranked.map((file) => relevance.get(file) ?? 0);
  const score = scoreOf(grader, grades, [...relevance.values()]);
  return {
    type: grader.type,
    passed: grader.min === undefined ? null : score >= grader.min,
    score,
    details: { found: ranked.filter((file) => relevance.has(file)), relevant: relevance.size },
  };
}

/** `grades` are those of the ranked files up to `k`, `relevant` those of all relevant files. */
function scoreOf(grader: RetrievalGrader, grades: number[], relevant: number[]): number {
  const found = grades.filter((grade) => grade > 0).length;
  switch (grader.type) {
    case "recall":
      return found / relevant.length;
    case "precision":
      // By `k` and not by the number of files: an answer with one right file and nothing else is not perfect.
      return found / grader.k;
    case "hit":
      return found > 0 ? 1 : 0;
    case "mrr":
      return found > 0 ? 1 / (grades.findIndex((grade) => grade > 0) + 1) : 0;
    case "ndcg":
      return dcg(grades) / dcg(relevant.toSorted((a, b) => b - a).slice(0, grader.k));
  }
}

function dcg(grades: number[]): number {
  return grades.reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
}
