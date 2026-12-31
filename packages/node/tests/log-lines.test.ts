import { describe, it, expect, vi, afterEach } from "vitest";
import { ArkveilNodeClient } from "../src/client";

type Logger = NonNullable<
  ConstructorParameters<typeof ArkveilNodeClient>[0]["logger"]
>;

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

function linesLogger(secret: string) {
  const lines: string[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) => {
      for (const text of args.flatMap((arg) => textsOf(arg))) {
        if (text.includes(secret) || text.includes("/abac/")) leaks.push(text);
      }
      lines.push(`${level} ${args.map(String).join(" ")}`);
    };
  const logger: Logger = {
    log: record("log"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
  return { lines, logger };
}

function answer(respond: () => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(respond));
}

const json = (body: unknown, status = 200, statusText = "") =>
  new Response(JSON.stringify(body), { status, statusText });

async function linesFor(
  respond: () => Promise<Response>,
  apiKey = API_KEY,
  secret = API_KEY,
) {
  answer(respond);
  const { lines, logger } = linesLogger(secret);
  const client = new ArkveilNodeClient({
    serviceUrl: "http://localhost:8080",
    apiKey,
    retryAttempts: 1,
    logger,
    onDenied: () => {},
  });
  const granted = await client.permissionPoint("invoices:edit")({}, {});
  expect(granted).toBe(false);
  return lines;
}

afterEach(() => {
  vi.unstubAllGlobals();
  const found = leaks.splice(0);
  expect(found).toEqual([]);
});

describe("permissionPoint: the key in the text of a denial", () => {
  it("is replaced in the reason", async () => {
    expect(
      await linesFor(
        async () =>
          json({ granted: false, mode: "NORMAL", reason: "probe-key" }),
        "probe-key",
        "probe-key",
      ),
    ).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit with reason [apiKey]: the evaluation was degraded — not an ordinary policy deny (compare against the exported reason constants).",
    ]);
  });

  it("is replaced in the mode", async () => {
    expect(
      await linesFor(
        async () => json({ granted: false, mode: "probe-key" }),
        "probe-key",
        "probe-key",
      ),
    ).toEqual([
      'warn [Arkveil] Permission check for action invoices:edit served in degraded mode "[apiKey]".',
      "warn [Arkveil] Access denied to action invoices:edit in mode [apiKey]. The server either evaluated the policies it last received or denied without evaluating them.",
    ]);
  });

  it("is not printed from a reason that is no string", async () => {
    expect(
      await linesFor(
        async () =>
          json({ granted: false, mode: "NORMAL", reason: ["probe-key"] }),
        "probe-key",
        "probe-key",
      ),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server answered 200, but the answer's reason is not a string. Check serviceUrl.",
      "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
    ]);
  });

  it("keeps a reason null as no reason", async () => {
    expect(
      await linesFor(async () =>
        json({ granted: false, mode: "NORMAL", reason: null }),
      ),
    ).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit by policy.",
    ]);
  });
});

describe("permissionPoint: three causes, three sets of lines", () => {
  it("a policy deny", async () => {
    expect(
      await linesFor(async () => json({ granted: false, mode: "NORMAL" })),
    ).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit by policy.",
    ]);
  });

  it("a wrong key", async () => {
    expect(
      await linesFor(async () =>
        json({ detail: "Invalid API key" }, 401, "Unauthorized"),
      ),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 401 Unauthorized: Invalid API key. Check apiKey.",
      "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
    ]);
  });

  it("a refused connection", async () => {
    expect(
      await linesFor(async () => {
        throw new TypeError("fetch failed");
      }),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed: cannot reach http://localhost:8080 (fetch failed).",
      "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
    ]);
  });

  it("an apiKey that cannot be a header value", async () => {
    expect(
      await linesFor(
        async () => json({ granted: true, mode: "NORMAL" }),
        "ak_live\nSECRET",
        "SECRET",
      ),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit was not sent. apiKey contains a character that cannot be sent in an HTTP header, such as a line break. Check apiKey.",
      "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a denial without a reason in a mode other than NORMAL", async () => {
    expect(
      await linesFor(async () =>
        json({ granted: false, mode: "MIRROR_STALE" }),
      ),
    ).toEqual([
      'warn [Arkveil] Permission check for action invoices:edit served in degraded mode "MIRROR_STALE".',
      "warn [Arkveil] Access denied to action invoices:edit in mode MIRROR_STALE. The server either evaluated the policies it last received or denied without evaluating them.",
    ]);
  });

  it("a denial with a reason keeps today's line", async () => {
    expect(
      await linesFor(async () =>
        json({ granted: false, reason: "DATASOURCE_ERROR", mode: "NORMAL" }),
      ),
    ).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit with reason DATASOURCE_ERROR: the evaluation was degraded — not an ordinary policy deny (compare against the exported reason constants).",
    ]);
  });
});

const NUMBER = "5b0e6a52-8d0e-4f0b-9a3e-2b1c7d9e4f10";

