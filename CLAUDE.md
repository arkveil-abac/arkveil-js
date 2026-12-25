# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Arkveil is an ABAC (attribute-based access control) platform. This repo is the **JavaScript/TypeScript SDK monorepo** — a thin client that calls the Arkveil service to (a) decide whether an action is allowed (`POST /api/{version}/abac/permissions/check`) and (b) fetch SQL enforcement artifacts for row-level data protection (`POST /api/{version}/abac/conditions/read`, `/write`, and `/touch` — see `packages/arkveil/src/data-conditions.ts`). The service URL may be the hosted kernel or a self-hosted `arkveil-runtime` sidecar (identical contract; the base URL is opaque config). It does **not** contain the permission engine itself — for data, the SDK receives rendered SQL, never policies.

pnpm + Turborepo monorepo (workspaces defined in `pnpm-workspace.yaml`). Three published packages under `packages/` plus runnable examples under `examples/`.

- **`arkveil`** (core, runtime-agnostic) — the `Arkveil` class, retry logic, and the typed-codes registry system.
- **`@arkveil/node`** — Express middleware. Depends on core via `workspace:*`.
- **`@arkveil/nest`** — NestJS module, guard, and decorator. Depends on core via `workspace:*`.

## Commands

```bash
pnpm install                             # install (packageManager pins pnpm@10.13.1)
pnpm run build                           # build all packages (turbo, respects dep order)
pnpm run check-types                     # tsc --noEmit across packages that define it
pnpm run format                          # prettier --write **/*.{ts,tsx,md}
pnpm --filter arkveil run build          # build a single package (or: turbo run build --filter=arkveil)
pnpm --filter express-example exec tsc --noEmit   # typecheck the example
```

**Testing:** vitest is wired up in `packages/arkveil` (`pnpm run test` at the root runs `turbo run test`; tests live in `packages/arkveil/tests/` and mostly mock global `fetch`; a few use the real `fetch` against a local `node:http` server or a port that was listened on and closed, never a remote host) and in `packages/nest` (`tests/guard-di.test.ts` runs against the **built** output, so `pnpm --filter @arkveil/nest run test` builds first). `node` has tests in `packages/node/tests/`; they import `arkveil` from its built output, so build the core first. `pnpm run lint` is a no-op (no package defines a `lint` script).

**CI:** `.github/workflows/ci.yml` builds, typechecks and tests on push/PR, then runs `scripts/nest-smoke.sh` on fresh `@nestjs/cli@11` (CommonJS) and `@nestjs/cli@12` (ESM) scaffolds: it installs the packed tarballs with no peer flags, drops in the getting-started walkthrough from `scripts/nest-smoke/` (relative imports carry the `.js` suffix — required on ESM scaffolds, valid on CommonJS ones) and checks a grant and a deny against the stub kernel in `scripts/nest-smoke/stub-kernel.mjs`, on the walkthrough's route and on a route that sends a request attribute. Run it locally the same way (`scripts/nest-smoke.sh "@nestjs/cli@12" <dir with the pnpm-packed tarballs>`; a fresh Nest 12 scaffold needs npm 11).

`pnpm run build` is wired so turbo's `build` `dependsOn` `^build` — **core builds before `node`/`nest`**. After changing core types, rebuild core (or run the top-level build) so the dependents typecheck against the new output.

pnpm uses an isolated (non-hoisted) `node_modules`, so every import must be a declared dependency — that's why the example declares `@arkveil/node` and `arkveil` as `workspace:*` deps. esbuild (via tsup) is whitelisted under `onlyBuiltDependencies` in `pnpm-workspace.yaml` so pnpm v10 runs its install script.

## Architecture

### Inheritance, not composition

`@arkveil/node`'s `ArkveilNodeClient` **extends** the core `Arkveil` class (and re-exports it as `Arkveil`). The core's `handleDenied()` throws by design; the Node subclass overrides it to send a 403. NestJS instead wraps the core class in a provider + guard rather than subclassing. So core logic (request building, `checkPermission`, retry) lives in one place and platform packages only add transport/denial behavior.

### Fail-closed

`checkPermission` does not throw to the caller for a runtime failure: network errors, timeouts, non-OK responses, an answer that is no permission decision, attributes that cannot be sent as given, a missing or invalid `serviceUrl` or `apiKey` are logged (with a configured `logger`) and return `{ granted: false, mode: "UNAVAILABLE" }`. A `then` getter on `request` that throws still rejects. The data methods follow the same contract: `buildReadCondition`/`buildTouchCondition` fall back to `"FALSE"` and `buildWriteChecks` to `SELECT FALSE` in every field the operation has, all with `mode: "UNAVAILABLE"`, and so they do without a call where `checkPermission` refuses to send — an unreachable Arkveil never widens access. The deliberate exceptions **throw**, because they are programming/configuration errors rather than runtime conditions. The data methods throw for an invalid dataset code, operation or ID list. Every ID must be a string, a bigint or a safe integer. `fetchWithRetry` (core) retries network failures, timeouts before a status, `429`/`5xx` and a `200` whose body cannot be read, with exponential backoff + jitter. Any other status is final, even when its body cannot be read. Preserve this fail-closed contract when touching the request path.

