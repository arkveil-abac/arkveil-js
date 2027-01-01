import type {
  PermissionCheckResponse,
  ReadConditionResponse,
  TouchConditionResponse,
  WriteChecksResponse,
  WriteOperation,
  WriteTemplatesRequest,
  WriteTemplatesResponse,
} from "../index";
import { type Arkveil, substituteIds } from "../index";

// Compile-time only: `pnpm --filter arkveil run check-types` compiles this file.

type Answer =
  | PermissionCheckResponse
  | ReadConditionResponse
  | TouchConditionResponse
  | WriteChecksResponse
  | WriteTemplatesResponse;

export function namedBy(answer: Answer) {
  const revision: number | undefined = answer.revision;
  const store: string | undefined = answer.store;
  const decisionId: string | undefined = answer.decisionId;
  return { revision, store, decisionId };
}

const asked = { datasetCode: "shop.public.order_line", user: {}, context: {} };

export async function checkOfABulkUpdate(arkveil: Arkveil) {
  const touch = await arkveil.buildTouchCondition({
    ...asked,
    operation: "UPDATE",
  });
  const answer: TouchConditionResponse = touch;
  return [answer.mode, substituteIds(touch.resultSql, [1])];
}

export async function aBulkDeleteHasNoCheck(
  arkveil: Arkveil,
  operation: "UPDATE" | "DELETE",
) {
  const removed = await arkveil.buildTouchCondition({
    ...asked,
    operation: "DELETE",
  });
  // @ts-expect-error A DELETE has no check of the changed rows.
  substituteIds(removed.resultSql, [1]);
  const either = await arkveil.buildTouchCondition({ ...asked, operation });
  // @ts-expect-error It can be a DELETE.
  substituteIds(either.resultSql, [1]);
}

export async function aListWrittenInTheCall(arkveil: Arkveil) {
  const { create, update, ...more } = await arkveil.buildWriteTemplates({
    ...asked,
    operations: ["CREATE", "UPDATE"],
  });
  // @ts-expect-error DELETE was not asked for.
  more.delete;
  // @ts-expect-error A CREATE has no check before it.
  create.touchSql;

  const removed = await arkveil.buildWriteTemplates({
    ...asked,
    operations: ["DELETE"] as const,
  });
  // @ts-expect-error A DELETE has no check after it.
  removed.delete.resultSql;

  const checks: string[] = [
    create.resultSql,
    update.touchSql,
    update.resultSql,
    removed.delete.touchSql,
  ];
  return checks;
}

export async function aListMadeAtRunTime(
  arkveil: Arkveil,
  operations: WriteOperation[],
) {
  const checks = await arkveil.buildWriteTemplates({ ...asked, operations });
  // @ts-expect-error The list can be without a CREATE.
  checks.create.resultSql;
  // @ts-expect-error The list can be without an UPDATE.
  checks.update.touchSql;
  // @ts-expect-error The list can be without a DELETE.
  checks.delete.touchSql;

  const request: WriteTemplatesRequest = { ...asked, operations: ["UPDATE"] };
  const kept: WriteTemplatesResponse =
    await arkveil.buildWriteTemplates(request);
  // @ts-expect-error The type of the request does not say what it asks for.
  kept.update.touchSql;
  return [checks.create?.resultSql, kept.update?.touchSql];
}

export async function aListWithAChoice(arkveil: Arkveil, isNew: boolean) {
  const one = await arkveil.buildWriteTemplates({
    ...asked,
    operations: [isNew ? "CREATE" : "UPDATE", "DELETE"],
  });
  // @ts-expect-error It can be an UPDATE.
  one.create.resultSql;
  // @ts-expect-error It can be a CREATE.
  one.update.touchSql;

  const list = await arkveil.buildWriteTemplates({
    ...asked,
    operations: isNew ? ["CREATE"] : ["UPDATE", "DELETE"],
  });
  // @ts-expect-error It can be the other list.
  list.create.resultSql;
  // @ts-expect-error It can be the other list.
  list.delete.touchSql;

  const more = await arkveil.buildWriteTemplates({
    ...asked,
    operations: ["UPDATE", ...(isNew ? (["CREATE"] as const) : [])],
  });
  // @ts-expect-error It can be left out.
  more.create.resultSql;
  return [one.delete.touchSql, list.update?.touchSql, more.update.touchSql];
}

// An answer of an older server has none of them.
export const older: PermissionCheckResponse = { granted: true, mode: "NORMAL" };
