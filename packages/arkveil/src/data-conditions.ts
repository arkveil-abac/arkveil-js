/**
 * Types and helpers for the data-protection (row-level security) endpoints:
 * `POST /api/{version}/abac/conditions/read`, `/write`, `/write-templates`,
 * and `/touch`.
 *
 * The SDK's data-related job is to obtain SQL enforcement artifacts from
 * Arkveil and hand them to the application to apply to its own queries. The
 * SDK never receives policies — only rendered SQL (PostgreSQL-flavored today).
 * All endpoints share the base URL and `X-Api-Key` auth with
 * `checkPermission`, and are served identically by the Arkveil kernel and a
 * customer-run `arkveil-runtime` sidecar — the base URL is opaque config.
 *
 * The data-policy model behind them is READ / TOUCH / RESULT:
 *
 * | Type   | Governs                                    | Judged                                  |
 * | ------ | ------------------------------------------ | --------------------------------------- |
 * | READ   | which rows a user sees                     | at read time                            |
 * | TOUCH  | which existing rows a mutation may touch   | before the mutation, on current state   |
 * | RESULT | the state a mutation may leave rows in     | after the mutation, same transaction    |
 *
 * TOUCH governs `UPDATE`/`DELETE`, RESULT governs `CREATE`/`UPDATE`. Each
 * operation has its own union of grants; a mutation whose union has no
 * applicable policy is denied whole.
 */

/**
 * A dataset code is exactly three dot-separated identifier segments,
 * lowercase: `datasource.schema.table`. There is no 2-segment shorthand and
 * no 4-segment (database) form — the schema segment is always explicit. (A
 * bare-table-name shorthand exists in the policy-authoring DSL, but that is
 * session-authed management surface — the SDK never accepts or emits it.)
 */