describe("permissionPoint: the number of the decision in the line of a denial", () => {
  it.each([
    [
      "by policy",
      { mode: "NORMAL" },
      "warn [Arkveil] Access denied to action invoices:edit by policy.",
    ],
    [
      "with a reason",
      { mode: "NORMAL", reason: "DATASOURCE_ERROR" },
      "warn [Arkveil] Access denied to action invoices:edit with reason DATASOURCE_ERROR: the evaluation was degraded — not an ordinary policy deny (compare against the exported reason constants).",
    ],
    [
      "in another mode",
      { mode: "MIRROR_STALE" },
      "warn [Arkveil] Access denied to action invoices:edit in mode MIRROR_STALE. The server either evaluated the policies it last received or denied without evaluating them.",
    ],
  ])("ends the line of a denial %s", async (_label, answered, line) => {
    const denied = { granted: false, ...answered };

    const without = await linesFor(async () => json(denied));
    const numbered = await linesFor(async () =>
      json({ ...denied, decisionId: NUMBER }),
    );

    expect(without.at(-1)).toBe(line);
    expect(numbered.at(-1)).toBe(`${line} Decision ${NUMBER}.`);
    expect(numbered.slice(0, -1)).toEqual(without.slice(0, -1));
  });

  it("leaves out a number that is no string", async () => {
    expect(
      await linesFor(
        async () =>
          json({ granted: false, mode: "NORMAL", decisionId: ["probe-key"] }),
        "probe-key",
        "probe-key",
      ),
    ).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit by policy.",
    ]);
  });

  it("shows no key in it", async () => {
    expect(
      await linesFor(
        async () =>
          json({ granted: false, mode: "NORMAL", decisionId: "probe-key" }),
        "probe-key",
        "probe-key",
      ),
    ).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit by policy. Decision [apiKey].",
    ]);
  });
});

describe("permissionPoint: a status that arrived decides", () => {
  const denied =
    "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.";

  function stalledBody(status: number, statusText: string) {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"detail":"'));
        },
      }),
      { status, statusText },
    );
  }

  function failingBody(status: number, statusText: string) {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("socket hang up"));
        },
      }),
      { status, statusText },
    );
  }

  function expressResponse() {
    const res: any = {};
    res.status = vi.fn(() => res);
    res.json = vi.fn(() => res);
    return res;
  }

  it.each([
    [
      "a 403 whose body stalls",
      () => stalledBody(403, "Forbidden"),
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 403 Forbidden. Check apiKey. The body of the answer could not be read.",
    ],
    [
      "a 401 whose body fails",
      () => failingBody(401, "Unauthorized"),
      "error [Arkveil] Permission check for action invoices:edit failed. The server returned 401 Unauthorized. Check apiKey. The body of the answer could not be read.",
    ],
  ])(
    "denies after one call for %s, though a second would grant",
    async (_label, first, line) => {
      const fetchMock = vi.fn(async () =>
        fetchMock.mock.calls.length === 1
          ? first()
          : json({ granted: true, mode: "NORMAL" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { lines, logger } = linesLogger(API_KEY);
      const client = new ArkveilNodeClient({
        serviceUrl: "http://localhost:8080",
        apiKey: API_KEY,
        timeout: 20,
        retryAttempts: 2,
        logger,
      });
      const next = vi.fn();
      const res = expressResponse();

      const granted = await client.permissionPoint("invoices:edit")(
        {},
        res,
        next,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(granted).toBe(false);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(lines).toEqual([line, denied]);
    },
  );

  it("denies a missing apiKey without a call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { lines, logger } = linesLogger(API_KEY);
    const client = new ArkveilNodeClient({
      serviceUrl: "http://localhost:8080",
      apiKey: undefined as any,
      logger,
    });
    const next = vi.fn();
    const res = expressResponse();

    const granted = await client.permissionPoint("invoices:edit")(
      {},
      res,
      next,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(granted).toBe(false);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit was not sent. apiKey is missing. Set apiKey to your Arkveil API key.",
      denied,
    ]);
  });
});

describe("permissionPoint without a logger", () => {
  async function consoleOf(
    respond: () => Promise<Response>,
    getUserAttributes?: () => Record<string, unknown>,
    secret = API_KEY,
  ) {
    answer(respond);
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        for (const text of args.flatMap((arg) => textsOf(arg))) {
          if (text.includes(secret)) leaks.push(text);
        }
        lines.push(`${level} ${args.map(String).join(" ")}`);
      }),
    );
    try {
      const client = new ArkveilNodeClient({
        serviceUrl: "http://localhost:8080",
        apiKey: API_KEY,
        retryAttempts: 1,
        getUserAttributes,
        onDenied: () => {},
      });
      await client.permissionPoint("invoices:edit")({}, {});
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return lines;
  }

  it("writes the error of an extractor to the console without its properties", async () => {
    const [line, ...others] = await consoleOf(
      async () => json({ granted: true, mode: "NORMAL" }),
      () => {
        throw Object.assign(new Error("the session service answered 500"), {
          config: { headers: { Authorization: "Bearer session-token" } },
        });
      },
      "session-token",
    );

    expect(line).toMatch(
      /^error \[Arkveil\] permissionPoint error: Error: the session service answered 500\n +at /,
    );
    expect(others).toEqual([]);
  });

  it("writes nothing for a denial by policy", async () => {
    expect(
      await consoleOf(async () => json({ granted: false, mode: "NORMAL" })),
    ).toEqual([]);
  });
});
