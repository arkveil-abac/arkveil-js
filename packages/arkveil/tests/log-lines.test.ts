import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Arkveil } from "../src/arkveil";
import type { Logger } from "../src/types/logger";

const API_KEY = "test-key";
// Every argument given to a logger, checked after each test for the key and
// for the path of an endpoint, which only the whole URL holds.
const leaks: string[] = [];

// Every text an argument carries: itself, and the own properties of an
// object, the message, the stack and the cause of an Error among them.
function textsOf(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value !== "object" || value === null) return [String(value)];
  if (seen.has(value)) return [];
  seen.add(value);
  const texts = [String(value)];
  for (const key of Object.getOwnPropertyNames(value)) {
    texts.push(key, ...textsOf((value as any)[key], seen));
  }
  return texts;
}

function linesLogger(secret = API_KEY) {
  const lines: string[] = [];
  const calls: unknown[][] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) => {
      for (const text of args.flatMap((arg) => textsOf(arg))) {
        if (text.includes(secret) || text.includes("/abac/")) leaks.push(text);
      }
      calls.push(args);
      lines.push(`${level} ${args.map(String).join(" ")}`);
    };
  const logger: Logger = {
    log: record("log"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
  return { lines, calls, logger };
}

function answer(body: string, status: number, statusText: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status, statusText })),
  );
}

function client(
  logger: Logger,
  serviceUrl = "http://localhost:8080",
  apiKey = API_KEY,
) {
  return new Arkveil({
    serviceUrl,
    apiKey,
    retryAttempts: 1,
    logger,
  });
}

const request = {
  actionCode: "invoices:edit",
  user: { id: "u-42" },
  context: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
  const found = leaks.splice(0);
  expect(found).toEqual([]);
});

describe("an apiKey that cannot be a header value", () => {
  const E9 =
    "error [Arkveil] Permission check for action invoices:edit was not sent. apiKey contains a character that cannot be sent in an HTTP header, such as a line break. Check apiKey.";
  const refused =
    "apiKey contains a character that cannot be sent in an HTTP header, such as a line break. Check apiKey.";

  it.each([
    ["a line break inside", "ak_live\nSECRET"],
    ["a carriage return inside", "ak_live\rSECRET"],
    ["a NUL inside", "ak_live\u0000SECRET"],
    ["a control character inside", "ak_live\u0001SECRET"],
    ["DEL inside", "ak_live\u007FSECRET"],
    ["a character above U+00FF", "ak_live\u0100SECRET"],
  ])("finds %s before the call", async (_label, apiKey) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger("SECRET");

    const result = await client(logger, undefined, apiKey).checkPermission(
      request,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([E9]);
  });

  it("finds it before Node's real fetch quotes the key", async () => {
    const { lines, logger } = linesLogger("SECRET");

    const result = await client(
      logger,
      `http://127.0.0.1:${await closedPort()}`,
      "ak_live\nSECRET",
    ).checkPermission(request);

    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([E9]);
  });

  it("keeps a key with a trailing line break, which the SDK trims", async () => {
    let received: unknown;
    const server = http.createServer((req, res) => {
      received = req.headers["x-api-key"];
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ granted: true, mode: "NORMAL" }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const { lines, logger } = linesLogger("SECRET");
    try {
      const result = await client(
        logger,
        `http://127.0.0.1:${port}`,
        "ak_live_SECRET\n",
      ).checkPermission(request);

      expect(result).toEqual({ granted: true, mode: "NORMAL" });
      expect(received).toBe("ak_live_SECRET");
      expect(lines).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    [
      "a read condition",
      (arkveil: Arkveil) =>
        arkveil.buildReadCondition({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
        }),
      { readCondition: "FALSE", mode: "UNAVAILABLE" },
      `error [Arkveil] Read condition request for dataset billing.public.invoices was not sent. ${refused}`,
    ],
    [
      "write checks",
      (arkveil: Arkveil) =>
        arkveil.buildWriteChecks({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
          operation: "UPDATE",
          ids: [1],
        }),
      {
        touchSql: "SELECT FALSE",
        resultSql: "SELECT FALSE",
        mode: "UNAVAILABLE",
      },
      `error [Arkveil] Write checks request for dataset billing.public.invoices was not sent. ${refused}`,
    ],
    [
      "a touch condition",
      (arkveil: Arkveil) =>
        arkveil.buildTouchCondition({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
          operation: "DELETE",
        }),
      { touchCondition: "FALSE", mode: "UNAVAILABLE" },
      `error [Arkveil] Touch condition request for dataset billing.public.invoices was not sent. ${refused}`,
    ],
    [
      "write templates",
      (arkveil: Arkveil) =>
        arkveil.buildWriteTemplates({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
          operations: ["DELETE"],
        }),
      { delete: { touchSql: "SELECT FALSE" }, mode: "UNAVAILABLE" },
      `error [Arkveil] Write templates request for dataset billing.public.invoices was not sent. ${refused}`,
    ],
  ])("finds it before %s", async (_label, call, denied, line) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger("SECRET");

    const result = await call(client(logger, undefined, "ak_live\nSECRET"));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual(denied);
    expect(lines).toEqual([line]);
  });
});

describe("a serviceUrl that is no http:// or https:// URL", () => {
  it.each([
    ["no scheme", "localhost:8080"],
    ["a bare host", "api.arkveil.com"],
    ["another scheme", "ftp://files.internal"],
    ["no URL at all", "not a url"],
  ])("is found before the call: %s", async (_label, serviceUrl) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger();

    const result = await client(logger, serviceUrl).checkPermission(request);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit was not sent. serviceUrl is not an http:// or https:// URL. Check serviceUrl.",
    ]);
  });

  it.each(["https://api.arkveil.com", "HTTP://localhost:8080/"])(
    "sends to %s",
    async (serviceUrl) => {
      answer(JSON.stringify({ granted: true, mode: "NORMAL" }), 200, "OK");
      const { lines, logger } = linesLogger();

      const result = await client(logger, serviceUrl).checkPermission(request);

      expect(result).toEqual({ granted: true, mode: "NORMAL" });
      expect(lines).toEqual([]);
    },
  );
});

