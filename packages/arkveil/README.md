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
| `logger`               | `Logger`                                       | —       | Custom logger instance                                             |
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
`URLSearchParams` that would lose their contents in JSON. With a `logger`
configured, the SDK reports each of these failures with its own error line.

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
stale or empty runtime mirror can also cause a denial without a reason. With a
`logger` configured, the SDK warns about degraded server modes. It logs a
failed check as an error.
`checkPermission` never calls `onDenied`: the Node middleware does, with the
reason as its third argument. A denial stays a denial either way.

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

Send every attribute the action's policies read. Read each attribute from the same place your handler does. Return a plain object with its own enumerable attributes. The SDK checks the result before sending it. JSON omits undefined properties and values available only through prototype getters. If the result cannot be sent as given, the SDK denies access. With a `logger` configured, it also logs an error.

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
| `RESULT` | the state a mutation may leave rows in   | after the mutation, same transaction  | `buildWriteChecks`                         |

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
  `SELECT * FROM payments p WHERE p.tenant_id = $1 AND (${readCondition})`,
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
PostgreSQL answers 40001:

```typescript
import type { Pool, PoolClient } from "pg";

export class WriteDenied extends Error {}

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
      const retry = (error as { code?: string }).code === "40001";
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

The checks assume that the statement does not change a primary key: the
RESULT check finds the rows again by the ids you pass.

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
  await tx.query("UPDATE payments SET amount = $1 WHERE id = ANY($2)", [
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
    "INSERT INTO payments (amount) VALUES ($1) RETURNING id",
    [amount],
  );
  const insertedIds = inserted.rows.map((row) => row.id);
  await check(tx, resolveCreateResultSql(checks, insertedIds));
});
```

`resolveCreateResultSql` returns `SELECT FALSE` whenever the SDK cannot
complete the response (no `resultSql`, or one without exactly one template),
so such a response never produces a check that passes. A response served in a
degraded mode can still carry a usable check. `substituteIds` is the
lower-level helper it uses; the `{{ids}}` template exists on this path only.

#### Upserts

An upsert (`INSERT … ON CONFLICT … DO UPDATE` or an ORM's `upsert`) can insert some rows and update others. The CREATE check covers only the inserted rows. Split the upsert into four steps in one transaction.

1. Insert the new rows with `INSERT … ON CONFLICT (<target>) DO NOTHING RETURNING <pk>`. Use the same conflict target as the original upsert.
2. Run the CREATE check on the primary keys the insert returned. If it returned no rows, skip this check.
3. Select the primary keys of the rows that conflicted.

   ```sql
   SELECT <pk> FROM <table> WHERE <target> IN (<the keys you sent>) AND <pk> <> ALL(<the keys that came back>)
   ```

   For a conflict target of several columns, compare them as a row: `WHERE (<a>, <b>) IN ((…), (…))`.

4. If the selection returned no keys, skip the update. Otherwise, run the UPDATE TOUCH check on those keys. Update exactly those rows. Then run the UPDATE RESULT check on the same keys.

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
different. Two recipes, each inside the transaction wrapper above.

**DELETE** — complete as-is; a delete has no result phase:

```typescript
await inTransaction(pool, async (tx) => {
  const { touchCondition: deletable } = await arkveil.buildTouchCondition({
    datasetCode: "billing.public.payments",
    user,
    context: {},
    alias: "p",
    operation: "DELETE", // "UPDATE" | "DELETE" — CREATE has no WHERE clause
  });
  await tx.query(
    `DELETE FROM payments p WHERE p.status = 'draft' AND (${deletable})`,
  );
});
```

**UPDATE** — compose, return the ids you touched, then run **only** the
post-state check for them:

```typescript
await inTransaction(pool, async (tx) => {
  const { touchCondition: updatable } = await arkveil.buildTouchCondition({
    datasetCode: "billing.public.payments",
    user,
    context: {},
    alias: "p",
    operation: "UPDATE",
  });
  const updated = await tx.query(
    `UPDATE payments p SET amount = $1
       WHERE p.status = 'draft' AND (${updatable})
       RETURNING p.id`,
    [amount],
  );
  if (updated.rows.length === 0) return;
  const { resultSql } = await arkveil.buildWriteChecks({
    datasetCode: "billing.public.payments",
    user,
    context: {},
    operation: "UPDATE",
    ids: updated.rows.map((row) => row.id),
  });
  await check(tx, resultSql);
});
```

Never run `touchSql` post-hoc here: the pre-state it judges no longer exists,
so it would deny legitimate updates. Rows outside the subject's touch union
are simply not touched — that narrowing is deliberate and visible in the
query, the same trust tier as read filtration. An empty touch union renders
`FALSE`, so the statement affects zero rows; that is the intended fail-closed
composition, not an error. When the ids are known upfront, prefer
`buildWriteChecks` — deny-whole over the enumerated rows is the stricter
promise.

### Fail-closed behavior

- `reason: "METADATA_MISSING"` comes back with `SELECT FALSE` in every field
  the operation has. The server could not find usable dataset metadata. Check
  the dataset registration and the runtime mirror. With a `logger` configured,
  the SDK logs it as an error; compare against the exported `METADATA_MISSING`
  constant to surface it.
- A response missing a field its operation requires (an `UPDATE` with no
  `touchSql`, say), carrying an `{{ids}}` template where the ids should
  have been inlined, or a `CREATE` `resultSql` with the template more than
  once, is a **contract violation**: the SDK denies rather than
  proceeding unchecked and reports `reason: "CONTRACT_VIOLATION"`. Absent
  fields mean "this operation has no such phase" only where the timing table
  above says so.
- Transport failures and non-OK responses never widen access. On a transport
  failure the SDK returns a response with mode `UNAVAILABLE` and denying SQL:
  `"FALSE"` for a read or a touch condition, `SELECT FALSE` in every field of
  the write checks. Retries follow the rules of `checkPermission`. The SDK
  returns the same without a call when the attributes, `serviceUrl` or `apiKey`
  would make `checkPermission` refuse to send.
- An empty `UPDATE` or `DELETE` target list returns `NO_OP`.
- The SDK rejects invalid dataset codes, operations and ID lists before
  sending a request. A malformed `datasetCode`, an unknown `operation`, or
  `ids` that contradict the operation (sent with `CREATE`, missing for
  `UPDATE`/`DELETE`) **throw**. So does an id that is not a string, a bigint
  or a safe integer (`null`, `undefined`, a row object instead of its key), in
  `buildWriteChecks`, `resolveCreateResultSql` and `substituteIds`. An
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
