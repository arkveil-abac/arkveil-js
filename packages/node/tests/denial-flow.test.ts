import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { ArkveilNodeClient } from "../src/client";

// Express ships no types of its own: required, it is typed `any`.
const express = createRequire(import.meta.url)("express");

type Middleware = (req: any, res: any, next?: any) => Promise<unknown>;

type Outcome = {
  status: number;
  body: string;
  protectedRuns: number;
  errorHandlerRuns: number;
  returned?: unknown;
  rejected?: unknown;
  errorHandled?: unknown;
};

const NOT_AN_ERROR =
  "The onDenied handler threw a value that is not an Error. Throw an Error instead.";

// Nobody answered: the runners end the response with this status, so that a
// test sees an unanswered denial instead of a hanging request.
const UNANSWERED = 504;

const granted = { granted: true, mode: "NORMAL" };
const deniedByPolicy = { granted: false, mode: "NORMAL" };

function stubCheck(
  answer: "grant" | "deny" | "unreachable" | { body: string },
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (answer === "unreachable") throw new TypeError("fetch failed");
      const body =
        typeof answer === "object"
          ? answer.body
          : JSON.stringify(answer === "grant" ? granted : deniedByPolicy);
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

function client(
  onDenied?: (req: any, res: any, reason?: string) => unknown,
  logger?: ConstructorParameters<typeof ArkveilNodeClient>[0]["logger"],
) {
  return new ArkveilNodeClient({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
    onDenied: onDenied as any,
    logger,
  });
}

function linesLogger() {
  const lines: string[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      lines.push(`${level} ${args.map(String).join(" ")}`);
  return {
    lines,
    logger: {
      log: record("log"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
  };
}

async function call(
  server: http.Server,
): Promise<{ status: number; body: string }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/invoices/inv-1`, (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, body }));
        })
        .on("error", reject);
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function endUnanswered(res: http.ServerResponse) {
  if (!res.headersSent) {
    res.statusCode = UNANSWERED;
    res.end("unanswered");
  }
}

// The raw http pattern of the README: `if (!(await mw(req, res))) return; protected();`
async function runRaw(mw: Middleware): Promise<Outcome> {
  const outcome = { protectedRuns: 0, errorHandlerRuns: 0 } as Outcome;
  let settled!: Promise<void>;
  const server = http.createServer((req, res) => {
    settled = (async () => {
      try {
        const result = await mw(req, res);
        outcome.returned = result;
        if (!result) {
          endUnanswered(res);
          return;
        }
        outcome.protectedRuns++;
        res.end("protected");
      } catch (error) {
        outcome.rejected = error;
        outcome.errorHandlerRuns++;
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end("rejected");
        }
      }
    })();
  });
  Object.assign(outcome, await call(server));
  await settled;
  return outcome;
}

// Express: `app.get(path, mw, handler)`; the wrapper only watches the promise.
// A later route on the same path counts as protected code too: `next("route")`
// would reach it.
async function runExpress(mw: Middleware): Promise<Outcome> {
  const outcome = { protectedRuns: 0, errorHandlerRuns: 0 } as Outcome;
  let settled!: Promise<void>;
  const app = express();
  app.get(
    "/invoices/:id",
    (req: any, res: any, next: any) => {
      const promise = mw(req, res, next);
      settled = promise.then(
        (value) => {
          outcome.returned = value;
          if (value === false) endUnanswered(res);
        },
        (error) => {
          outcome.rejected = error;
        },
      );
      return promise;
    },
    (_req: any, res: any) => {
      outcome.protectedRuns++;
      res.send("protected");
    },
  );
  app.get("/invoices/:id", (_req: any, res: any) => {
    outcome.protectedRuns++;
    res.send("later route");
  });
  app.use((error: unknown, _req: any, res: any, _next: any) => {
    outcome.errorHandled = error;
    outcome.errorHandlerRuns++;
    if (!res.headersSent) res.status(500).send("error");
  });
  Object.assign(outcome, await call(http.createServer(app)));
  await settled;
  return outcome;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  ["raw http", runRaw],
  ["Express", runExpress],
] as const)("permissionPoint under %s", (framework, run) => {
  const raw = framework === "raw http";
  const answer403 = (res: any) =>
    raw ? res.writeHead(403).end("custom") : res.status(403).send("custom");

  it("grant: resolves true, runs the protected code once", async () => {
    stubCheck("grant");

    const outcome = await run(client().permissionPoint("invoices:edit"));

    expect(outcome.returned).toBe(true);
    expect(outcome.protectedRuns).toBe(1);
    expect(outcome.status).toBe(200);
  });

  it.each([
    ["a policy denial", "deny"],
    ["a check that did not complete", "unreachable"],
  ] as const)(
    "%s: resolves false, the default 403, no protected code",
    async (_label, answer) => {
      stubCheck(answer);

      const outcome = await run(client().permissionPoint("invoices:edit"));

      expect(outcome.returned).toBe(false);
      expect(outcome.protectedRuns).toBe(0);
      expect(outcome.status).toBe(403);
    },
  );

  it.each([
    ["granted that is no boolean", '{"granted":"false","mode":"NORMAL"}'],
    ["an empty object", "{}"],
    ["an HTML page", "<html><body>Sign in to continue</body></html>"],
  ])(
    "a 200 with %s: resolves false, no protected code, E8 once",
    async (_label, body) => {
      stubCheck({ body });
      const { lines, logger } = linesLogger();

      const outcome = await run(
        client(undefined, logger).permissionPoint("invoices:edit"),
      );

      expect(outcome.returned).toBe(false);
      expect(outcome.protectedRuns).toBe(0);
      expect(outcome.status).toBe(403);
      expect(lines).toEqual([
        "error [Arkveil] Permission check for action invoices:edit failed. The server answered 200, but not with a permission decision. Check serviceUrl.",
        "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
      ]);
    },
  );

  it.each([
    [
      "throws",
      () => {
        throw new Error("no invoice id");
      },
    ],
    [
      "rejects",
      async () => {
        throw new Error("no invoice id");
      },
    ],
  ])(
    "an extractor that %s: resolves false, no call, no protected code",
    async (_label, extractor) => {
      stubCheck("grant");

      const outcome = await run(
        client().permissionPoint("invoices:edit", { request: extractor }),
      );

      expect(fetch).not.toHaveBeenCalled();
      expect(outcome.returned).toBe(false);
      expect(outcome.protectedRuns).toBe(0);
      expect(outcome.status).toBe(403);
    },
  );

  it.each([
    ["synchronous", false],
    ["returning a promise", true],
  ])(
    "a custom onDenied, %s: resolves false, no protected code",
    async (_label, async) => {
      stubCheck("deny");
      const onDenied = vi.fn(
        async
          ? async (_req: any, res: any) => {
              await new Promise((resolve) => setTimeout(resolve, 5));
              answer403(res);
            }
          : (_req: any, res: any) => answer403(res),
      );

      const outcome = await run(
        client(onDenied).permissionPoint("invoices:edit"),
      );

      expect(outcome.protectedRuns).toBe(0);
      expect(onDenied).toHaveBeenCalledOnce();
      expect(outcome.returned).toBe(false);
      expect(outcome.status).toBe(403);
      expect(outcome.body).toBe("custom");
    },
  );

  it("a custom onDenied that does not answer: the SDK sends nothing after it", async () => {
    stubCheck("deny");
    const onDenied = vi.fn();

    const outcome = await run(
      client(onDenied).permissionPoint("invoices:edit"),
    );

    expect(onDenied).toHaveBeenCalledOnce();
    expect(outcome.returned).toBe(false);
    expect(outcome.protectedRuns).toBe(0);
    expect(outcome.status).toBe(UNANSWERED);
    expect(outcome.body).toBe("unanswered");
  });

  it.each([
    ["Promise.reject()", undefined, () => Promise.reject()],
    [
      "throw null",
      null,
      () => {
        throw null;
      },
    ],
    [
      'throw "route"',
      "route",
      () => {
        throw "route";
      },
    ],
    [
      'throw "router"',
      "router",
      () => {
        throw "router";
      },
    ],
  ])(
    "an onDenied that does %s: wrapped in an Error, no protected code",
    async (_label, value, handler) => {
      stubCheck("deny");
      const onDenied = vi.fn(handler);

      const outcome = await run(
        client(onDenied).permissionPoint("invoices:edit"),
      );

      expect(onDenied).toHaveBeenCalledOnce();
      expect(outcome.protectedRuns).toBe(0);
      expect(outcome.errorHandlerRuns).toBe(1);
      const error = raw ? outcome.rejected : outcome.errorHandled;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(NOT_AN_ERROR);
      expect((error as Error).cause).toBe(value);
      if (raw) {
        expect(outcome.returned).toBeUndefined();
      } else {
        expect(outcome.returned).toBe(false);
        expect(outcome.rejected).toBeUndefined();
      }
      expect(outcome.status).toBe(500);
    },
  );

  it("an onDenied that answers 403, then rejects with undefined: no protected code", async () => {
    stubCheck("deny");
    const onDenied = vi.fn(async (_req: any, res: any) => {
      answer403(res);
      throw undefined;
    });

    const outcome = await run(
      client(onDenied).permissionPoint("invoices:edit"),
    );

    expect(onDenied).toHaveBeenCalledOnce();
    expect(outcome.protectedRuns).toBe(0);
    expect(outcome.errorHandlerRuns).toBe(1);
    const error = raw ? outcome.rejected : outcome.errorHandled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(NOT_AN_ERROR);
    expect((error as Error).cause).toBeUndefined();
    if (!raw) expect(outcome.returned).toBe(false);
    expect(outcome.status).toBe(403);
    expect(outcome.body).toBe("custom");
  });

  it("an onDenied that throws: called once, the error goes on, no protected code", async () => {
    stubCheck("deny");
    const thrown = new Error("handler broke");
    const onDenied = vi.fn(() => {
      throw thrown;
    });

    const outcome = await run(
      client(onDenied).permissionPoint("invoices:edit"),
    );

    expect(onDenied).toHaveBeenCalledOnce();
    expect(outcome.protectedRuns).toBe(0);
    if (raw) {
      expect(outcome.rejected).toBe(thrown);
    } else {
      expect(outcome.returned).toBe(false);
      expect(outcome.rejected).toBeUndefined();
      expect(outcome.errorHandled).toBe(thrown);
    }
  });

  it("an onDenied that rejects: the error goes on, no protected code", async () => {
    stubCheck("deny");
    const thrown = new Error("handler broke");
    const onDenied = vi.fn(async () => {
      throw thrown;
    });

    const outcome = await run(
      client(onDenied).permissionPoint("invoices:edit"),
    );

    expect(onDenied).toHaveBeenCalledOnce();
    expect(outcome.protectedRuns).toBe(0);
    if (raw) {
      expect(outcome.rejected).toBe(thrown);
    } else {
      expect(outcome.returned).toBe(false);
      expect(outcome.rejected).toBeUndefined();
      expect(outcome.errorHandled).toBe(thrown);
    }
  });
});

describe("permissionPoint called directly", () => {
  it("calls next once on a grant", async () => {
    stubCheck("grant");
    const next = vi.fn();

    const result = await client().permissionPoint("invoices:edit")(
      {},
      { statusCode: 200, end: vi.fn() },
      next,
    );

    expect(result).toBe(true);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });

  it("passes the error of a throwing onDenied to next and resolves false", async () => {
    stubCheck("deny");
    const thrown = new Error("handler broke");
    const next = vi.fn();

    const result = await client(() => {
      throw thrown;
    }).permissionPoint("invoices:edit")({}, {}, next);

    expect(result).toBe(false);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith(thrown);
  });
});
