# @arkveil/nest

## Installation

```bash
npm install @arkveil/nest
# or
yarn add @arkveil/nest
# or
pnpm add @arkveil/nest
```

Supports NestJS 8 through 12, including the ESM applications `@nestjs/cli@12`
scaffolds (`"type": "module"` with `nodenext` resolution). The package ships
both ESM and CommonJS builds.

## Features

- 🔒 **Declarative Permission Checks** - Use decorators to protect your endpoints
- 🌐 **Global Module** - Configure once, use everywhere
- 🔄 **Async Configuration** - Support for async configuration with dependency injection
- 📡 **Multi-Protocol Support** - Works with HTTP, GraphQL, and WebSocket contexts
- 🎯 **Type-Safe** - Full TypeScript support with type definitions

## Quick Start

### 1. Configure the Module

#### Option A: Synchronous Configuration

```typescript
import { Module } from "@nestjs/common";
import { ArkveilModule } from "@arkveil/nest";

@Module({
  imports: [
    ArkveilModule.forRoot({
      serviceUrl: "https://api.arkveil.com",
      apiKey: "your-api-key",
      getUserAttributes: (req) => ({
        id: req.user?.id,
        email: req.user?.email,
        role: req.user?.role,
      }),
      getContextAttributes: (req) => ({
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      }),
    }),
  ],
})
export class AppModule {}
```

#### Option B: Async Configuration

```typescript
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { ArkveilModule } from "@arkveil/nest";

@Module({
  imports: [
    ConfigModule.forRoot(),
    ArkveilModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        serviceUrl: configService.getOrThrow<string>("ARKVEIL_SERVICE_URL"),
        apiKey: configService.getOrThrow<string>("ARKVEIL_API_KEY"),
        getUserAttributes: (req) => ({
          id: req.user?.id,
          email: req.user?.email,
          role: req.user?.role,
        }),
      }),
      inject: [ConfigService],
    }),
  ],
})
export class AppModule {}
```

### 2. Protect Your Endpoints

Use the `@PermissionPoint` decorator to protect your endpoints:

```typescript
import { Controller, Get, Post, Delete } from "@nestjs/common";
import { PermissionPoint } from "@arkveil/nest";

@Controller("articles")
export class ArticlesController {
  @Get()
  @PermissionPoint("content-service:article-read")
  getAllArticles() {
    return "List of articles";
  }

  @Post()
  @PermissionPoint("content-service:article-create")
  createArticle() {
    return "Article created";
  }

  @Delete(":id")
  @PermissionPoint("content-service:article-delete")
  deleteArticle() {
    return "Article deleted";
  }

  @Get("/admin")
  @PermissionPoint("content-service:admin-access")
  adminAction() {
    return "Admin content";
  }
}
```

### 3. Pass Request Attributes

```typescript
import { Controller, Param, Patch } from "@nestjs/common";
import { PermissionPoint } from "@arkveil/nest";

@Controller("articles")
export class ArticlesController {
  @Patch(":id")
  @PermissionPoint("content-service:article-edit", {
    request: (req) => ({ articleId: req.params.id }),
  })
  editArticle(@Param("id") id: string) {
    return { id, status: "updated" };
  }
}
```

Use the `request` option to pass the request attributes a permission point needs. Set it to a function that takes the incoming request and returns a plain object of attributes.

Formulas treat a missing attribute as null. For example, `request.discount is null or user.role = "manager"` grants access when `request.discount` is missing.

Send every attribute the action's policies read. Read each attribute from the same place your handler does. Return a plain object with its own enumerable attributes. The SDK checks the result before sending it. JSON omits undefined properties and values available only through prototype getters. If the result cannot be sent as given, the SDK denies access. The SDK also checks the results of `getUserAttributes` and `getContextAttributes`. Return `{}` when there are no attributes and your attribute type allows it. At runtime, the SDK also treats `undefined` and `null` as empty results. A value with a `toJSON` method, such as a model of an ORM, is sent as its JSON form. The guard logs errors thrown while building the check through Nest's `Logger`. Serialization and HTTP errors go there too, unless you configure a `logger`. An `UnauthorizedException` or a `ForbiddenException` thrown by the extractor is passed on unchanged and not logged.

Nest runs guards before pipes. The extractor reads the raw request before the pipes validate the DTO.

A method's `@PermissionPoint` replaces the entire class-level `@PermissionPoint`, including its `request` option.

If both the class and method have a permission point, Nest registers the guard
twice. Both use the method's point. A denial stops the remaining guards.

In a GraphQL resolver the extractor receives the HTTP request
(`context.req`), without the resolver's arguments.

## Typed Codes & Attributes

Get autocomplete and compile-time checking for the `code` passed to
`@PermissionPoint` (and for `user`/`context` attributes). Generate the file with
the Arkveil CLI (`arkveil generate typescript -o src/arkveil.generated.ts`) and
register it once via declaration merging:

