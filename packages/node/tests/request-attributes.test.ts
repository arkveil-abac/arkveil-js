import { describe, it, expect, vi, afterEach } from "vitest";
import { ArkveilNodeClient } from "../src/client";

type Logger = NonNullable<
  ConstructorParameters<typeof ArkveilNodeClient>[0]["logger"]
>;

function makeLogger(): Logger {
  return { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function linesLogger() {
  const lines: string[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      lines.push(`${level} ${args.map(String).join(" ")}`);
  const logger: Logger = {
    log: record("log"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
  return { lines, logger };
}

function captureBodies() {
  const bodies: any[] = [];
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ granted: true, mode: "NORMAL" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { bodies, fetchMock };
}

function expressResponse() {
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  return res;
}

function makeClient(logger: Logger = makeLogger()) {
  return new ArkveilNodeClient({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
    logger,
    getUserAttributes: (req) => req.user,
  });
}

const req = { user: { id: "u-42" }, params: { id: "inv-1" } };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("permissionPoint with a request extractor", () => {
  it("sends the attributes the extractor returns", async () => {
    const { bodies } = captureBodies();
    const next = vi.fn();

    await makeClient().permissionPoint("invoices:edit", {
      request: (r) => ({ invoiceId: r.params.id }),
    })(req, expressResponse(), next);

    expect(bodies).toEqual([
      {
        actionCode: "invoices:edit",
        user: { id: "u-42" },
        context: {},
        request: { invoiceId: "inv-1" },
      },
    ]);
    expect(next).toHaveBeenCalledOnce();
  });

  it("sends no request without the option", async () => {
    const { bodies } = captureBodies();

    await makeClient().permissionPoint("invoices:edit")(
      req,
      expressResponse(),
      vi.fn(),
    );

    expect(bodies).toHaveLength(1);
    expect("request" in bodies[0]).toBe(false);
  });

  it.each([
    [
      "undefined",
      () => undefined,
      "The request extractor for action invoices:edit returned undefined. Return a plain object of attributes.",
    ],
    [
      "an array",
      () => [],
      "The request extractor for action invoices:edit returned an array. Return a plain object of attributes.",
    ],
    [
      "a string",
      () => "inv-1",
      "The request extractor for action invoices:edit returned a string. Return a plain object of attributes.",
    ],
    [
      "an error",
      () => {
        throw new Error("no invoice id");
      },
      "no invoice id",
    ],
  ])(
    "denies an extractor that returns %s without calling the server or the handler",
    async (_label, extractor, message) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();
      const next = vi.fn();
      const res = expressResponse();

      const granted = await makeClient(logger).permissionPoint(
        "invoices:edit",
        { request: extractor as any },
      )(req, res, next);

      expect(granted).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(lines).toEqual([
        `error [Arkveil] permissionPoint error: Error: ${message}`,
      ]);
    },
  );

  it.each([
    [
      "a number that is NaN",
      (r: any) => ({ discount: Number(r.query.discount) }),
      'The attribute "discount" is NaN. JSON would send null for it. Pass a finite number.',
    ],
    [
      "a Map",
      (r: any) => ({ filters: new Map(Object.entries(r.query)) }),
      'The attribute "filters" is of type Map, and JSON would send {} for it. Pass a plain object or an array instead.',
    ],
    [
      "URLSearchParams",
      (r: any) => ({ filters: new URLSearchParams(r.query) }),
      'The attribute "filters" is of type URLSearchParams, and JSON would send {} for it. Pass a plain object or an array instead.',
    ],
    [
      "a Date as the whole request",
      () => new Date(0),
      "request does not serialize to a JSON object. Pass a plain object of attributes.",
    ],
  ])(
    "denies an extractor whose attributes hold %s without calling the server",
    async (_label, extractor, refusal) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();
      const next = vi.fn();
      const res = expressResponse();

      const granted = await makeClient(logger).permissionPoint(
        "invoices:edit",
        { request: extractor as any },
      )({ ...req, query: { discount: "ten" } }, res, next);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(granted).toBe(false);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(lines).toEqual([
        `error [Arkveil] Permission check for action invoices:edit was not sent. ${refusal}`,
        "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
      ]);
    },
  );

  it("hands the refusal to a custom onDenied without a reason", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();
    const onDenied = vi.fn();
    const next = vi.fn();
    const client = new ArkveilNodeClient({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      logger,
      onDenied,
    });
    const res = expressResponse();

    const granted = await client.permissionPoint("invoices:edit", {
      request: () => null as any,
    })(req, res, next);

    expect(granted).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(onDenied).toHaveBeenCalledOnce();
    expect(onDenied).toHaveBeenCalledWith(req, res, undefined);
    expect(lines).toEqual([
      "error [Arkveil] permissionPoint error: Error: The request extractor for action invoices:edit returned null. Return a plain object of attributes.",
    ]);
  });
});

describe("the attributes of the user and of the context", () => {
  // The stub grants when the attribute is missing, as the rule
  // `user.suspended is null or user.suspended = false` would.
  function grantUnlessSuspended(source: "user" | "context") {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const granted = body[source].suspended === undefined;
      return new Response(JSON.stringify({ granted, mode: "NORMAL" }), {
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it.each([
    ["getUserAttributes", "user"],
    ["getContextAttributes", "context"],
  ] as const)(
    "refuses a Map from %s before it is copied",
    async (option, source) => {
      const fetchMock = grantUnlessSuspended(source);
      const { lines, logger } = linesLogger();
      const next = vi.fn();
      const res = expressResponse();
      const client = new ArkveilNodeClient({
        serviceUrl: "http://api.test",
        apiKey: "test-key",
        retryAttempts: 1,
        logger,
        [option]: () => new Map([["suspended", true]]),
      });

      const granted = await client.permissionPoint("invoices:edit")(
        req,
        res,
        next,
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(granted).toBe(false);
      expect(next).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `error [Arkveil] permissionPoint error: Error: The ${option} extractor for action invoices:edit returned a Map. Return a plain object of attributes.`,
      ]);
    },
  );

  class User {
    id: string;

    constructor() {
      this.id = "u-1";
    }

    toJSON() {
      return { id: this.id, suspended: true };
    }
  }

  it("sends a user model from getUserAttributes as its JSON form", async () => {
    const fetchMock = grantUnlessSuspended("user");
    const next = vi.fn();
    const client = new ArkveilNodeClient({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      getUserAttributes: () => new User(),
    });

    const granted = await client.permissionPoint("invoices:edit")(
      req,
      expressResponse(),
      next,
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).user).toEqual({
      id: "u-1",
      suspended: true,
    });
    expect(granted).toBe(false);
    expect(next).not.toHaveBeenCalled();
  });

  it("refuses an invalid Date as the whole result of getUserAttributes", async () => {
    const fetchMock = grantUnlessSuspended("user");
    const { lines, logger } = linesLogger();
    const next = vi.fn();
    const client = new ArkveilNodeClient({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      logger,
      getUserAttributes: () => new Date("not a date") as any,
    });

    const granted = await client.permissionPoint("invoices:edit")(
      req,
      expressResponse(),
      next,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(granted).toBe(false);
    expect(next).not.toHaveBeenCalled();
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit was not sent. user is an object of type Date. It does not serialize to a JSON object. Pass a plain object of attributes.",
      "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
    ]);
  });

  it("sends a session model whose toJSON reads an iterator whole, calling toJSON once", async () => {
    const fetchMock = grantUnlessSuspended("user");
    const calls = { toJSON: 0 };
    class Session {
      flags = new Map([["suspended", true]]).entries();

      toJSON() {
        calls.toJSON++;
        return { id: "u-1", ...Object.fromEntries(this.flags) };
      }
    }
    const next = vi.fn();
    const client = new ArkveilNodeClient({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      getUserAttributes: () => new Session(),
    });

    const granted = await client.permissionPoint("invoices:edit")(
      req,
      expressResponse(),
      next,
    );

    expect(calls.toJSON).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).user).toEqual({
      id: "u-1",
      suspended: true,
    });
    expect(granted).toBe(false);
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ["getUserAttributes", "undefined", undefined],
    ["getUserAttributes", "null", null],
    ["getContextAttributes", "undefined", undefined],
    ["getContextAttributes", "null", null],
  ] as const)(
    "keeps %s returning %s as no attributes",
    async (option, _label, value) => {
      const { bodies } = captureBodies();
      const next = vi.fn();
      const client = new ArkveilNodeClient({
        serviceUrl: "http://api.test",
        apiKey: "test-key",
        retryAttempts: 1,
        [option]: () => value,
      });

      await client.permissionPoint("invoices:edit")(
        req,
        expressResponse(),
        next,
      );

      expect(bodies).toEqual([
        { actionCode: "invoices:edit", user: {}, context: {} },
      ]);
      expect(next).toHaveBeenCalledOnce();
    },
  );
});