### Data conditions (row-level security)

`buildReadCondition`/`buildWriteChecks`/`buildTouchCondition` live on the core `Arkveil` class (inherited by `node`, provided by `nest`). Data policies are READ / TOUCH (pre-state, `UPDATE`+`DELETE`) / RESULT (post-state, `CREATE`+`UPDATE`); there is no `WRITE` type and no `invariantSql`. Wire-contract rules encoded there: dataset codes are normalized (trim + lowercase) client-side so cache keys/logs agree with server matching; `operation` is required on a write check and `ids` are required non-empty for `UPDATE`/`DELETE` and absent for `CREATE`; `ids` are always strings on the wire; an empty target set is a client-side no-op (no request, `mode: "NO_OP"`); response parsing ignores unknown fields (additive contract) but a field the operation requires that is **missing** — or an `{{ids}}` template where ids should have been inlined — denies with `reason: "CONTRACT_VIOLATION"` rather than proceeding unchecked; the SDK preserves usable SQL from a degraded server, and the response's `mode` and `reason` are for diagnostics (a runtime under `SERVE_STALE` serves real checks; under `FAIL_CLOSED` it denies with `reason` set to the mode); `reason: "METADATA_MISSING"` means the server could not find usable dataset metadata (check the dataset registration and the runtime mirror) and is logged distinctly from a policy deny; the `{{ids}}` placeholder appears on a `CREATE` `resultSql` only, exactly once (twice or more denies with `CONTRACT_VIOLATION`; none denies with the server's `reason` when it sent one), and is filled via `resolveCreateResultSql` (which wraps the exported `substituteIds`). Bulk mutations by predicate use `conditions/touch`: compose `touchCondition` into the WHERE clause; for a bulk `UPDATE`, add `RETURNING <pk>` and run **only** `resultSql` for the returned ids — never `touchSql` post-hoc. There is **no projection endpoint** — do not stub one against a guessed contract.

### Typed codes & attributes (the central design — read before editing types)

The core declares three **empty** registry interfaces — `ArkveilCodeRegistry`, `ArkveilUserRegistry`, `ArkveilContextRegistry` — and three conditional types (`ArkveilCode`, `ArkveilUser`, `ArkveilContext`) that resolve to the registered type **or fall back** to `string` / `Record<string, any>` when the registry is un-augmented. This fallback is what keeps untyped usage compiling; do not remove it.

Consumers run the external **`arkveil` CLI** (`arkveil generate typescript -o src/arkveil.generated.ts`) to emit a file that `declare module "arkveil"`-merges concrete codes/attributes into those registries. A side-effect import of that file then types `checkPermission`, the Node `permissionPoint(code)` middleware, and the NestJS `@PermissionPoint(code)` decorator everywhere. Generics (`Arkveil<TCode, TUser, TContext>`) thread the same types through for users who prefer passing them explicitly over global augmentation. See `examples/express-example/arkveil.generated.ts` for the generated shape. **The CLI is not part of this repo** — it ships separately, so the `arkveil generate` / `arkveil sdk info` commands referenced in the READMEs are not runnable from here.

### NestJS request extraction

`getRequestFromContext` handles HTTP, GraphQL, and WebSocket execution contexts. `@nestjs/graphql` is an **optional** peer dependency and is imported lazily only when a GraphQL context is seen, so the package stays importable in REST/WS-only apps.

### Build output

tsup emits dual ESM (`.js`) + CJS (`.cjs`) with matching `.d.ts`/`.d.cts`, mapped in each package's `exports`. tsup auto-externalizes anything in `dependencies`/`peerDependencies`, so core (`arkveil`) is **not** bundled into `node`/`nest` — they `require("arkveil")` at runtime, which is why the `workspace:*` dependency must resolve to a real published version (see below).

## Publishing (important)

One command from the repo root publishes all public packages:

```bash
pnpm run release    # = pnpm run build && pnpm -r publish
```

`pnpm -r publish` publishes in topological order (**`arkveil` first**, then `node`/`nest`), skips `private` packages (root + examples) and any version already on the registry, runs each package's `prepublishOnly`, and rewrites the `workspace:*` dep on `arkveil` to the concrete version (`0.3.0` today) in the published tarball. Do **not** use `npm publish` — it leaves the literal `workspace:*`, producing an uninstallable package.

Notes:

- `release` builds all packages first because only `arkveil` has a `prepublishOnly` (`check-types && test && build`); `node`/`nest` don't self-build or test on publish.
- pnpm runs git cleanliness/branch checks before publishing; commit first, or append `--no-git-checks` for a dry/uncommitted run. Dry run: `pnpm -r publish --dry-run --no-git-checks`.
- First publish of `@arkveil/node` / `@arkveil/nest` requires the `@arkveil` npm scope to exist and you to be authenticated (`npm whoami`).
- Requires Node >= 18 (core uses global `fetch` / `AbortController`).