// A port that was listened on and closed: a connection to it is refused.
async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("the status decides once it has arrived", () => {
  // Bodies that send a first chunk and never end, or that fail. The stubs
  // ignore the abort signal: the SDK must not rely on fetch to end a body.
  function stalledBody(status: number, statusText = "") {
    const body = { cancels: 0 };
    const response = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"detail":"'));
          },
          cancel() {
            body.cancels++;
          },
        }),
        { status, statusText },
      );
    return { body, response };
  }

  function failingBody(status: number, statusText = "") {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("socket hang up"));
        },
      }),
      { status, statusText },
    );
  }

  const grant = () =>
    new Response(JSON.stringify({ granted: true, mode: "NORMAL" }), {
      status: 200,
    });

  // The answers in turn, the last one again for any further call.
  function answers(...responses: (() => Response | Promise<Response>)[]) {
    const fetchMock = vi.fn(async () =>
      responses[Math.min(fetchMock.mock.calls.length, responses.length) - 1]!(),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function retryingClient(logger: Logger) {
    return new Arkveil({
      serviceUrl: "http://localhost:8080",
      apiKey: API_KEY,
      timeout: 20,
      retryAttempts: 2,
      logger,
    });
  }

  const failed =
    "error [Arkveil] Permission check for action invoices:edit failed.";

  it("keeps a 403 whose body stalls final", async () => {
    const stalled = stalledBody(403, "Forbidden");
    const fetchMock = answers(stalled.response, grant);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${failed} The server returned 403 Forbidden. Check apiKey. The body of the answer could not be read.`,
    ]);
  });

  it("keeps a 401 whose body fails final", async () => {
    const fetchMock = answers(() => failingBody(401, "Unauthorized"), grant);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${failed} The server returned 401 Unauthorized. Check apiKey. The body of the answer could not be read.`,
    ]);
  });

  it("keeps a 403 with a body final", async () => {
    const fetchMock = answers(
      () =>
        new Response(JSON.stringify({ detail: "Invalid API key" }), {
          status: 403,
          statusText: "Forbidden",
        }),
      grant,
    );
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${failed} The server returned 403 Forbidden: Invalid API key. Check apiKey.`,
    ]);
  });

  it("keeps an OK status other than 200 whose body stalls final", async () => {
    const stalled = stalledBody(201);
    const fetchMock = answers(stalled.response, grant);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${failed} The server answered 201, but the body of the answer could not be read (This operation was aborted).`,
    ]);
  });

  it("cancels a 500 given up for a retry, unread, and takes the next answer", async () => {
    const stalled = stalledBody(500, "Internal Server Error");
    const fetchMock = answers(stalled.response, grant);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ granted: true, mode: "NORMAL" });
    expect(stalled.body.cancels).toBe(1);
    expect(lines).toEqual([]);
  });

  it("gives the status of a 500 whose body stalls on the last attempt", async () => {
    const stalled = stalledBody(500, "Internal Server Error");
    const fetchMock = answers(stalled.response);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(stalled.body.cancels).toBe(2);
    expect(lines).toEqual([
      `${failed} The server returned 500 Internal Server Error. The body of the answer could not be read.`,
    ]);
  });

  it("retries a 200 whose body stalls while attempts remain", async () => {
    const stalled = stalledBody(200);
    const fetchMock = answers(stalled.response, grant);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ granted: true, mode: "NORMAL" });
    expect(stalled.body.cancels).toBe(1);
    expect(lines).toEqual([]);
  });

  it("names a 200 whose body stalls on every attempt", async () => {
    const stalled = stalledBody(200);
    const fetchMock = answers(stalled.response);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(stalled.body.cancels).toBe(2);
    expect(lines).toEqual([
      `${failed} The server answered 200, but the body of the answer could not be read (This operation was aborted).`,
    ]);
  });

  it("retries a network failure", async () => {
    const fetchMock = answers(() => {
      throw new TypeError("fetch failed");
    }, grant);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ granted: true, mode: "NORMAL" });
    expect(lines).toEqual([]);
  });

  it("retries a timeout before any status, and names it on the last attempt", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () =>
            reject(init.signal!.reason),
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).checkPermission(request);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://localhost:8080 (This operation was aborted).",
    ]);
  });

  it.each([
    [
      "a network failure",
      () => {
        throw new TypeError("fetch failed");
      },
      "error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://localhost:8080 (fetch failed).",
    ],
    [
      "a 500",
      () =>
        new Response(JSON.stringify({ detail: "Try again" }), {
          status: 500,
          statusText: "Internal Server Error",
        }),
      `${failed} The server returned 500 Internal Server Error: Try again.`,
    ],
  ])(
    "makes one attempt and no retry with retryAttempts NaN after %s",
    async (_label, first, line) => {
      const fetchMock = answers(first, grant);
      const { lines, logger } = linesLogger();

      const result = await new Arkveil({
        serviceUrl: "http://localhost:8080",
        apiKey: API_KEY,
        timeout: 20,
        retryAttempts: NaN,
        logger,
      }).checkPermission(request);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
      expect(lines).toEqual([line]);
    },
  );

  it("keeps a 403 whose body stalls final for a read condition", async () => {
    const stalled = stalledBody(403, "Forbidden");
    const fetchMock = answers(
      stalled.response,
      () =>
        new Response(
          JSON.stringify({ readCondition: "TRUE", mode: "NORMAL" }),
          {
            status: 200,
          },
        ),
    );
    const { lines, logger } = linesLogger();

    const result = await retryingClient(logger).buildReadCondition({
      datasetCode: "billing.public.invoices",
      user: {},
      context: {},
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ readCondition: "FALSE", mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Read condition request for dataset billing.public.invoices failed. The server returned 403 Forbidden. Check apiKey. The body of the answer could not be read.",
    ]);
  });
});

