import type {
  PermissionCheckResponse,
  ReadConditionResponse,
  TouchConditionResponse,
  WriteChecksResponse,
} from "../index";
import { resolveUpdateResultSql, sameModel } from "../index";

// Compile-time only: `pnpm --filter arkveil run check-types` compiles this file.

type Answer =
  | PermissionCheckResponse
  | ReadConditionResponse
  | TouchConditionResponse
  | WriteChecksResponse;

export function namedBy(answer: Answer) {
  const revision: number | undefined = answer.revision;
  const store: string | undefined = answer.store;
  const decisionId: string | undefined = answer.decisionId;
  return { revision, store, decisionId };
}

export function ofOneModel(answer: Answer, other: Answer) {
  return sameModel(answer, other);
}

export function checkOfABulkUpdate(answer: TouchConditionResponse) {
  const resultSql: string | undefined = answer.resultSql;
  return resultSql === undefined
    ? undefined
    : resolveUpdateResultSql(answer, [1]);
}

// An answer of an older server has none of them.
export const older: PermissionCheckResponse = { granted: true, mode: "NORMAL" };
