# @arkveil/node

## Installation

```bash
npm install @arkveil/node
# or
yarn add @arkveil/node
# or
bun add @arkveil/node
```

## Usage

### Basic Setup

```typescript
import { Arkveil } from "@arkveil/node";
import express from "express";

const app = express();

const arkveil = new Arkveil({
  serviceUrl: "https://api.arkveil.com",
  apiKey: "your-api-key",
  logger: console, // optional: without it the SDK logs errors only
  getUserAttributes: (req) => ({ id: req.user?.id }),
  onDenied: (req, res) => {
    res.status(403).json({
      error: "Forbidden",
      message: "You don't have permission to access this resource",
    });
  },
});
```

### Using `permissionPoint()`

The `permissionPoint()` method provides a clean middleware approach for permission checking:

```typescript
app.post(
  "/api/articles/delete",
  arkveil.permissionPoint("content-service:article-delete"),
  (req, res) => {
    res.json({
      success: true,
      message: "Article deleted successfully",
    });
  },
);
```

### Request attributes

```typescript
app.patch(
  "/api/articles/:id",
  arkveil.permissionPoint("content-service:article-edit", {
    request: (req) => ({ articleId: req.params.id }),
  }),
  (req, res) => {
    res.json({ id: req.params.id, status: "updated" });
  },
);
```

Use the `request` option to pass the request attributes a permission point needs. Set it to a function that takes the incoming request and returns a plain object of attributes.

Formulas treat a missing attribute as null. For example, `request.discount is null or user.role = "manager"` grants access when `request.discount` is missing.

Send every attribute the action's policies read. Read each attribute from the same place your handler does. Return a plain object with its own enumerable attributes. The SDK checks the result before sending it. JSON omits undefined properties and values available only through prototype getters. If the result cannot be sent as given, the SDK denies access and logs an error.

The SDK also checks the results of `getUserAttributes` and `getContextAttributes`. Return `{}` when there are no attributes and your attribute type allows it. At runtime, the SDK also treats `undefined` and `null` as empty results. A value with a `toJSON` method, such as a model of an ORM, is sent as its JSON form.

If your extractor reads JSON from `req.body`, run `express.json()` before the permission middleware.

### The result of the middleware

The middleware resolves to `true` when access is granted and `false` when access is denied. Without `next`, check the result before running the protected code.

```typescript
if (!(await guard(req, res))) return;
```

If your `onDenied` handler throws, the error goes to `next`. Without `next`, the promise rejects. A custom `onDenied` must send the response itself. The SDK sends nothing after it. If your handler answers and then throws, check `res.headersSent` in the Express error handler before sending another response.

With Node's `http` server, give the server a client of its own: the `onDenied`
above calls Express's `res.status`, which a raw response does not have. The
default denial answers `403` on a raw response too:

```typescript
import http from "node:http";
import { Arkveil } from "@arkveil/node";

const httpArkveil = new Arkveil({
  serviceUrl: "https://api.arkveil.com",
  apiKey: "your-api-key",
  getUserAttributes: (req) => ({ id: req.user?.id }),
});

const guard = httpArkveil.permissionPoint("content-service:article-delete");

http
  .createServer(async (req, res) => {
    try {
      // authenticate is yours: it reads the session or the token.
      Object.assign(req, { user: await authenticate(req) });
      if (!(await guard(req, res))) return;
      res.end("Article deleted");
    } catch {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    }
  })
  .listen(3000);
```

## Typed Codes & Attributes

Generate the typed file with the Arkveil CLI
(`arkveil generate typescript -o src/arkveil.generated.ts`) and pass the codes
union as a generic to get autocomplete and compile-time checking on
`permissionPoint`:

```typescript
import { Arkveil } from "@arkveil/node";
import type { ArkveilCodes } from "./arkveil.generated.js";

const arkveil = new Arkveil<ArkveilCodes>({ serviceUrl, apiKey });

arkveil.permissionPoint("content-service:article-delete"); // ✅ autocompletes
arkveil.permissionPoint("typo"); // ❌ compile error
```

Alternatively, import the generated file once (`import "./arkveil.generated.js"`) and
the default generics pick up codes **and** `user`/`context` attributes without
passing anything explicitly. See the generated file format in the root README.

## API

### `Arkveil`

Extends the base Arkveil class with Node.js-specific middleware functionality.

#### Constructor Options

- `serviceUrl` (string, required): Arkveil API service URL
- `apiKey` (string, required): Your API key
- `version` (string, optional): API version (default: `"v1"`)
- `timeout` (number, optional): Timeout per attempt, including the response body. Default 5000 ms.
- `retryAttempts` (number, optional): Maximum number of attempts, including the first. Default 3.
- `getUserAttributes` (function, optional): Extract user attributes from request
- `getContextAttributes` (function, optional): Extract context attributes from request
- `logger` (Logger, optional): Gets every line of the SDK. Without it the SDK writes its errors to the console, and nothing about a denial by policy.
- `onDenied` (function, optional): Custom handler for denied access — `(req, res, reason?) => void | Promise<void>`. A custom `onDenied` must finish the response. Its third argument is the server's reason, when available.

#### Methods

##### `permissionPoint(code: string, options?: PermissionPointOptions)`

Creates a middleware that checks permissions before allowing access to the route handler.

**Parameters:**

- `code`: The permission code to check (e.g., "content-service:article-delete")
- `options.request` (function, optional): Extract the request attributes the action's policies read (see [Request attributes](#request-attributes))

**Returns:** Middleware function `(req, res, next?) => Promise<boolean>`: `true` when access is granted, `false` when it is denied (see [The result of the middleware](#the-result-of-the-middleware))

**Features:**

- Resolves user and context attributes from the configured `getUserAttributes` / `getContextAttributes`
- Checks permission before allowing access to the route handler
- Calls `onDenied` if permission is denied. Its third argument is the server's reason, when available. Without a handler it answers `403` with a fixed body that never carries the reason
- With a `logger` configured, logs every denial, and one with a reason distinctly from a plain policy deny
- Works with Express and Node's `http` server

## Row-level data protection

The client inherits the core SDK's data-protection methods —
`buildReadCondition` (a SQL condition to AND into your SELECTs),
`buildWriteChecks` (the pre-state `touchSql` / post-state `resultSql` checks
to run inside a mutation's transaction, over the ids it targets),
`buildWriteTemplates` (the checks of an INSERT, an upsert or several operations
in one transaction, asked for before it), and
`buildTouchCondition` (a condition to compose into a bulk `UPDATE`/`DELETE`'s
WHERE clause, for an `UPDATE` together with the check of the changed rows) —
plus `substituteIds`, which puts the ids of the rows into a check.
See the [`arkveil` core README](https://www.npmjs.com/package/arkveil) for the
full contract: which check exists for CREATE/UPDATE/DELETE and when it runs,
the recipes for an upsert, an order with its lines and a bulk change, and the
fail-closed semantics.

## License

MIT