describe("a missing apiKey or serviceUrl", () => {
  const E9b =
    "error [Arkveil] Permission check for action invoices:edit was not sent. apiKey is missing. Set apiKey to your Arkveil API key.";
  const E10 =
    "error [Arkveil] Permission check for action invoices:edit was not sent. serviceUrl is not an http:// or https:// URL. Check serviceUrl.";

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["no string", 42],
    ["only white space", " \t\r\n"],
  ])("refuses an apiKey that is %s before the call", async (_label, apiKey) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger();
    const arkveil = new Arkveil({
      serviceUrl: "http://localhost:8080",
      apiKey: apiKey as any,
      retryAttempts: 1,
      logger,
    });

    await expect(arkveil.checkPermission(request)).resolves.toEqual({
      granted: false,
      mode: "UNAVAILABLE",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lines).toEqual([E9b]);
  });

  it.each([
    ["no slashes", "http:localhost:8080"],
    ["one slash", "https:/api.test"],
    ["missing", undefined],
  ])(
    "refuses a serviceUrl with %s before the call",
    async (_label, serviceUrl) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const { lines, logger } = linesLogger();

      const outcome = Promise.resolve().then(() =>
        new Arkveil({
          serviceUrl: serviceUrl as any,
          apiKey: API_KEY,
          retryAttempts: 1,
          logger,
        }).checkPermission(request),
      );

      await expect(outcome).resolves.toEqual({
        granted: false,
        mode: "UNAVAILABLE",
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lines).toEqual([E10]);
    },
  );

  it("refuses a missing apiKey before a read condition", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger();
    const arkveil = new Arkveil({
      serviceUrl: "http://localhost:8080",
      apiKey: undefined as any,
      logger,
    });

    const result = await arkveil.buildReadCondition({
      datasetCode: "billing.public.invoices",
      user: {},
      context: {},
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ readCondition: "FALSE", mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Read condition request for dataset billing.public.invoices was not sent. apiKey is missing. Set apiKey to your Arkveil API key.",
    ]);
  });

  it("refuses a serviceUrl without slashes before write checks", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger();

    const result = await client(logger, "http:localhost:8080").buildWriteChecks(
      {
        datasetCode: "billing.public.invoices",
        user: {},
        context: {},
        operation: "DELETE",
        ids: [1],
      },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ touchSql: "SELECT FALSE", mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Write checks request for dataset billing.public.invoices was not sent. serviceUrl is not an http:// or https:// URL. Check serviceUrl.",
    ]);
  });
});

