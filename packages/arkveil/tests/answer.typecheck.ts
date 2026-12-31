import type {
  PermissionCheckResponse,
  ReadConditionResponse,
  TouchConditionResponse,
  WriteChecksResponse,
} from "../index";

// Compile-time only: `pnpm --filter arkveil run check-types` compiles this file.

type Answer =
  | PermissionCheckResponse
  | ReadConditionResponse
  | TouchConditionResponse
  | WriteChecksResponse;

export function namedBy(answer: Answer) {
  const revision: number | undefined = answer.revision;
  const decisionId: string | undefined = answer.decisionId;
  return { revision, decisionId };
}

// An answer of an older server has neither.
export const older: PermissionCheckResponse = { granted: true, mode: "NORMAL" };