const DATASET_CODE_SEGMENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Normalize a dataset code the way the server does before lookup — trim +
 * lowercase — so the SDK's own cache keys and logs agree with what the
 * server matches on, and validate its shape.
 *
 * @throws Error when the code is not three dot-separated identifier segments
 *   (mirrors the server's 400). This signals a programming/configuration
 *   error, unlike transport failures, which the request methods absorb
 *   fail-closed.
 */
export function normalizeDatasetCode(datasetCode: string): string {
  const normalized = datasetCode.trim().toLowerCase();
  const segments = normalized.split(".");
  if (
    segments.length !== 3 ||
    segments.some((segment) => !DATASET_CODE_SEGMENT.test(segment))
  ) {
    throw new Error(
      `datasetCode must have exactly 3 segments (datasource.schema.table): ${datasetCode}`,
    );
  }
  return normalized;
}

/**
 * Primary-key values identifying the rows a mutation touches. Sent to the
 * server as strings regardless of the input type — the server casts them
 * using the dataset's declared primary-key type.
 */
export type WriteCheckId = string | number | bigint;

/** The mutation a write check is asked about. `READ` is not one of them. */
export type WriteOperation = "CREATE" | "UPDATE" | "DELETE";

/**
 * The mutations that have a pre-state (TOUCH) phase, and therefore a touch
 * condition to compose into a bulk statement's WHERE clause. `CREATE` has no
 * WHERE clause and is rejected by the server (400).
 */
export type TouchOperation = Extract<WriteOperation, "UPDATE" | "DELETE">;

const WRITE_OPERATIONS: readonly WriteOperation[] = [
  "CREATE",
  "UPDATE",
  "DELETE",
];
const TOUCH_OPERATIONS: readonly TouchOperation[] = ["UPDATE", "DELETE"];

/**
 * The place for the ids in a check whose rows the server does not know: every
 * check of `buildWriteTemplates`, and the `resultSql` of a CREATE and of a
 * bulk UPDATE ({@link BulkUpdateResponse.resultSql}). Fill it with
 * {@link substituteIds} before executing. The `UPDATE`/`DELETE`
 * checks of `buildWriteChecks` are rendered over the ids sent in the request,
 * so a placeholder in one of those is a contract violation.
 */
export const IDS_PLACEHOLDER = "{{ids}}";

/**
 * The statement the SDK substitutes whenever it must deny: a single boolean
 * `false`, shaped like any other check so callers execute one code path.
 */
export const DENY_SQL = "SELECT FALSE";

/** The condition the SDK substitutes when a read/touch condition must deny. */
export const DENY_CONDITION = "FALSE";

/**
 * The `reason` value marking a fail-closed response: the server could not
 * find usable dataset metadata. Check the dataset registration and the
 * runtime mirror. Surface it distinctly from an ordinary policy deny.
 */
export const METADATA_MISSING = "METADATA_MISSING";

/**
 * The server-set `reason` marking an evaluation that read a payload value of
 * the wrong type for its attribute schema — `"u-42"` where `user.id` is a
 * `uuid`, `"abc"` where the schema says `integer`. A condition that depends on
 * it cannot grant access. Other conditions can still grant access. Use the
 * checks the SDK returns. Fix the attribute value or its schema. A missing key
 * or a JSON `null` is an optional attribute and carries no reason.
 */
export const ATTRIBUTE_INCOMPATIBLE = "ATTRIBUTE_INCOMPATIBLE";

/**
 * The client-synthesized `reason` marking a response that did not satisfy the
 * contract for the operation asked about — a required field is missing, or an
 * `{{ids}}` template turned up where the ids were supposed to be inlined.
 * The SDK denies rather than proceeding unchecked, and logs it distinctly:
 * like {@link METADATA_MISSING} it names a defect to fix, not a policy deny.
 */
export const CONTRACT_VIOLATION = "CONTRACT_VIOLATION";

/**
 * The client-synthesized `mode` returned when a conditions request could not
 * be completed (network failure, timeout, non-OK response) or was not sent,
 * and the SDK failed closed. Never sent by the server. Like any non-`"NORMAL"` mode it should be
 * treated as degraded: honor the SQL, flag the call in diagnostics.
 */
export const MODE_UNAVAILABLE = "UNAVAILABLE";

/**
 * The client-synthesized `mode` returned when a mutation targets no rows at
 * all (an empty `ids` list). There is nothing to authorize, so the SDK skips
 * the request entirely and returns no SQL — run no checks and no mutation.
 * Never sent by the server.
 */
export const MODE_NO_OP = "NO_OP";

export interface ReadConditionRequest<
  TUser extends Record<string, any> = Record<string, any>,
  TContext extends Record<string, any> = Record<string, any>,
> {
  /** `datasource.schema.table` — normalized (trim + lowercase) before sending. */
  datasetCode: string;
  user: TUser;
  context: TContext;
  /**
   * Table alias used in the protected query. Pass it whenever the protected
   * table is aliased or joined; columns in the condition are then qualified
   * `"alias"."column"` instead of `"schema"."table"."column"`.
   */
  alias?: string | null;
}

export interface ReadConditionResponse {
  /**
   * One SQL boolean expression to AND into the query's WHERE clause.
   * `FALSE` is a normal response meaning "no applicable policy ⇒ no rows" —
   * apply it like any other condition; never fall back to unfiltered access.
   */
  readCondition: string;
  /**
   * `"NORMAL"` unless the serving side is degraded. Treat unknown values as
   * degraded: honor the SQL, flag the call in diagnostics.
   */
  mode: string;
  /**
   * Why the answer is not an ordinary policy result. Set by the server —
   * {@link METADATA_MISSING} on a fail-closed response, {@link ATTRIBUTE_INCOMPATIBLE}
   * next to a condition that may well admit rows — or by the SDK
   * ({@link CONTRACT_VIOLATION}). Apply the condition as returned either way.
   */
  reason?: string;
  /**
   * The revision of the model that decided. Absent from an older server and
   * from a store without a model. Compare it only between answers with the
   * same `store`.
   */
  revision?: number;
  /**
   * The store of the model that decided. Treat it as text. `revision` counts
   * the changes of this store alone, so the two together name one model.
   * Absent from an older server, from a store without a model, and when the
   * SDK itself denied.
   */
  store?: string;
  /**
   * The number of this decision. The log of the server has it too. Write it
   * into your log beside what you then did. Absent from an older server and
   * when the SDK itself denied.
   */
  decisionId?: string;
}

export interface TouchConditionRequest<
  TUser extends Record<string, any> = Record<string, any>,
  TContext extends Record<string, any> = Record<string, any>,
> {
  /** `datasource.schema.table` — normalized (trim + lowercase) before sending. */
  datasetCode: string;
  user: TUser;
  context: TContext;
  /** See {@link ReadConditionRequest.alias}. */
  alias?: string | null;
  /**
   * The bulk mutation being composed. `CREATE` has no WHERE clause to compose
   * into and is rejected client-side (the server answers 400).
   */
  operation: TouchOperation;
}

export interface TouchConditionResponse {
  /**
   * A bare SQL boolean expression over the operation's TOUCH union, aliased
   * like a read condition — AND it into the bulk statement's WHERE clause.
   * Rows outside the subject's touch union are simply not touched; that
   * narrowing is deliberate and visible in the query. `FALSE` is a normal
   * response (empty union ⇒ zero rows affected), not an error. A `FALSE` with
   * a {@link reason} is no decision: stop before the statement.
   */
  touchCondition: string;
  /**
   * The check of the changed rows, present for `UPDATE` and absent for
   * `DELETE`. See {@link BulkUpdateResponse.resultSql}.
   */
  resultSql?: string;
  /** See {@link ReadConditionResponse.mode}. */
  mode: string;
  /** See {@link ReadConditionResponse.reason}. */
  reason?: string;
  /** See {@link ReadConditionResponse.revision}. */
  revision?: number;
  /** See {@link ReadConditionResponse.store}. */
  store?: string;
  /** See {@link ReadConditionResponse.decisionId}. */
  decisionId?: string;
}

/** The touch answer for an `UPDATE`, which always has its second part. */
export interface BulkUpdateResponse extends TouchConditionResponse {
  /**
   * The check of the changed rows. It comes from the same model as
   * {@link touchCondition} and carries the {@link IDS_PLACEHOLDER} template.
   * Fill it with {@link substituteIds}, run it after the UPDATE in the same
   * transaction, and roll back unless it returns `true`. {@link DENY_SQL}
   * here means that Arkveil gave no decision: stop before the UPDATE.
   */
  resultSql: string;
}

export interface WriteChecksRequest<
  TUser extends Record<string, any> = Record<string, any>,
  TContext extends Record<string, any> = Record<string, any>,
> {
  /** `datasource.schema.table` — normalized (trim + lowercase) before sending. */
  datasetCode: string;
  user: TUser;
  context: TContext;
  /** The mutation the checks are about. Required; `READ` is not valid. */
  operation: WriteOperation;
  /**
   * Primary-key values of the rows the mutation targets. **Required and
   * non-empty for `UPDATE` and `DELETE`** — the checks answer about named
   * rows, inlined server-side as typed literals — and **absent for `CREATE`**,
   * whose ids do not exist until after the insert. Values are sent as
   * strings; the server casts them using the dataset's declared primary-key
   * type and rejects values that don't fit it (400).
   *
   * An empty list is a no-op, not a request: nothing is targeted, so there is
   * nothing to authorize (see {@link MODE_NO_OP}).
   */
  ids?: readonly WriteCheckId[];
}

export interface WriteChecksResponse {
  /**
   * The **pre-state** check: a single statement returning one boolean —
   * `true` ⇒ every targeted row is inside the subject's TOUCH union. Present
   * for `UPDATE` and `DELETE`, absent for `CREATE`. Run it **before** the
   * mutation statement, inside its transaction, and roll back on `false`.
   *
   * Never run it after the fact: the pre-state it checks no longer exists, so
   * it would deny legitimate updates. A bulk update has its own check in
   * {@link TouchConditionResponse.resultSql}.
   */
  touchSql?: string;
  /**
   * The **post-state** check: a single statement returning one boolean —
   * `true` ⇒ the state the mutation left the rows in is inside the subject's
   * RESULT union. Present for `CREATE` and `UPDATE`, absent for `DELETE`. Run
   * it **after** the mutation statement, in the same transaction, and roll
   * back on `false`. On `CREATE` it carries the {@link IDS_PLACEHOLDER}
   * template — fill it with the inserted rows' ids via
   * {@link substituteIds}.
   */
  resultSql?: string;
  /** See {@link ReadConditionResponse.mode}. */
  mode: string;
  /** See {@link ReadConditionResponse.reason}. */
  reason?: string;
  /** See {@link ReadConditionResponse.revision}. */
  revision?: number;
  /** See {@link ReadConditionResponse.store}. */
  store?: string;
  /** See {@link ReadConditionResponse.decisionId}. */
  decisionId?: string;
}

/**
 * The checks of each operation. Each one carries the {@link IDS_PLACEHOLDER}
 * template or is {@link DENY_SQL}, and returns one boolean once
 * {@link substituteIds} filled it.
 */
export interface WriteTemplates {
  create: {
    /** Run it right **after** the INSERT, over the ids that it returned. */
    resultSql: string;
  };
  update: {
    /** Run it **before** the UPDATE, over the ids that the UPDATE names. */
    touchSql: string;
    /** Run it right **after** the UPDATE, over the same ids. */
    resultSql: string;
  };
  delete: {
    /** Run it **before** the DELETE, over the ids that the DELETE names. */
    touchSql: string;
  };
}

export interface WriteTemplatesRequest<
  TUser extends Record<string, any> = Record<string, any>,
  TContext extends Record<string, any> = Record<string, any>,
  TOperations extends readonly WriteOperation[] = readonly WriteOperation[],
> {
  /** `datasource.schema.table` — normalized (trim + lowercase) before sending. */
  datasetCode: string;
  user: TUser;
  context: TContext;
  /**
   * What the transaction does to this dataset, one to three operations. The
   * request takes no ids: they go into the checks in your application.
   */
  operations: TOperations;
}

/** `true` when the list has `TOperation` for certain, whatever it is at run time. */
type Names<
  TOperations extends readonly unknown[],
  TOperation extends WriteOperation,
> = TOperations extends readonly [infer First, ...infer Rest]
  ? [First] extends [TOperation]
    ? true
    : Names<Rest, TOperation>
  : false;

type NamedOperation<TOperations extends readonly WriteOperation[]> = {
  [TOperation in WriteOperation]: [Names<TOperations, TOperation>] extends [
    true,
  ]
    ? TOperation
    : never;
}[WriteOperation];

/**
 * The checks of the operations you asked for. The type follows `operations`:
 * a list written in the call gives a member for each of its operations and no
 * other. A member is optional when the type of the list does not say whether
 * its operation is there. An absent member means that you did not ask for this
 * operation, and never that it needs no check.
 */
export type WriteTemplatesResponse<
  TOperations extends readonly WriteOperation[] = readonly WriteOperation[],
> = Pick<WriteTemplates, Lowercase<NamedOperation<TOperations>>> &
  Partial<Pick<WriteTemplates, Lowercase<TOperations[number]>>> &
  WriteTemplatesDecision;

export interface WriteTemplatesDecision {
  /** See {@link ReadConditionResponse.mode}. */
  mode: string;
  /**
   * See {@link ReadConditionResponse.reason}. It can belong to one check of
   * several. A check that is {@link DENY_SQL} is no decision.
   */
  reason?: string;
  /** See {@link ReadConditionResponse.revision}. */
  revision?: number;
  /** See {@link ReadConditionResponse.store}. */
  store?: string;
  /** See {@link ReadConditionResponse.decisionId}. */
  decisionId?: string;
}

/**
 * Validate that the request the caller is about to make is well-formed, and
 * render `ids` for the wire.
 *
 * @throws Error on the shapes the server answers 400 to — an unknown or
 *   missing `operation`, `ids` sent with `CREATE`, `ids` missing for
 *   `UPDATE`/`DELETE` — and on an id that is not a string, a bigint or a
 *   safe integer. These are programming errors, not runtime
 *   conditions, so they surface loudly instead of being absorbed fail-closed.
 *   (No write proceeds either way: the caller never receives a check to pass.)
 */
export function prepareWriteChecksIds(
  operation: WriteOperation,
  ids: readonly WriteCheckId[] | undefined,
): string[] | undefined {
  if (!WRITE_OPERATIONS.includes(operation)) {
    throw new Error(
      `operation must be one of ${WRITE_OPERATIONS.join(", ")}: ${String(operation)}`,
    );
  }
  if (operation === "CREATE") {
    if (ids !== undefined) {
      throw new Error(
        "ids must not be sent with CREATE — the inserted rows' ids exist only after the insert; " +
          "substitute them into resultSql with substituteIds instead.",
      );
    }
    return undefined;
  }
  if (ids === undefined) {
    throw new Error(
      `ids are required for ${operation} — the checks are rendered over the named rows.`,
    );
  }
  assertIds(ids);
  return ids.map((id) => String(id));
}

/**
 * A check over an id that is `null` or `undefined` asks about no row and
 * passes; a number past `Number.MAX_SAFE_INTEGER` may name another row; a row
 * object or a boolean becomes a literal that names no row. An id is a string,
 * a bigint or a safe integer. One loop by index, so a hole of a sparse array
 * is an `undefined` too.
 *
 * @throws Error naming the first such id
 */
function assertIds(ids: readonly WriteCheckId[]): void {
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    if (id === null || id === undefined) {
      throw new Error(
        `ids[${index}] is ${id}. Pass the primary keys your statement targets. ` +
          "For CREATE, pass exactly the ids the insert returned.",
      );
    }
    if (typeof id === "number" && !Number.isSafeInteger(id)) {
      throw new Error(
        `ids[${index}] is ${id}. Numeric ids must be safe integers with an absolute value no greater than ` +
          "Number.MAX_SAFE_INTEGER. Keep large numeric keys as strings or bigints to avoid rounding.",
      );
    }
    if (
      typeof id !== "string" &&
      typeof id !== "bigint" &&
      typeof id !== "number"
    ) {
      throw new Error(
        `ids[${index}] is ${describeNonKey(id)}, not a key. Pass the primary key values your statement targets, ` +
          "for example rows.map((row) => row.id).",
      );
    }
  }
}