describe("what the SDK prints about a request", () => {
  const failed =
    "error [Arkveil] Permission check for action invoices:edit failed.";

  it("replaces every occurrence of the key in the server's detail", async () => {
    answer(
      JSON.stringify({ detail: `Key ${API_KEY} is revoked (${API_KEY})` }),
      401,
      "Unauthorized",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      `${failed} The server returned 401 Unauthorized: Key [apiKey] is revoked ([apiKey]). Check apiKey.`,
    ]);
  });

  it("sends a key configured with a final line break trimmed, and replaces it as sent", async () => {
    const headers: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        headers.push((init.headers as Record<string, string>)["x-api-key"]);
        return new Response(JSON.stringify({ detail: "Rejected probe-key." }), {
          status: 401,
          statusText: "Unauthorized",
        });
      }),
    );
    const { lines, logger } = linesLogger("probe-key");

    await client(logger, undefined, "probe-key\n").checkPermission(request);

    expect(headers).toEqual(["probe-key"]);
    expect(lines).toEqual([
      `${failed} The server returned 401 Unauthorized: Rejected [apiKey]. Check apiKey.`,
    ]);
  });

  it("replaces the key in the reason phrase", async () => {
    answer("", 401, "Invalid probe-key");
    const { lines, logger } = linesLogger("probe-key");

    await client(logger, undefined, "probe-key").checkPermission(request);

    expect(lines).toEqual([
      `${failed} The server returned 401 Invalid [apiKey]. Check apiKey.`,
    ]);
  });

  it("replaces the key in the mode of an answer", async () => {
    answer(JSON.stringify({ granted: false, mode: "probe-key" }), 200, "OK");
    const { lines, logger } = linesLogger("probe-key");

    const result = await client(logger, undefined, "probe-key").checkPermission(
      request,
    );

    expect(result).toEqual({ granted: false, mode: "[apiKey]" });
    expect(lines).toEqual([
      'warn [Arkveil] Permission check for action invoices:edit served in degraded mode "[apiKey]".',
    ]);
  });

  it("returns [apiKey] in the reason and the mode of a permission check", async () => {
    answer(
      JSON.stringify({
        granted: false,
        mode: "probe-key",
        reason: "Rejected probe-key",
        audit: "probe-key",
      }),
      200,
      "OK",
    );
    const { logger } = linesLogger("probe-key");

    const result = await client(logger, undefined, "probe-key").checkPermission(
      request,
    );

    expect(result).toEqual({
      granted: false,
      mode: "[apiKey]",
      reason: "Rejected [apiKey]",
      audit: "probe-key",
    });
  });

  it("returns [apiKey] in the reason and the mode of a read condition, and its SQL as it came", async () => {
    answer(
      JSON.stringify({
        readCondition: "\"owner\" = 'probe-key'",
        mode: "probe-key",
        reason: "probe-key",
      }),
      200,
      "OK",
    );
    const { logger } = linesLogger("probe-key");

    const result = await client(
      logger,
      undefined,
      "probe-key",
    ).buildReadCondition({
      datasetCode: "billing.public.invoices",
      user: {},
      context: {},
    });

    expect(result).toEqual({
      readCondition: "\"owner\" = 'probe-key'",
      mode: "[apiKey]",
      reason: "[apiKey]",
    });
  });

  it("returns an ordinary reason and mode as they came", async () => {
    answer(
      JSON.stringify({
        granted: false,
        mode: "MIRROR_STALE",
        reason: "DATASOURCE_ERROR",
      }),
      200,
      "OK",
    );
    const { logger } = linesLogger("probe-key");

    const result = await client(logger, undefined, "probe-key").checkPermission(
      request,
    );

    expect(result).toEqual({
      granted: false,
      mode: "MIRROR_STALE",
      reason: "DATASOURCE_ERROR",
    });
  });

  it("replaces the key in the reason of a data answer", async () => {
    answer(
      JSON.stringify({
        readCondition: '"owner" = 1',
        mode: "NORMAL",
        reason: "probe-key",
      }),
      200,
      "OK",
    );
    const { lines, logger } = linesLogger("probe-key");

    await client(logger, undefined, "probe-key").buildReadCondition({
      datasetCode: "billing.public.invoices",
      user: {},
      context: {},
    });

    expect(lines).toEqual([
      "warn [Arkveil] Read condition for dataset billing.public.invoices reported [apiKey]. Check the server log.",
    ]);
  });

  it("replaces the key in the number of a decision", async () => {
    answer(
      JSON.stringify({
        readCondition: '"owner" = 1',
        mode: "NORMAL",
        reason: "DATASOURCE_ERROR",
        decisionId: "probe-key",
      }),
      200,
      "OK",
    );
    const { lines, logger } = linesLogger("probe-key");

    const read = await client(
      logger,
      undefined,
      "probe-key",
    ).buildReadCondition({
      datasetCode: "billing.public.invoices",
      user: {},
      context: {},
    });

    expect(read.decisionId).toBe("[apiKey]");
    expect(lines).toEqual([
      "warn [Arkveil] Read condition for dataset billing.public.invoices reported DATASOURCE_ERROR. Check the server log for decision [apiKey].",
    ]);
  });

  it("replaces the key before the cut at 200 characters", async () => {
    answer(
      JSON.stringify({ detail: `${"x".repeat(195)}${API_KEY} and more` }),
      400,
      "Bad Request",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      `${failed} The server returned 400 Bad Request: ${"x".repeat(195)}[apiK.`,
    ]);
  });

  it("trims the detail after its control characters are collapsed", async () => {
    answer(
      JSON.stringify({ detail: "\n Bad request\r\n" }),
      400,
      "Bad Request",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      `${failed} The server returned 400 Bad Request: Bad request.`,
    ]);
  });

  it.each([
    ["a line feed", "\n"],
    ["a carriage return", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])(
    "takes the first line of a native error up to %s, after the URL and the key are replaced",
    async (_label, separator) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          throw new TypeError(
            `request to ${url} failed for ${API_KEY}${separator}more`,
          );
        }),
      );
      const { lines, logger } = linesLogger();

      await client(logger).checkPermission(request);

      expect(lines).toEqual([
        "error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://localhost:8080 (request to http://localhost:8080 failed for [apiKey]).",
      ]);
    },
  );

  const dataCalls = [
    [
      "a read condition",
      "Read condition",
      (arkveil: Arkveil) =>
        arkveil.buildReadCondition({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
        }),
      { readCondition: "FALSE", mode: "UNAVAILABLE" },
    ],
    [
      "write checks",
      "Write checks",
      (arkveil: Arkveil) =>
        arkveil.buildWriteChecks({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
          operation: "UPDATE",
          ids: [1],
        }),
      {
        touchSql: "SELECT FALSE",
        resultSql: "SELECT FALSE",
        mode: "UNAVAILABLE",
      },
    ],
    [
      "a touch condition",
      "Touch condition",
      (arkveil: Arkveil) =>
        arkveil.buildTouchCondition({
          datasetCode: "billing.public.invoices",
          user: {},
          context: {},
          operation: "DELETE",
        }),
      { touchCondition: "FALSE", mode: "UNAVAILABLE" },
    ],
  ] as const;

  it.each(dataCalls)(
    "gives %s that cannot reach the server its own line with the origin",
    async (_label, name, call, denied) => {
      const port = await closedPort();
      const { lines, calls, logger } = linesLogger();

      const result = await call(
        client(logger, `http://127.0.0.1:${port}/tenant-7`),
      );

      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${name} request for dataset billing.public.invoices failed: cannot reach http://127.0.0.1:${port} (fetch failed).`,
      ]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toHaveLength(1);
      expect(typeof calls[0]![0]).toBe("string");
    },
  );

  it.each(dataCalls)(
    "gives %s an error status as the permission check has it",
    async (_label, name, call, denied) => {
      answer(
        JSON.stringify({ detail: `Invalid API key ${API_KEY}` }),
        403,
        "Forbidden",
      );
      const { lines, calls, logger } = linesLogger();

      const result = await call(client(logger));

      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${name} request for dataset billing.public.invoices failed. The server returned 403 Forbidden: Invalid API key [apiKey]. Check apiKey.`,
      ]);
      expect(calls[0]).toHaveLength(1);
    },
  );

  it.each(dataCalls)(
    "gives %s a 200 that is no JSON object its own line",
    async (_label, name, call, denied) => {
      answer("<html><body>Sign in</body></html>", 200, "OK");
      const { lines, logger } = linesLogger();

      const result = await call(client(logger));

      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${name} request for dataset billing.public.invoices failed. The server answered 200, but not with a JSON object. Check serviceUrl.`,
      ]);
    },
  );
});