```typescript
// arkveil.generated.ts — generated by `arkveil generate typescript`
export type ArkveilCodes =
  | "content-service:article-read"
  | "content-service:article-create"
  | "content-service:article-edit"
  | "content-service:article-delete"
  | "content-service:admin-access";

declare module "arkveil" {
  interface ArkveilCodeRegistry {
    codes: ArkveilCodes;
  }
  // ...also augments ArkveilUserRegistry / ArkveilContextRegistry
}
```

Import the file once from any module that is part of your application (a
side-effect import is enough). Spell relative imports with the `.js` suffix —
`import "./arkveil.generated.js"` — it is required in ESM projects and resolves
in CommonJS projects too. That's all — `@PermissionPoint` is now typed
everywhere:

```typescript
@PermissionPoint("content-service:article-delete") // ✅ autocompletes
@PermissionPoint("nope") // ❌ compile error
```

If you'd rather not augment globally, build a typed decorator from an explicit
union instead:

```typescript
import { createPermissionPoint } from "@arkveil/nest";
import type { ArkveilCodes } from "./arkveil.generated.js";

// Re-export this and use it in place of the built-in PermissionPoint.
export const PermissionPoint = createPermissionPoint<ArkveilCodes>();
```

## Configuration Options

### ArkveilModuleOptions

| Option                 | Type       | Required | Description                                                        |
| ---------------------- | ---------- | -------- | ------------------------------------------------------------------ |
| `serviceUrl`           | `string`   | Yes      | The URL of your Arkveil service                                    |
| `apiKey`               | `string`   | Yes      | Your Arkveil API key                                               |
| `version`              | `string`   | No       | API version (default: "v1")                                        |
| `timeout`              | `number`   | No       | Timeout per attempt, including the response body. Default 5000 ms. |
| `retryAttempts`        | `number`   | No       | Maximum number of attempts, including the first. Default 3.        |
| `logger`               | `Logger`   | No       | Gets every line of the SDK. Default: errors go to Nest's `Logger`. |
| `getUserAttributes`    | `Function` | No       | Extract user attributes from request                               |
| `getContextAttributes` | `Function` | No       | Extract context attributes from request                            |
| `onDenied`             | `Function` | No       | Not called by the guard (see below)                                |

## Advanced Usage

### Custom User Attribute Extraction

```typescript
ArkveilModule.forRoot({
  serviceUrl: "https://api.arkveil.com",
  apiKey: "your-api-key",
  getUserAttributes: (req) => ({
    // Take the identity from your authentication, never from a header that
    // the client can set.
    id: req.user?.id,
    role: req.user?.role ?? "guest",
  }),
});
```

### Adding Context Attributes

```typescript
ArkveilModule.forRoot({
  serviceUrl: "https://api.arkveil.com",
  apiKey: "your-api-key",
  getContextAttributes: (req) => ({
    ip: req.ip,
    userAgent: req.headers["user-agent"],
    timestamp: new Date().toISOString(),
    organizationId: req.user?.organizationId,
  }),
});
```

### Denial reasons

A denial can carry a `reason` that explains a problem during evaluation:
`RUNTIME_REQUIRED`, `DATASOURCE_UNRESOLVED`, `DATASOURCE_ERROR`,
`EVALUATION_ERROR`, `ATTRIBUTE_INCOMPATIBLE` (all exported as constants; see
the `arkveil` README). The guard logs such a denial distinctly from a plain
one and still answers `403` with the same message, so the reason reaches your
logs but not your API clients. Read it yourself through
`Arkveil.checkPermission(...)`, whose response carries `reason` and `mode`.

If there is no `reason`, check `mode`. `NORMAL` indicates a policy denial.
`UNAVAILABLE` indicates a failed check. A stale or empty runtime mirror can
also cause a denial without a reason.

### Custom denial response

