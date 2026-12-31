# arkveil

Runtime-agnostic core SDK for [Arkveil](https://www.arkveil.com/) — a
lightweight, comprehensive ABAC platform that brings fine-grained access
control to your applications through simple, structured permission formulas.

This is the framework-agnostic core. For framework integrations see
[`@arkveil/node`](https://www.npmjs.com/package/@arkveil/node) (Express
middleware) and [`@arkveil/nest`](https://www.npmjs.com/package/@arkveil/nest)
(NestJS decorators and guards).

## Installation

```bash
npm install arkveil
# or
yarn add arkveil
# or
bun add arkveil
```

## Usage

```typescript
import { Arkveil } from "arkveil";

const arkveil = new Arkveil({
  serviceUrl: "https://api.arkveil.com",
  apiKey: "your-api-key",
});

const result = await arkveil.checkPermission({
  actionCode: "content-service:article-delete",
  user: { id: "user-123", role: "admin" },
  context: { region: "EU" },
});

if (result.granted) {
  // Allow access
} else {
  // Deny access
}
```

## Typed Codes & Attributes

The Arkveil CLI generates one TypeScript file that types the SDK against your
project — permission codes **and** `user`/`context` attributes — so every place
that takes a `code` and the attribute objects get autocomplete and reject
unknown or mistyped values at compile time.

```bash
arkveil generate typescript -o src/arkveil.generated.ts
```

```typescript
// arkveil.generated.ts (auto-generated — do not edit by hand)
export type ArkveilCodes =
  | "content-service:article-edit"
  | "content-service:article-delete"
  | "user-service:user-create";

export interface ArkveilUserAttributes {
  id?: string;
  role: "admin" | "editor" | "viewer";
}

export interface ArkveilContextAttributes {
  ipAddress?: string;
  region?: "EU" | "US";
}

declare module "arkveil" {
  interface ArkveilCodeRegistry {
    codes: ArkveilCodes;
  }
  interface ArkveilUserRegistry {
    attributes: ArkveilUserAttributes;
  }
  interface ArkveilContextRegistry {
    attributes: ArkveilContextAttributes;
  }
}
```

Import the generated file once for its side effect and the default generics pick
everything up:

```typescript
import { Arkveil } from "arkveil";
import "./arkveil.generated.js";

const arkveil = new Arkveil({
  serviceUrl: "https://api.arkveil.com",
  apiKey: "your-api-key",
});

await arkveil.checkPermission({
  actionCode: "content-service:article-delete", // ✅ autocompletes
  user: { role: "admin" }, // ✅ rejects unknown keys
  context: { region: "EU" },
});
```

Prefer explicit generics? Pass the generated types instead of importing the
file:

```typescript
import type {
  ArkveilCodes,
  ArkveilUserAttributes,
  ArkveilContextAttributes,
} from "./arkveil.generated.js";

const arkveil = new Arkveil<
  ArkveilCodes,
  ArkveilUserAttributes,
  ArkveilContextAttributes
>({ serviceUrl, apiKey });
```

Until the registry is augmented, codes stay `string` and `user` / `context`
stay `Record<string, any>`, so untyped usage keeps working.

## API

### `new Arkveil(options)`

| Option                 | Type                                           | Default | Description                                                        |
| ---------------------- | ---------------------------------------------- | ------- | ------------------------------------------------------------------ |
| `serviceUrl`           | `string` (required)                            | —       | Arkveil API service URL                                            |
| `apiKey`               | `string` (required)                            | —       | Your API key                                                       |
| `version`              | `"v1"`                                         | `"v1"`  | API version                                                        |
| `timeout`              | `number`                                       | `5000`  | Timeout per attempt, including the response body. Default 5000 ms. |
| `retryAttempts`        | `number`                                       | `3`     | Maximum number of attempts, including the first. Default 3.        |
| `getUserAttributes`    | `(req) => user`                                | —       | Extract user attributes from a request                             |
| `getContextAttributes` | `(req) => context`                             | —       | Extract context attributes from a request                          |
| `logger`               | `Logger`                                       | —       | Gets every line of the SDK. See [Logging](#logging)                |
| `onDenied`             | `(req, res, reason?) => void \| Promise<void>` | —       | The Node middleware calls this handler on denial.                  |

### `checkPermission(request)`

Checks a permission and resolves to `{ granted, reason?, mode }`. Network
failures, timeouts before an answer, `5xx` and `429` responses, and a `200`
whose body cannot be read are retried with exponential backoff. Any other
status is final. If the check ultimately fails it resolves to
`{ granted: false, mode: "UNAVAILABLE" }` (fail-closed). So does an answer
that is no permission decision. It resolves the same way without a call when
the attributes would not reach the server as given, when `serviceUrl` is no
`http://` or `https://` URL, and when `apiKey` is missing or cannot be sent as
an HTTP header. The SDK rejects non-finite numbers, invalid dates, promises
and bigints. It also rejects containers such as `Map`, `Set` and
`URLSearchParams` that would lose their contents in JSON. The SDK logs
each of these failures with its own error line.

A denial can carry a `reason` that explains a problem during evaluation. The
values are exported as constants:

| `reason`                 | Meaning                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RUNTIME_REQUIRED`       | The rule reads a dataset, which only a connected `arkveil-runtime` sidecar can evaluate; Arkveil Cloud alone answers `false`.                                   |
| `DATASOURCE_UNRESOLVED`  | The sidecar has no connection for the referenced datasource, or the mirror has not replicated it yet.                                                           |
| `DATASOURCE_ERROR`       | The datasource query behind the rule failed.                                                                                                                    |
| `EVALUATION_ERROR`       | The engine failed to evaluate the rule.                                                                                                                         |
| `ATTRIBUTE_INCOMPATIBLE` | A `user`, `context` or `request` value does not match the type its attribute schema declares. A condition that reads it does not grant (fix payload or schema). |

A grant carries no `reason`. For a denial without a `reason`, check `mode`.
`NORMAL` indicates a policy denial. `UNAVAILABLE` indicates a failed check. A
stale or empty runtime mirror can also cause a denial without a reason.
`checkPermission` never calls `onDenied`: the Node middleware does, with the
reason as its third argument. A denial stays a denial either way.

### Logging

Without a `logger`, the SDK writes its errors to the console: a refused API
key, a server it cannot reach, a request it could not send, an answer it
cannot use. A denial by policy is no error and writes nothing. In NestJS the
same errors go to Nest's `Logger`. The NestJS guard also writes a warning
there for each denial.

Pass a `logger` to get every line. It adds warnings about degraded server
modes, and in the Node middleware a line for each denial. `logger: console`
works. To silence the SDK, pass a logger whose methods do nothing.

### Request attributes

A check carries the request attributes its policies read as `request.*`:

```typescript
const result = await arkveil.checkPermission({
  actionCode: "content-service:article-edit",
  user: { id: "user-123", role: "editor" },
  context: {},
  request: { articleId: "art-1" },
});
```

The Node middleware and the NestJS decorator build it from the permission
point's `request` option, through
`buildPermissionRequest(code, req, { request })`.

Use the `request` option to pass the request attributes a permission point needs. Set it to a function that takes the incoming request and returns a plain object of attributes.

Formulas treat a missing attribute as null. For example, `request.discount is null or user.role = "manager"` grants access when `request.discount` is missing.

Send every attribute the action's policies read. Read each attribute from the same place your handler does. Return a plain object with its own enumerable attributes. The SDK checks the result before sending it. JSON omits undefined properties and values available only through prototype getters. If the result cannot be sent as given, the SDK denies access and logs an error.

The SDK also checks the results of `getUserAttributes` and `getContextAttributes`. Return `{}` when there are no attributes and your attribute type allows it. At runtime, the SDK also treats `undefined` and `null` as empty results. A value with a `toJSON` method, such as a model of an ORM, is sent as its JSON form.

## Row-level data protection

Arkveil can also protect **data** (datasets = database tables). The SDK's job
is to obtain SQL enforcement artifacts from Arkveil and hand them to your
application, which applies them to its own queries — the SDK never receives
policies, only rendered SQL
(PostgreSQL-flavored today). All three endpoints share the base URL and
API-key auth with `checkPermission`, and are served identically by the Arkveil
kernel and a self-hosted `arkveil-runtime` sidecar — point `serviceUrl` at
either.

A **dataset code** is exactly three dot-separated lowercase segments:
`datasource.schema.table`. The SDK normalizes (trim + lowercase) before
sending and throws on any other shape — there is no 2-segment shorthand and no
4-segment form.

Data policies come in three types, and each produces a different artifact:

| Type     | Governs                                  | Judged                                | SDK method                                 |
| -------- | ---------------------------------------- | ------------------------------------- | ------------------------------------------ |
| `READ`   | which rows a user sees                   | at read time                          | `buildReadCondition`                       |
| `TOUCH`  | which existing rows a mutation may touch | before the mutation, on current state | `buildWriteChecks` / `buildTouchCondition` |
| `RESULT` | the state a mutation may leave rows in   | after the mutation, same transaction  | `buildWriteChecks` / `buildTouchCondition` |

`TOUCH` governs `UPDATE`/`DELETE`, `RESULT` governs `CREATE`/`UPDATE`. Each
operation has its own union of grants; a mutation whose union has no
applicable policy is denied whole.

### `buildReadCondition(request)` — filtering reads

```typescript
const { readCondition } = await arkveil.buildReadCondition({
  datasetCode: "billing.public.payments",
  user: { id: "user-123", role: "editor" },
  context: {},
  alias: "p", // pass whenever the protected table is aliased or joined
});

// AND it into your query's WHERE clause:
const rows = await db.query(
  `SELECT * FROM public.payments p WHERE p.tenant_id = $1 AND (${readCondition})`,
  [tenantId],
);
```

`readCondition` is one SQL boolean expression. With `alias` omitted, columns
are qualified `"schema"."table"."column"`. **`FALSE` is a normal response**
("no applicable policy ⇒ no rows") — apply it like any other condition; never
fall back to unfiltered access.

### `buildWriteChecks(request)` — mutations over named rows

When you know the primary keys the mutation targets, ask about those rows.
Each check is a single statement returning one boolean. Which check exists,
and when it runs, is the contract:

| Mutation | `touchSql` (pre-state)            | `resultSql` (post-state)                    |
| -------- | --------------------------------- | ------------------------------------------- |
| CREATE   | absent                            | **after** the insert, over the inserted ids |
| UPDATE   | **before** the update, over `ids` | **after** the update, over the same ids     |
| DELETE   | **before** the delete, over `ids` | absent                                      |

The SDK returns the checks as SQL. Run them in the same transaction as the mutation. Continue only when each check returns `true`. If a check returns `false` or an error occurs, roll back the entire transaction. No partial success, no silent narrowing on named rows.

#### The transaction

Run the checks and the mutation in one transaction on one connection. Set the isolation level to REPEATABLE READ before the first statement.

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ
```

At PostgreSQL's default isolation level, READ COMMITTED, each statement takes a new snapshot. Another transaction can change or insert a row between your TOUCH check and your UPDATE or DELETE. Your statement can then modify or delete a row in a state the check never saw.

At REPEATABLE READ, any statement in the transaction can fail with SQLSTATE 40001, including the INSERT in a split upsert. Roll back and retry the entire transaction. Repeat the row selection and all the checks.

Keep irreversible actions, such as sending an email, outside the code you retry.

The recipes below run inside this wrapper for node-postgres. It begins the
transaction at REPEATABLE READ, goes on only when a check returns `true`,
rolls back on a denial or an error, and runs the whole transaction again when
PostgreSQL returns SQLSTATE 40001. The wrapper also retries the entire
transaction if the two responses for an [upsert](#upserts) use different
model versions. It makes at most three attempts in total.

```typescript
import type { Pool, PoolClient } from "pg";

export class WriteDenied extends Error {
  constructor() {
    super(
      "A check of Arkveil did not return true. The transaction is rolled back.",
    );
  }
}

export class ModelChanged extends Error {
  constructor() {
    super(
      "The two checks of this upsert do not come from one version of the model. The model changed, " +
        "or the requests reach standalone runtimes with a database each, or the server is older than this SDK.",
    );
  }
}

export async function inTransaction<T>(
  pool: Pool,
  work: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const result = await work(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK");
      const retry =
        error instanceof ModelChanged ||
        (error as { code?: string }).code === "40001";
      if (!retry || attempt === 3) throw error;
    } finally {
      tx.release();
    }
  }
}

export async function check(tx: PoolClient, sql: string | undefined) {
  const result =
    sql === undefined ? undefined : await tx.query(`${sql} AS allowed`);
  if (result?.rows[0]?.allowed !== true) throw new WriteDenied();
}
```

Neither the statement nor a trigger may change a row's primary key.
The check uses the IDs to find the rows again. It does not cover changes
that triggers or cascades make elsewhere. Include the schema in the table
name because the check reads the table specified by the dataset.

#### UPDATE over named rows

```typescript
const ids = [42, 7];

await inTransaction(pool, async (tx) => {
  const { touchSql, resultSql } = await arkveil.buildWriteChecks({
    datasetCode: "billing.public.payments",
    user: { id: "user-123", role: "editor" },
    context: {},
    operation: "UPDATE", // "CREATE" | "UPDATE" | "DELETE"
    ids, // required non-empty for UPDATE/DELETE; absent for CREATE
  });
  await check(tx, touchSql);
  await tx.query("UPDATE public.payments SET amount = $1 WHERE id = ANY($2)", [
    10,
    ids,
  ]);
  await check(tx, resultSql);
});
```

`ids` are sent as strings and inlined server-side as typed literals — so
`UPDATE`/`DELETE` checks arrive ready to execute. An **empty** `ids` list
targets nothing: the SDK skips the request and returns `{ mode: "NO_OP" }` —
run no checks and no mutation.

A check ignores an id that matches no row. For CREATE, pass exactly the ids the insert returned. Keep large numeric ids as strings or bigints. A JavaScript number above 2^53 can refer to a different row.

#### The CREATE path

A `CREATE` sends no `ids` (they exist only after the insert), so its
`resultSql` comes back with an `{{ids}}` template. Insert first, then fill the
template with the ids the insert produced:

```typescript
import { resolveCreateResultSql } from "arkveil";

await inTransaction(pool, async (tx) => {
  const checks = await arkveil.buildWriteChecks({
    datasetCode: "billing.public.payments",
    user,
    context: {},
    operation: "CREATE",
  });
  const inserted = await tx.query(
    "INSERT INTO public.payments (amount) VALUES ($1) RETURNING id",
    [amount],
  );
  const insertedIds = inserted.rows.map((row) => row.id);
  await check(tx, resolveCreateResultSql(checks, insertedIds));
});
```

`resolveCreateResultSql` returns `SELECT FALSE` whenever the SDK cannot
complete the response (no `resultSql`, or one without exactly one template),
so such a response never produces a check that passes. A response served in a
degraded mode can still carry a usable check.

`resolveCreateResultSql` uses the lower-level helper `substituteIds`.
The template appears in `resultSql` for CREATE and bulk UPDATE.
The helpers double each `'` and leave each `\` unchanged. This requires
`standard_conforming_strings = on`, the PostgreSQL default since 9.1.

#### Upserts

An upsert (`INSERT … ON CONFLICT … DO UPDATE` or an ORM's `upsert`) can insert some rows and update others. The CREATE check covers only the inserted rows. Split the upsert into four steps in one transaction.

1. Insert the new rows with `INSERT … ON CONFLICT (<target>) DO NOTHING RETURNING <pk>`. Use the same conflict target as the original upsert.
2. Compare the number of rows the INSERT affected with the number it returned.
   - If the counts differ, the INSERT added rows it did not return. Throw an error. To fix the INSERT, add `RETURNING` with the primary key.
   - If both counts are zero, skip the CREATE check.
   - Otherwise, run the CREATE check on the returned primary keys.
3. Select the primary keys of the rows that conflicted.

   ```sql
   SELECT <pk> FROM <table> WHERE <target> IN (<the keys you sent>) AND <pk> <> ALL(<the keys that came back>)
   ```

   For a conflict target of several columns, compare them as a row: `WHERE (<a>, <b>) IN ((…), (…))`.

4. If the selection returned no keys, skip the update. Otherwise, request the UPDATE checks for those keys. Run the TOUCH check. If you ran the CREATE check in step 2, compare the CREATE and UPDATE responses before you update the rows.

   ```typescript
   if (!sameModel(created, updated)) throw new ModelChanged();
   ```

   Update exactly those rows. Then run the UPDATE RESULT check on the same keys.

The CREATE check covers the inserted rows. The UPDATE checks cover the other rows. Both responses must use the same model version. If they don't, the wrapper retries the entire upsert. Send both requests to the same store. Standalone runtimes with separate databases always have different stores.

For `pages (id serial PRIMARY KEY, slug text UNIQUE, author text)`, upserted
by `slug`, step 3 is this statement, with the slugs you sent as `$1` and the
ids step 1 returned as `$2` (an empty array when it returned none):

```sql
SELECT id FROM pages WHERE slug = ANY($1::text[]) AND id <> ALL($2::integer[])
```

Use this split when the selection in step 3 matches the unique constraint's equality rules. The example uses a unique slug. Other conflict targets may require a different selection. The CREATE check knows only the ids you pass. Passing every id that an unsplit `ON CONFLICT … DO UPDATE` returned does not replace the TOUCH check of the updated rows.

### `buildTouchCondition(request)` — bulk mutations by predicate

When the rows are named by a predicate rather than by id, compose the touch
condition into the statement's `WHERE` clause instead. Ask for the condition
of the operation you run: the TOUCH policies of `DELETE` and of `UPDATE` are
different.

Use a table or a view that still shows the updated rows. The check cannot
see a row that disappears from the view after the update.

Both examples use the transaction wrapper above. If Arkveil returns no
decision, both stop before running the statement. Without this check,
"no rows" could look like a successful operation.

```typescript
import {
  DENY_CONDITION,
  DENY_SQL,
  MODE_UNAVAILABLE,
  type TouchConditionResponse,
} from "arkveil";

export function requireDecision(answer: TouchConditionResponse) {
  const { touchCondition, resultSql, mode, reason } = answer;
  if (
    mode === MODE_UNAVAILABLE ||
    resultSql === DENY_SQL ||
    (touchCondition === DENY_CONDITION && reason)
  ) {
    throw new Error(`Arkveil gave no decision: ${reason ?? mode}.`);
  }
}
```

If no policy grants the user access, Arkveil returns the condition `FALSE`
without a `reason`. In this case, both examples continue. The statement
runs and affects no rows.

**DELETE** — complete as-is; a delete has no result phase:

```typescript
await inTransaction(pool, async (tx) => {
  const touch = await arkveil.buildTouchCondition({
    datasetCode: "billing.public.payments",
    user,
    context: {},
    alias: "p",
    operation: "DELETE", // "UPDATE" | "DELETE" — CREATE has no WHERE clause
  });
  requireDecision(touch);
  await tx.query(
    `DELETE FROM public.payments p
       WHERE p.status = 'draft' AND (${touch.touchCondition})`,
  );
});
```

**UPDATE** — compose, return the ids of the changed rows, then run the check
that came with the condition:

```typescript
import { resolveUpdateResultSql } from "arkveil";

await inTransaction(pool, async (tx) => {
  const touch = await arkveil.buildTouchCondition({
    datasetCode: "billing.public.payments",
    user,
    context: {},
    alias: "p",
    operation: "UPDATE",
  });
  requireDecision(touch);
  const updated = await tx.query(
    `UPDATE public.payments p SET amount = $1
       WHERE p.status = 'draft' AND (${touch.touchCondition})
       RETURNING p.id`,
    [amount],
  );
  if (updated.rowCount !== updated.rows.length) {
    throw new Error(
      "The UPDATE changed rows that it did not return. Add RETURNING with the primary key.",
    );
  }
  if (updated.rows.length === 0) return;
  const updatedIds = updated.rows.map((row) => row.id);
  await check(tx, resolveUpdateResultSql(touch, updatedIds));
});
```

The touch condition and the result check come from the same response,
so they use the same model version. Do not request the result check from
`buildWriteChecks`. If the model changes between requests, the update
could affect rows that neither version allows.

Return the primary key that the model names for the dataset. With other values
the check looks at other rows or at none, and it can pass.

Without `RETURNING`, an UPDATE can change rows without returning any.
The node-postgres example compares `rowCount` with the number of entries
in `rows`. With another driver, compare the number of rows affected with
the number returned.

Never run `touchSql` from `buildWriteChecks` after the update. It needs
the original row values. Checking the updated values would reject valid
updates. Rows outside the subject's touch union
are simply not touched — that narrowing is deliberate and visible in the
query, the same trust tier as read filtration. An empty touch union renders
`FALSE`, so the statement affects zero rows; that is the intended fail-closed
composition, not an error. When the ids are known upfront, prefer
`buildWriteChecks` — deny-whole over the enumerated rows is the stricter
promise.

### Two answers, one model

`store` and `revision` identify the model version used for a response.
An operation may need both a permission check and a condition, or a
condition for each of two tables. Before you change or show a row, use
`sameModel` to compare the two responses. If it returns `false`, repeat
both requests. For a permission check, use the latest result
to decide whether to proceed on each attempt.

```typescript
import { sameModel } from "arkveil";

async function readablePayments() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const permission = await arkveil.checkPermission({
      actionCode: "billing:payment-list",
      user,
      context: {},
    });
    if (!permission.granted) throw new Error("The action is denied.");
    const condition = await arkveil.buildReadCondition({
      datasetCode: "billing.public.payments",
      user,
      context: {},
    });
    if (sameModel(permission, condition)) return condition.readCondition;
  }
  throw new Error("The two answers do not come from one version of the model.");
}
```

The middleware and the Nest guard do not save the permission response.
If you need the model version, call `checkPermission` in the handler.

Standalone runtimes with separate databases have different stores.
If you use these runtimes, send all Arkveil calls for a single
application request to the same runtime.

Responses from older servers and responses generated by the SDK itself
do not identify a model. `sameModel` returns `false` for either kind.

### Fail-closed behavior

- `reason: "METADATA_MISSING"` comes back with `SELECT FALSE` in every field
  the operation has. The server could not find usable dataset metadata. Check
  the dataset registration and the runtime mirror. The SDK logs it as an
  error; compare against the exported `METADATA_MISSING`
  constant to surface it.
- A response missing a field its operation requires (an `UPDATE` with no
  `touchSql`, say), carrying an `{{ids}}` template where the ids should
  have been inlined, or a `resultSql` of a CREATE or of a bulk UPDATE with the
  template more than once, is a **contract violation**: the SDK denies rather
  than proceeding unchecked and reports `reason: "CONTRACT_VIOLATION"`. Absent
  fields mean "this operation has no such phase" only where the timing table
  above says so.
- If an `UPDATE` response lacks `resultSql`, `buildTouchCondition` **throws**.
  The server is older than the SDK. The exception stops the UPDATE before
  it runs. A denial here would look like "nothing to do". Upgrade the
  server first, then the SDK.
- If Arkveil returns no decision, stop before running the bulk statement.
  Otherwise, an outage can look like "nothing to change". The examples
  above use `requireDecision` to stop the statement.
- Transport failures and non-OK responses never widen access. On a transport
  failure the SDK returns a response with mode `UNAVAILABLE` and denying SQL:
  `"FALSE"` for a read or a touch condition, `SELECT FALSE` in every field of
  the write checks and in the `resultSql` of a bulk `UPDATE`. Retries follow the rules of `checkPermission`. The SDK
  returns the same without a call when the attributes, `serviceUrl` or `apiKey`
  would make `checkPermission` refuse to send.
- An empty `UPDATE` or `DELETE` target list returns `NO_OP`.
- The SDK rejects invalid dataset codes, operations and ID lists before
  sending a request. A malformed `datasetCode`, an unknown `operation`, or
  `ids` that contradict the operation (sent with `CREATE`, missing for
  `UPDATE`/`DELETE`) **throw**. So does an id that is not a string, a bigint
  or a safe integer (`null`, `undefined`, a row object instead of its key), in
  `buildWriteChecks`, `resolveCreateResultSql`, `resolveUpdateResultSql` and
  `substituteIds`. An
  evaluating server rejects invalid requests with HTTP 400. A runtime under
  `FAIL_CLOSED` can deny before validating the IDs. No write proceeds either
  way: the caller never receives a check to pass.
- `mode` is `"NORMAL"` unless the serving side is degraded (e.g. a sidecar
  past its staleness bound). With a logger configured, the SDK reports
  degraded server modes — honor the SQL, watch the diagnostics.
- With a `logger` configured, the SDK warns when a read condition, touch
  condition or write check reports `DATASOURCE_ERROR`, `EVALUATION_ERROR` or
  another reason without a specific diagnostic. The warning names the reason
  and points to the server log.
- `reason: "ATTRIBUTE_INCOMPATIBLE"` means a value in `user` or `context` does
  not match the type its attribute schema declares (`"u-42"` for a `uuid`
  `user.id`, `"abc"` for an `integer`). A condition that depends on it cannot
  grant access. Other conditions can still grant access. Use the checks the
  SDK returns. With a `logger` configured, the SDK logs a warning that names
  the dataset. Compare the reason with the exported `ATTRIBUTE_INCOMPATIBLE`
  constant. Fix the attribute value or its schema. A missing key or a JSON
  `null` is an optional attribute and stays silent.

Field-level masking (PROJECTION policies) has no HTTP contract yet and is not
part of this SDK.

## Features

- 🌍 **Runtime agnostic** — works in any JavaScript environment with `fetch`
- 🔧 **Flexible** — build your own platform-specific implementations
- 📦 **Lightweight** — zero runtime dependencies
- 🔄 **Retry logic** — built-in retry with exponential backoff and jitter
- 🧬 **Typed codes & attributes** — typed from your project's schemas

## Requirements

Node.js >= 18 (uses the global `fetch` / `AbortController`).

## License

MIT