describe("checkPermission error lines", () => {
  it("names the status, the detail and the key for a 401", async () => {
    answer(
      JSON.stringify({
        title: "Unauthorized",
        status: 401,
        detail: "Invalid API key",
      }),
      401,
      "Unauthorized",
    );
    const { lines, logger } = linesLogger();

    const result = await client(logger).checkPermission(request);

    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 401 Unauthorized: Invalid API key. Check apiKey.",
    ]);
  });

  it("gives a 403 the hint too", async () => {
    answer(
      JSON.stringify({
        detail:
          "This API key may not call this endpoint: decision keys (arkveil.runtime.inbound.api-keys) call the decision endpoints, slice keys (arkveil.runtime.slice.api-keys) call /api/v1/slice/.",
      }),
      403,
      "Forbidden",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 403 Forbidden: This API key may not call this endpoint: decision keys (arkveil.runtime.inbound.api-keys) call the decision endpoints, slice keys (arkveil.runtime.slice.api-keys) call /api/v1/slice/. Check apiKey.",
    ]);
  });

  it("gives a 500 no hint", async () => {
    answer(
      JSON.stringify({ detail: "Evaluation failed" }),
      500,
      "Internal Server Error",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 500 Internal Server Error: Evaluation failed.",
    ]);
  });

  it("leaves the detail out when the answer has none, and never shows the body", async () => {
    answer(
      "<html><body>Bad gateway from the proxy</body></html>",
      502,
      "Bad Gateway",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 502 Bad Gateway.",
    ]);
  });

  it("reads the message of an answer of Arkveil Cloud, which has no detail", async () => {
    answer(JSON.stringify({ message: "API key has been revoked" }), 401, "");
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 401: API key has been revoked. Check apiKey.",
    ]);
  });

  it("cuts a long detail at 200 characters", async () => {
    const detail = "x".repeat(300);
    answer(JSON.stringify({ detail }), 400, "Bad Request");
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      `error [Arkveil] Permission check for action invoices:edit failed. The server returned 400 Bad Request: ${"x".repeat(200)}.`,
    ]);
  });

  it("turns every run of line breaks and control characters of the detail into one space", async () => {
    answer(
      JSON.stringify({
        detail:
          "Bad request\r\n\tat KernelExceptionHandler\u0000\u0007end\u2028of it",
      }),
      400,
      "Bad Request",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 400 Bad Request: Bad request at KernelExceptionHandler end of it.",
    ]);
  });

  it("collapses the runs before the cut at 200 characters", async () => {
    answer(
      JSON.stringify({
        detail: `${"x".repeat(150)}${"\n".repeat(100)}${"y".repeat(100)}`,
      }),
      400,
      "Bad Request",
    );
    const { lines, logger } = linesLogger();

    await client(logger).checkPermission(request);

    expect(lines).toEqual([
      `error [Arkveil] Permission check for action invoices:edit failed. The server returned 400 Bad Request: ${"x".repeat(150)} ${"y".repeat(49)}.`,
    ]);
  });

  it("names the origin of a server it cannot reach", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const { lines, logger } = linesLogger();

    const result = await client(logger).checkPermission(request);

    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://localhost:8080 (fetch failed).",
    ]);
  });

  it("shows only the origin of a URL with credentials, a path and a query", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const { lines, logger } = linesLogger();

    await client(
      logger,
      "https://deploy:s3cret@runtime.internal:8443/tenant-7/arkveil?token=abc",
    ).checkPermission(request);

    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed: cannot reach https://runtime.internal:8443 (fetch failed).",
    ]);
  });

  it("names a refused connection with the real fetch", async () => {
    const { lines, logger } = linesLogger();
    const port = await closedPort();

    const result = await client(
      logger,
      `http://127.0.0.1:${port}`,
    ).checkPermission(request);

    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://127.0.0.1:${port} (fetch failed).`,
    ]);
  });

  it.each([
    ["granted that is no boolean", '{"granted":"false","mode":"NORMAL"}'],
    ["an empty object", "{}"],
    ["no mode", '{"granted":false}'],
    ["JSON that is no object", "true"],
    ["an HTML page", "<html><body>Sign in to continue</body></html>"],
  ])("takes a 200 with %s for no decision", async (_label, body) => {
    answer(body, 200, "OK");
    const { lines, logger } = linesLogger();

    const result = await client(logger).checkPermission(request);

    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server answered 200, but not with a permission decision. Check serviceUrl.",
    ]);
  });

  it("passes unknown members of a decision through", async () => {
    answer(
      '{"granted":true,"mode":"NORMAL","revision":41,"future":"field"}',
      200,
      "OK",
    );
    const { lines, logger } = linesLogger();

    const result = await client(logger).checkPermission(request);

    expect(result).toEqual({
      granted: true,
      mode: "NORMAL",
      revision: 41,
      future: "field",
    });
    expect(lines).toEqual([]);
  });

  it("does not send attributes it cannot serialize", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger();

    const result = await client(logger).checkPermission({
      ...request,
      user: { id: "u-42", balance: 10n },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit was not sent. The SDK could not serialize the attributes as JSON (Do not know how to serialize a BigInt).",
    ]);
  });
});