The guard does not call `onDenied`. It throws `ForbiddenException` for a
denied check. It passes through `UnauthorizedException` and
`ForbiddenException` from an extractor. To shape the response, catch it in an
exception filter (see [Error Handling](#error-handling)).

### GraphQL Support

The `@PermissionPoint` decorator works seamlessly with GraphQL resolvers:

```typescript
import { Args, Mutation, Query, Resolver } from "@nestjs/graphql";
import { PermissionPoint } from "@arkveil/nest";
import { Article, CreateArticleInput } from "./article.model.js";
import { ArticleService } from "./article.service.js";

@Resolver(() => Article)
export class ArticleResolver {
  constructor(private readonly articleService: ArticleService) {}

  @Query(() => [Article])
  @PermissionPoint("content-service:article-read")
  articles() {
    return this.articleService.findAll();
  }

  @Mutation(() => Article)
  @PermissionPoint("content-service:article-create")
  createArticle(@Args("input") input: CreateArticleInput) {
    return this.articleService.create(input);
  }
}
```

The guard reads the HTTP request from the GraphQL context, so a request
extractor sees `context.req`, not the resolver's arguments.

### One point for a whole controller

`@PermissionPoint` applies `PermissionPointGuard` itself. On a class, it
guards every method that has no `@PermissionPoint` of its own:

```typescript
import { Controller, Get } from "@nestjs/common";
import { PermissionPoint } from "@arkveil/nest";

@Controller("articles")
@PermissionPoint("content-service:article-read")
export class ArticlesController {
  @Get()
  getAllArticles() {
    return "List of articles";
  }
}
```

The guard needs a point: a route under `@UseGuards(PermissionPointGuard)`
with no `@PermissionPoint` on the method or its class is always denied.

## Error Handling

The SDK throws standard NestJS exceptions:

- `ForbiddenException` - When the permission point is missing, the check is denied, or the check fails (fail-closed)
- `UnauthorizedException` and `ForbiddenException` thrown by an extractor pass through unchanged

You can handle these using NestJS exception filters:

```typescript
import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  ForbiddenException,
} from "@nestjs/common";

@Catch(ForbiddenException)
export class ForbiddenExceptionFilter implements ExceptionFilter {
  catch(exception: ForbiddenException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();

    response.status(403).json({
      statusCode: 403,
      message: "Access Denied",
      timestamp: new Date().toISOString(),
    });
  }
}
```

## How It Works

1. The `@PermissionPoint` decorator marks an endpoint with a permission action ID
2. When a request comes in, the `PermissionPointGuard` intercepts it
3. The guard extracts user information from the request
4. It sends a permission check request to the Arkveil service
5. If permission is granted, the request proceeds; otherwise, a `ForbiddenException` is thrown

## Request Flow

```
Request → @PermissionPoint Decorator → PermissionPointGuard → Arkveil Service → Permission Check → Endpoint Handler
```

## Row-level data protection

The module provides the core `Arkveil` client, so you can inject it and use
the data-protection methods — `buildReadCondition` (a SQL condition to AND
into your SELECTs), `buildWriteChecks` (the pre-state `touchSql` / post-state
`resultSql` checks to run inside a mutation's transaction, over the ids it
targets), `buildWriteTemplates` (the checks of an INSERT, an upsert or several
operations in one transaction, asked for before it), and
`buildTouchCondition` (a condition to compose into a bulk
`UPDATE`/`DELETE`'s WHERE clause, for an `UPDATE` together with the check of
the changed rows):

```typescript
import { Injectable } from "@nestjs/common";
import { Arkveil, type ArkveilUser } from "arkveil";
import { Database } from "./database.js"; // your own service around the pool

@Injectable()
export class PaymentsService {
  constructor(
    private readonly arkveil: Arkveil,
    private readonly db: Database,
  ) {}

  async listPayments(user: ArkveilUser) {
    const { readCondition } = await this.arkveil.buildReadCondition({
      datasetCode: "billing.public.payments",
      user,
      context: {},
      alias: "p",
    });
    return this.db.query(
      `SELECT * FROM public.payments p WHERE ${readCondition}`,
    );
  }
}
```

See the [`arkveil` core README](https://www.npmjs.com/package/arkveil) for the
full contract: which check exists for CREATE/UPDATE/DELETE and when it runs,
`substituteIds`, which puts the ids of the rows into a check, the recipes for an
upsert, an order with its lines and a bulk change, and the fail-closed
semantics.

## Best Practices

1. **Always configure `getUserAttributes`** - This is how user identity and attributes reach the permission check
2. **Use meaningful action codes** - Name each action `service:action`, such as `content-service:article-delete`: the server reads exactly one `:`
3. **Add context attributes** - Include relevant information like IP, organization, etc.
4. **Handle exceptions gracefully** - Use exception filters for better error handling
5. **Test permissions** - Write unit tests for your permission logic

## Troubleshooting

### User attributes are empty in the permission check

Make sure your authentication middleware/guard runs before the Arkveil guard so
that `req.user` is populated, and that `getUserAttributes` reads from it:

```typescript
ArkveilModule.forRoot({
  // ...
  getUserAttributes: (req) => ({ id: req.user?.id }),
});
```

### "Permission check failed"

The guard answers `Permission check failed. Access denied.` when it could not
build the check. A rejected extractor or an invalid extractor result can
prevent the SDK from building the check. Inspect the Nest log.

A check that was built but failed answers like a denial, with `You do not have
permission to perform this action`. The guard warns that the check did not
complete. The error line of `Arkveil` beside it names the cause. Check that:

- Your Arkveil service URL is correct
- Your API key is valid
- The action code exists in your Arkveil configuration

### GraphQL context issues

Make sure your GraphQL module is configured to pass the request. Keep your
GraphQL driver and schema settings. Add this `context` function to the options
you already pass to `GraphQLModule.forRoot`.

```typescript
import type { Request } from "express";

const context = ({ req }: { req: Request }) => ({ req });
```

Pass `context` alongside your existing `driver` option.

## License

MIT