function describeNonKey(id: unknown): string {
  if (Array.isArray(id)) return "an array";
  if (typeof id === "object") return "an object";
  return `a ${typeof id}`;
}

/** How many times the `{{ids}}` template stands in the SQL. */
function countTemplates(sql: string): number {
  return sql.split(IDS_PLACEHOLDER).length - 1;
}

/** @throws Error when `operation` is not one a touch condition exists for. */
export function assertTouchOperation(
  operation: TouchOperation,
): TouchOperation {
  if (!TOUCH_OPERATIONS.includes(operation)) {
    throw new Error(
      `operation must be one of ${TOUCH_OPERATIONS.join(", ")}: ${String(operation)}`,
    );
  }
  return operation;
}

/** The deny-everything response for an operation, shaped with the fields that
 * operation has. */
export function denyWriteChecks(
  operation: WriteOperation,
  mode: string,
  reason?: string,
): WriteChecksResponse {
  return {
    ...(operation !== "CREATE" ? { touchSql: DENY_SQL } : {}),
    ...(operation !== "DELETE" ? { resultSql: DENY_SQL } : {}),
    mode,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Hold the response to the contract for the operation asked about. A field
 * the operation requires that is missing is a **contract violation — deny**,
 * never proceed unchecked; absent fields mean "this operation has no such
 * phase" only where the timing table says so. An `{{ids}}` template is
 * expected on `CREATE`'s `resultSql`, exactly once, and nowhere else. A
 * `CREATE` `resultSql` without one is the server's own deny when it carries a
 * `reason` (`METADATA_MISSING`, or `MIRROR_STALE` / `MIRROR_EMPTY` from a
 * runtime under `FAIL_CLOSED`): denied, with the server's `reason` and `mode`.
 *
 * @returns the response to hand back, and the violation to log (if any).
 */
export function applyWriteChecksContract(
  operation: WriteOperation,
  response: WriteChecksResponse,
): { response: WriteChecksResponse; violation?: string } {
  const expectsTouch = operation !== "CREATE";
  const expectsResult = operation !== "DELETE";
  const missing: string[] = [];
  if (expectsTouch && typeof response.touchSql !== "string") {
    missing.push("touchSql");
  }
  if (expectsResult && typeof response.resultSql !== "string") {
    missing.push("resultSql");
  }
  if (missing.length > 0) {
    return {
      response: denyWriteChecks(
        operation,
        response.mode ?? MODE_UNAVAILABLE,
        CONTRACT_VIOLATION,
      ),
      violation: `${operation} response is missing ${missing.join(" and ")}`,
    };
  }

  // A dataset that isn't registered denies with SELECT FALSE in every field
  // the operation has — a documented deny, not a malformed template.
  if (operation !== "CREATE" && response.reason !== METADATA_MISSING) {
    const templated: string[] = [];
    if (expectsTouch && response.touchSql!.includes(IDS_PLACEHOLDER)) {
      templated.push("touchSql");
    }
    if (expectsResult && response.resultSql!.includes(IDS_PLACEHOLDER)) {
      templated.push("resultSql");
    }
    if (templated.length > 0) {
      return {
        response: denyWriteChecks(
          operation,
          response.mode ?? MODE_UNAVAILABLE,
          CONTRACT_VIOLATION,
        ),
        violation:
          `${operation} response carries an ${IDS_PLACEHOLDER} template in ` +
          `${templated.join(" and ")}; ids are inlined server-side for this operation`,
      };
    }
  }

  if (operation === "CREATE") {
    const templates = countTemplates(response.resultSql!);
    if (templates > 1) {
      return {
        response: denyWriteChecks(
          operation,
          response.mode ?? MODE_UNAVAILABLE,
          CONTRACT_VIOLATION,
        ),
        violation: `CREATE resultSql contains ${templates} ${IDS_PLACEHOLDER} templates. It must contain exactly one`,
      };
    }
    if (templates === 0 && !response.reason) {
      return {
        response: denyWriteChecks(
          operation,
          response.mode ?? MODE_UNAVAILABLE,
          CONTRACT_VIOLATION,
        ),
        violation: `CREATE resultSql carries no ${IDS_PLACEHOLDER} template to fill with the inserted rows' ids`,
      };
    }
    if (templates === 0) {
      response = { ...response, resultSql: DENY_SQL };
    }
  }

  // Unexpected phases are dropped rather than handed to the caller: running a
  // check the operation has no phase for is exactly the v1 conflation this
  // contract removed. Everything else passes through (additive contract).
  const unexpected: string[] = [];
  if (!expectsTouch && response.touchSql !== undefined)
    unexpected.push("touchSql");
  if (!expectsResult && response.resultSql !== undefined) {
    unexpected.push("resultSql");
  }
  if (unexpected.length === 0) return { response };

  const trimmed = { ...response };
  if (!expectsTouch) delete trimmed.touchSql;
  if (!expectsResult) delete trimmed.resultSql;
  return {
    response: trimmed,
    violation: `${operation} returned an unexpected ${unexpected.join(" and ")}. The SDK ignored it`,
  };
}

/** The deny-everything touch response, shaped with the fields that the operation has. */
export function denyTouchCondition(
  operation: TouchOperation,
  mode: string,
  reason?: string,
): TouchConditionResponse {
  return {
    touchCondition: DENY_CONDITION,
    ...(operation === "UPDATE" ? { resultSql: DENY_SQL } : {}),
    mode,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Hold the touch response to the contract for the operation asked about. The
 * `resultSql` of an `UPDATE` carries the `{{ids}}` template exactly once.
 * Without a template and with a `reason` it is the server's own denial: both
 * parts deny, with the server's `reason` and `mode`. Any other count is a
 * violation, and both parts deny. A phase that `DELETE` does not have is
 * dropped.
 *
 * @returns the response to hand back, and the violation to log (if any).
 * @throws Error when an `UPDATE` answer has no `resultSql`. The server is
 *   older than this SDK, and a denial would read as "nothing to do".
 */
export function applyTouchConditionContract(
  operation: TouchOperation,
  datasetCode: string,
  response: TouchConditionResponse,
): { response: TouchConditionResponse; violation?: string } {
  const mode = response.mode ?? MODE_UNAVAILABLE;
  if (typeof response.touchCondition !== "string") {
    return {
      response: denyTouchCondition(operation, mode, CONTRACT_VIOLATION),
      violation: "the response is missing touchCondition",
    };
  }

  if (operation === "DELETE") {
    if (response.resultSql === undefined) return { response };
    const { resultSql: _, ...trimmed } = response;
    return {
      response: trimmed,
      violation: "DELETE returned an unexpected resultSql. The SDK ignored it",
    };
  }

  if (typeof response.resultSql !== "string") {
    throw new Error(
      `The answer for a bulk UPDATE of ${datasetCode} has no resultSql, the check of the changed rows. ` +
        "The server is older than this SDK. Upgrade it, or select the ids first and call buildWriteChecks.",
    );
  }
  const templates = countTemplates(response.resultSql);
  if (templates === 1) return { response };
  if (templates === 0 && response.reason) {
    return {
      response: {
        ...response,
        touchCondition: DENY_CONDITION,
        resultSql: DENY_SQL,
      },
    };
  }
  return {
    response: denyTouchCondition(
      operation,
      mode,
      response.reason || CONTRACT_VIOLATION,
    ),
    violation: `UPDATE resultSql contains ${templates} ${IDS_PLACEHOLDER} templates. It must contain exactly one`,
  };
}

/**
 * The operations of a write-templates request, each once.
 *
 * @throws Error when it is no list, an empty one, or has anything but an
 *   operation in it (the server answers 400).
 */
export function prepareOperations(
  operations: readonly WriteOperation[],
): WriteOperation[] {
  const named = new Set(operations);
  const known = WRITE_OPERATIONS.filter((operation) => named.has(operation));
  if (known.length === 0 || known.length !== named.size) {
    throw new Error(
      `operations must name one or more of ${WRITE_OPERATIONS.join(", ")} and nothing else: ${JSON.stringify(operations)}`,
    );
  }
  return known;
}

type RowChecks = { touchSql?: string; resultSql?: string };
type AnyWriteTemplates = Partial<Record<keyof WriteTemplates, RowChecks>> &
  WriteTemplatesDecision;

const CHECKS_OF: Record<WriteOperation, readonly (keyof RowChecks)[]> = {
  CREATE: ["resultSql"],
  UPDATE: ["touchSql", "resultSql"],
  DELETE: ["touchSql"],
};

function memberOf(operation: WriteOperation) {
  return operation.toLowerCase() as keyof WriteTemplates;
}

/** The deny-everything response, with each check that the operations have. */
export function denyWriteTemplates(
  operations: readonly WriteOperation[],
  mode: string,
  reason?: string,
): AnyWriteTemplates {
  const response: AnyWriteTemplates = {
    mode,
    ...(reason !== undefined ? { reason } : {}),
  };
  for (const operation of operations) {
    response[memberOf(operation)] = Object.fromEntries(
      CHECKS_OF[operation].map((check) => [check, DENY_SQL]),
    );
  }
  return response;
}

/**
 * Hold each check of the answer to the contract by itself: it carries the
 * `{{ids}}` template exactly once, or it is {@link DENY_SQL} in an answer with
 * a `reason`, which is the server's own denial. Anything else denies the whole
 * answer: a missing check, another text, a check that the operation should not
 * have, because the application would not run it. The `reason` can belong to
 * another check, so it excuses nothing more. An operation that was not asked
 * for is left out.
 *
 * @returns the response to hand back, and the violation to log (if any).
 */
export function applyWriteTemplatesContract(
  operations: readonly WriteOperation[],
  answer: AnyWriteTemplates,
): { response: AnyWriteTemplates; violation?: string } {
  const { create: _c, update: _u, delete: _d, ...decision } = answer;
  const response: AnyWriteTemplates = decision;
  for (const operation of operations) {
    const member = memberOf(operation);
    const checks: RowChecks = {};
    for (const check of ["touchSql", "resultSql"] as const) {
      const sql: unknown = answer[member]?.[check];
      const defect = CHECKS_OF[operation].includes(check)
        ? defectOf(sql, answer.reason)
        : typeof sql === "string"
          ? `is no check of ${operation}`
          : undefined;
      if (defect !== undefined) {
        return {
          response: denyWriteTemplates(
            operations,
            answer.mode ?? MODE_UNAVAILABLE,
            CONTRACT_VIOLATION,
          ),
          violation: `${member}.${check} ${defect}`,
        };
      }
      if (typeof sql === "string") checks[check] = sql;
    }
    response[member] = checks;
  }
  return { response };
}

/** What is wrong with a check that the operation has, or `undefined`. */
function defectOf(sql: unknown, reason: string | undefined) {
  if (typeof sql !== "string") return "is missing";
  if (sql === DENY_SQL && reason) return undefined;
  const templates = countTemplates(sql);
  if (templates === 1) return undefined;
  return `contains ${templates} ${IDS_PLACEHOLDER} templates. It must contain exactly one`;
}

/**
 * Put the ids of the rows in the place of `{{ids}}` in a check, as properly
 * escaped SQL string literals (PostgreSQL coerces them to the column's type).
 *
 * A check of `buildWriteTemplates` has this place or is {@link DENY_SQL}. The
 * same goes for the `resultSql` of a CREATE and of a bulk UPDATE. The checks of
 * `buildWriteChecks` for `UPDATE`/`DELETE` arrive with their ids inlined.
 *
 * Given {@link DENY_SQL} it returns {@link DENY_SQL}: Arkveil gave no
 * decision, and the check of your application then rolls back.
 *
 * @throws Error when `ids` is empty (an `IN ()` list is not valid SQL — with
 *   no rows touched there is nothing to check), when an id is not a
 *   string, a bigint or a safe integer, or when any other SQL contains
 *   the placeholder not exactly once.
 */
export function substituteIds(
  sql: string,
  ids: readonly WriteCheckId[],
): string {
  if (ids.length === 0) {
    throw new Error(
      "substituteIds requires at least one id. A statement that changes no row has nothing to check, so skip the check.",
    );
  }
  assertIds(ids);
  if (sql === DENY_SQL) return DENY_SQL;
  const templates = countTemplates(sql);
  if (templates === 0) {
    throw new Error(
      `sql contains no ${IDS_PLACEHOLDER} placeholder. The checks of buildWriteTemplates have one, and so does the resultSql of a CREATE and of a bulk UPDATE. ` +
        "The checks of buildWriteChecks for UPDATE and DELETE hold their ids already.",
    );
  }
  if (templates > 1) {
    throw new Error(
      `sql contains ${templates} ${IDS_PLACEHOLDER} templates. A check carries exactly one.`,
    );
  }
  const literals = ids
    .map((id) => `'${String(id).replaceAll("'", "''")}'`)
    .join(", ");
  // A replacer function: in a replacement string `$$`, `$&`, `` $` `` and `$'` are patterns.
  return sql.replaceAll(IDS_PLACEHOLDER, () => literals);
}

/**
 * Complete the CREATE path: take the ids of the rows the insert produced and
 * render the executable post-state check from the response's `resultSql`
 * template. Run the result in the insert's transaction and roll back on
 * `false`.
 *
 * Denies (returns {@link DENY_SQL}) whenever the response cannot be completed
 * — no `resultSql` at all, or one without exactly one template. A CREATE
 * denial can return `SELECT FALSE` without a template (missing dataset
 * metadata, a fail-closed response, a contract violation). With a logger
 * configured, `buildWriteChecks` reports each. Fail-closed: never return SQL
 * that would pass.
 *
 * @throws Error when `insertedIds` is empty — an insert that produced no rows
 *   has nothing to authorize; skip the check instead of calling this — and
 *   when an id is not a string, a bigint or a safe integer.
 */
export function resolveCreateResultSql(
  response: Pick<WriteChecksResponse, "resultSql">,
  insertedIds: readonly WriteCheckId[],
): string {
  if (insertedIds.length === 0) {
    throw new Error(
      "resolveCreateResultSql requires the ids of at least one inserted row — " +
        "an insert that produced no rows has nothing to authorize.",
    );
  }
  assertIds(insertedIds);
  const { resultSql } = response;
  if (typeof resultSql !== "string" || countTemplates(resultSql) !== 1) {
    return DENY_SQL;
  }
  return substituteIds(resultSql, insertedIds);
}