describe("an answer whose mode or reason is not of the contract's type", () => {
  const readRequest = {
    datasetCode: "billing.public.invoices",
    user: {},
    context: {},
  };

  it.each([
    [
      "a reason that is an array",
      '{"granted":false,"mode":"NORMAL","reason":["probe-key"]}',
      "reason",
    ],
    ["a mode that is no string", '{"granted":true,"mode":1}', "mode"],
    ["a mode that is null", '{"granted":true,"mode":null}', "mode"],
  ])(
    "takes a permission answer with %s for no decision, and prints nothing of it",
    async (_label, body, member) => {
      answer(body, 200, "OK");
      const { calls, lines, logger } = linesLogger("probe-key");

      const result = await client(
        logger,
        undefined,
        "probe-key",
      ).checkPermission(request);

      expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
      expect(lines).toEqual([
        `error [Arkveil] Permission check for action invoices:edit failed. The server answered 200, but the answer's ${member} is not a string. Check serviceUrl.`,
      ]);
      expect(calls.flat().map(String).join(" ")).not.toContain("probe-key");
    },
  );

  it.each([
    [
      "a read condition with arrays for both",
      (arkveil: Arkveil) => arkveil.buildReadCondition(readRequest),
      '{"readCondition":"\\"owner\\" = 1","mode":["probe-key"],"reason":["probe-key"]}',
      "Read condition request",
      "mode",
      {
        readCondition: "FALSE",
        mode: "UNAVAILABLE",
        reason: "CONTRACT_VIOLATION",
      },
    ],
    [
      "write checks with a reason that is an object",
      (arkveil: Arkveil) =>
        arkveil.buildWriteChecks({
          ...readRequest,
          operation: "DELETE",
          ids: ["inv-1"],
        }),
      '{"touchSql":"SELECT TRUE","mode":"NORMAL","reason":{"text":"probe-key"}}',
      "Write checks request",
      "reason",
      {
        touchSql: "SELECT FALSE",
        mode: "UNAVAILABLE",
        reason: "CONTRACT_VIOLATION",
      },
    ],
    [
      "a touch condition with a reason that is a number",
      (arkveil: Arkveil) =>
        arkveil.buildTouchCondition({ ...readRequest, operation: "DELETE" }),
      '{"touchCondition":"TRUE","mode":"NORMAL","reason":7}',
      "Touch condition request",
      "reason",
      {
        touchCondition: "FALSE",
        mode: "UNAVAILABLE",
        reason: "CONTRACT_VIOLATION",
      },
    ],
    [
      "write templates with a mode that is an object",
      (arkveil: Arkveil) =>
        arkveil.buildWriteTemplates({ ...readRequest, operations: ["DELETE"] }),
      '{"delete":{"touchSql":"SELECT ok({{ids}})"},"mode":{"text":"probe-key"}}',
      "Write templates request",
      "mode",
      {
        delete: { touchSql: "SELECT FALSE" },
        mode: "UNAVAILABLE",
        reason: "CONTRACT_VIOLATION",
      },
    ],
  ])(
    "takes %s for a contract violation, and prints nothing of it",
    async (_label, call, body, subject, member, denied) => {
      answer(body, 200, "OK");
      const { calls, lines, logger } = linesLogger("probe-key");

      const result = await call(client(logger, undefined, "probe-key"));

      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${subject} for dataset billing.public.invoices failed. The server answered 200, but the answer's ${member} is not a string. Check serviceUrl.`,
      ]);
      expect(calls.flat().map(String).join(" ")).not.toContain("probe-key");
    },
  );

  it.each([
    [
      "a permission answer with reason null",
      (arkveil: Arkveil) => arkveil.checkPermission(request),
      { granted: false, mode: "NORMAL", reason: null },
    ],
    [
      "a permission answer without a reason",
      (arkveil: Arkveil) => arkveil.checkPermission(request),
      { granted: false, mode: "NORMAL" },
    ],
    [
      "a read condition with reason null",
      (arkveil: Arkveil) => arkveil.buildReadCondition(readRequest),
      { readCondition: '"owner" = 1', mode: "NORMAL", reason: null },
    ],
    [
      "a read condition without a reason",
      (arkveil: Arkveil) => arkveil.buildReadCondition(readRequest),
      { readCondition: '"owner" = 1', mode: "NORMAL" },
    ],
  ])("takes %s as an ordinary answer", async (_label, call, body) => {
    answer(JSON.stringify(body), 200, "OK");
    const { lines, logger } = linesLogger();

    const result = await call(client(logger));

    expect(result).toEqual(body);
    expect(lines).toEqual([]);
  });
});

describe("the number of a decision", () => {
  const NUMBER = "5b0e6a52-8d0e-4f0b-9a3e-2b1c7d9e4f10";
  const asked = {
    datasetCode: "billing.public.invoices",
    user: { id: "u-42" },
    context: {},
  };
  const calls = [
    [
      "Read condition",
      { readCondition: "FALSE" },
      (arkveil: Arkveil) => arkveil.buildReadCondition(asked),
    ],
    [
      "Touch condition",
      { touchCondition: "FALSE" },
      (arkveil: Arkveil) =>
        arkveil.buildTouchCondition({ ...asked, operation: "DELETE" }),
    ],
    [
      "Write checks",
      { touchSql: "SELECT FALSE" },
      (arkveil: Arkveil) =>
        arkveil.buildWriteChecks({
          ...asked,
          operation: "DELETE",
          ids: ["inv-1"],
        }),
    ],
    [
      "Write templates",
      { delete: { touchSql: "SELECT FALSE" } },
      (arkveil: Arkveil) =>
        arkveil.buildWriteTemplates({ ...asked, operations: ["DELETE"] }),
    ],
  ] as const;

  it.each(calls)(
    "stands in the line that sends a person to the log: %s",
    async (name, sql, call) => {
      const body = {
        ...sql,
        mode: "NORMAL",
        reason: "DATASOURCE_ERROR",
        revision: 41,
        decisionId: NUMBER,
      };
      answer(JSON.stringify(body), 200, "OK");
      const { lines, logger } = linesLogger();

      expect(await call(client(logger))).toEqual(body);
      expect(lines).toEqual([
        `warn [Arkveil] ${name} for dataset billing.public.invoices reported DATASOURCE_ERROR. Check the server log for decision ${NUMBER}.`,
      ]);
    },
  );

  it.each(calls)(
    "stands in the line of a denial for a missing dataset: %s",
    async (name, sql, call) => {
      const line = `error [Arkveil] ${name} for dataset billing.public.invoices denied with reason METADATA_MISSING. The server could not find usable dataset metadata. Check the dataset registration and the runtime mirror.`;
      for (const [decisionId, end] of [
        [NUMBER, ` Decision ${NUMBER}.`],
        [undefined, ""],
        [null, ""],
        [7, ""],
      ] as const) {
        const body = {
          ...sql,
          mode: "NORMAL",
          reason: "METADATA_MISSING",
          decisionId,
        };
        answer(JSON.stringify(body), 200, "OK");
        const { lines, logger } = linesLogger();

        expect(await call(client(logger))).toEqual(body);
        expect(lines).toEqual([line + end]);
      }
    },
  );

  it.each(calls)(
    "is not looked for when the answer has none: %s",
    async (name, sql, call) => {
      for (const decisionId of [undefined, null, 7]) {
        const body = {
          ...sql,
          mode: "NORMAL",
          reason: "DATASOURCE_ERROR",
          decisionId,
        };
        answer(JSON.stringify(body), 200, "OK");
        const { lines, logger } = linesLogger();

        expect(await call(client(logger))).toEqual(body);
        expect(lines).toEqual([
          `warn [Arkveil] ${name} for dataset billing.public.invoices reported DATASOURCE_ERROR. Check the server log.`,
        ]);
      }
    },
  );

  it("does not stand in an answer that the SDK made itself", async () => {
    answer(
      JSON.stringify({ mode: "NORMAL", revision: 41, decisionId: NUMBER }),
      200,
      "OK",
    );
    const { logger } = linesLogger();

    for (const [, , call] of calls) {
      const made = await call(client(logger));
      expect(made.reason).toBe("CONTRACT_VIOLATION");
      expect(made).not.toHaveProperty("decisionId");
      expect(made).not.toHaveProperty("revision");
    }
  });
});

describe("the lines of a bulk UPDATE", () => {
  const X2 = (count: number) =>
    `error [Arkveil] Touch condition for dataset billing.public.invoices violates the contract: UPDATE resultSql contains ${count} {{ids}} templates. It must contain exactly one. Denying rather than proceeding unchecked.`;

  async function linesOf(body: object, operation: "UPDATE" | "DELETE") {
    answer(JSON.stringify({ mode: "NORMAL", ...body }), 200, "OK");
    const { lines, logger } = linesLogger();
    const result = await client(logger).buildTouchCondition({
      datasetCode: "billing.public.invoices",
      user: {},
      context: {},
      operation,
    });
    return { lines, result };
  }

  it("name a check without a template and without a reason", async () => {
    const { lines, result } = await linesOf(
      { touchCondition: "TRUE", resultSql: "SELECT TRUE" },
      "UPDATE",
    );

    expect(lines).toEqual([X2(0)]);
    expect(result.reason).toBe("CONTRACT_VIOLATION");
  });

  it("name a check with two templates, and the server's reason as before", async () => {
    const { lines, result } = await linesOf(
      {
        touchCondition: "TRUE",
        resultSql: "SELECT ok({{ids}}, {{ids}})",
        reason: "EVALUATION_ERROR",
      },
      "UPDATE",
    );

    expect(lines).toEqual([
      X2(2),
      "warn [Arkveil] Touch condition for dataset billing.public.invoices reported EVALUATION_ERROR. Check the server log.",
    ]);
    expect(result).toEqual({
      touchCondition: "FALSE",
      resultSql: "SELECT FALSE",
      mode: "NORMAL",
      reason: "EVALUATION_ERROR",
    });
  });

  it("do not call the server's own denial a violation", async () => {
    const { lines } = await linesOf(
      {
        touchCondition: "FALSE",
        resultSql: "SELECT FALSE",
        mode: "MIRROR_STALE",
        reason: "MIRROR_STALE",
      },
      "UPDATE",
    );

    expect(lines).toEqual([
      "warn [Arkveil] Touch condition for dataset billing.public.invoices reported MIRROR_STALE. Check the server log.",
      'warn [Arkveil] touch condition for dataset billing.public.invoices served in degraded mode "MIRROR_STALE".',
    ]);
  });

  it("name a check that a DELETE has no use for, without a word of a denial", async () => {
    const { lines, result } = await linesOf(
      { touchCondition: "TRUE", resultSql: "SELECT ok({{ids}})" },
      "DELETE",
    );

    expect(lines).toEqual([
      "error [Arkveil] Touch condition for dataset billing.public.invoices violates the contract: DELETE returned an unexpected resultSql. The SDK ignored it.",
    ]);
    expect(result).toEqual({ touchCondition: "TRUE", mode: "NORMAL" });
  });

  it("stay as they are when the condition is missing", async () => {
    for (const operation of ["UPDATE", "DELETE"] as const) {
      const { lines } = await linesOf({}, operation);

      expect(lines).toEqual([
        "error [Arkveil] Touch condition for dataset billing.public.invoices violates the contract: the response is missing touchCondition. Denying rather than proceeding unchecked.",
      ]);
    }
  });
});

describe("a client without a logger", () => {
  const check = {
    actionCode: "invoices:edit",
    user: {},
    context: {},
  };

  async function consoleOf(respond: () => Promise<Response>) {
    vi.stubGlobal("fetch", vi.fn(respond));
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(`${level} ${args.map(String).join(" ")}`);
      }),
    );
    try {
      const arkveil = new Arkveil({
        serviceUrl: "http://localhost:8080",
        apiKey: API_KEY,
        retryAttempts: 1,
      });
      await arkveil.checkPermission(check);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return lines;
  }

  it("writes a refused key to the console", async () => {
    expect(
      await consoleOf(
        async () =>
          new Response(JSON.stringify({ detail: "Invalid API key" }), {
            status: 401,
            statusText: "Unauthorized",
          }),
      ),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 401 Unauthorized: Invalid API key. Check apiKey.",
    ]);
  });

  it("writes an unreachable server to the console", async () => {
    expect(
      await consoleOf(async () => {
        throw new TypeError("fetch failed");
      }),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://localhost:8080 (fetch failed).",
    ]);
  });

  it("writes nothing for a denial, a reason or a degraded mode", async () => {
    expect(
      await consoleOf(
        async () =>
          new Response(
            JSON.stringify({
              granted: false,
              mode: "MIRROR_STALE",
              reason: "MIRROR_STALE",
            }),
          ),
      ),
    ).toEqual([]);
  });
});
