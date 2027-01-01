import { describe, it, expect, vi, afterEach } from "vitest";
import { Arkveil } from "../src/arkveil";
import type { Logger } from "../src/types/logger";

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

const notSent =
  "error [Arkveil] Permission check for action invoices:edit was not sent.";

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

function makeClient(logger: Logger = makeLogger()) {
  return new Arkveil({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
    logger,
    getUserAttributes: (req: any) => req.user,
  });
}

const req = { user: { id: "u-42" }, params: { id: "inv-1" } };

class InvoiceAttributes {
  invoiceId = "inv-1";
  amount = 120;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("buildPermissionRequest with a request extractor", () => {
  it("puts the extractor's object into request", async () => {
    const built = await makeClient().buildPermissionRequest(
      "invoices:edit",
      req,
      {
        request: (r) => ({ invoiceId: r.params.id }),
      },
    );

    expect(built).toEqual({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: { invoiceId: "inv-1" },
    });
  });

  it("awaits an async extractor", async () => {
    const built = await makeClient().buildPermissionRequest(
      "invoices:edit",
      req,
      {
        request: async (r) => ({ invoiceId: r.params.id }),
      },
    );

    expect(built.request).toEqual({ invoiceId: "inv-1" });
  });

  it("builds today's body when no options are given", async () => {
    const built = await makeClient().buildPermissionRequest(
      "invoices:edit",
      req,
    );

    expect(built).toEqual({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
    });
    expect("request" in built).toBe(false);
  });

  it("builds today's body when the options carry no extractor", async () => {
    const built = await makeClient().buildPermissionRequest(
      "invoices:edit",
      req,
      {},
    );

    expect("request" in built).toBe(false);
  });
});

describe("table R through an extractor", () => {
  it.each([
    ["a plain object", { invoiceId: "inv-1" }, { invoiceId: "inv-1" }],
    ["an empty object", {}, {}],
    [
      "a class instance",
      new InvoiceAttributes(),
      { invoiceId: "inv-1", amount: 120 },
    ],
    ["an object with an undefined attribute", { discount: undefined }, {}],
  ])("sends %s as request", async (_label, value, wire) => {
    const { bodies } = captureBodies();
    const client = makeClient();

    const built = await client.buildPermissionRequest("invoices:edit", req, {
      request: () => value,
    });
    await client.checkPermission(built);

    expect(bodies).toHaveLength(1);
    expect(bodies[0].request).toEqual(wire);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an array", [{ invoiceId: "inv-1" }]],
    ["a function", () => ({ invoiceId: "inv-1" })],
    ["a string", "inv-1"],
    ["a number", 42],
    ["a boolean", true],
  ])("refuses an extractor that returns %s", async (label, value) => {
    await expect(
      makeClient().buildPermissionRequest("invoices:edit", req, {
        request: () => value as any,
      }),
    ).rejects.toThrowError(
      `The request extractor for action invoices:edit returned ${label}. Return a plain object of attributes.`,
    );
  });

  it("refuses what an async extractor resolves to, not the promise", async () => {
    await expect(
      makeClient().buildPermissionRequest("invoices:edit", req, {
        request: async () => [] as any,
      }),
    ).rejects.toThrowError(
      "The request extractor for action invoices:edit returned an array. Return a plain object of attributes.",
    );
  });

  it("passes on the error of an extractor that throws, as thrown", async () => {
    const thrown = new Error("no invoice id in the path");

    await expect(
      makeClient().buildPermissionRequest("invoices:edit", req, {
        request: () => {
          throw thrown;
        },
      }),
    ).rejects.toBe(thrown);
  });

  it("passes on the rejection of an extractor that rejects, as thrown", async () => {
    const thrown = new Error("lookup failed");

    await expect(
      makeClient().buildPermissionRequest("invoices:edit", req, {
        request: async () => {
          throw thrown;
        },
      }),
    ).rejects.toBe(thrown);
  });
});

describe("table R on a direct checkPermission", () => {
  it("sends a given request object", async () => {
    const { bodies } = captureBodies();

    await makeClient().checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: { invoiceId: "inv-1" },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: { invoiceId: "inv-1" },
    });
  });

  it("sends a call without request as today", async () => {
    const { bodies } = captureBodies();

    await makeClient().checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
    });
  });

  it.each([
    ["an array", []],
    ["undefined", undefined],
    ["null", null],
    ["a function", () => ({})],
    ["a string", "inv-1"],
    ["a number", 42],
    ["a promise", Promise.resolve({ invoiceId: "inv-1" })],
  ])("refuses %s without calling the server", async (label, value) => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: value as any,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} request is ${label}. Pass a plain object of attributes.`,
    ]);
  });
});

describe("then", () => {
  it("sends a data property named then that is no function as an ordinary attribute", async () => {
    const { bodies } = captureBodies();

    await makeClient().checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: { then: "ship", invoiceId: "inv-1" },
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].request).toEqual({ then: "ship", invoiceId: "inv-1" });
  });

  it.each([
    ["already rejected", () => Promise.reject(new Error("unawaited"))],
    [
      "rejecting later",
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("unawaited")), 5),
        ),
    ],
  ])(
    "observes a refused promise that is %s, so that no rejection goes unhandled",
    async (_label, make) => {
      const { fetchMock } = captureBodies();
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", listener);
      try {
        const result = await makeClient().checkPermission({
          actionCode: "invoices:edit",
          user: { id: "u-42" },
          context: {},
          request: make() as any,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", listener);
      }
    },
  );
});

describe("what is sent is what was given, or nothing is sent", () => {
  const nonFinite = (key: string, value: string) =>
    `${notSent} The attribute "${key}" is ${value}. JSON would send null for it. Pass a finite number.`;
  const container = (key: string, kind: string) =>
    `${notSent} The attribute "${key}" is of type ${kind}, and JSON would send {} for it. Pass a plain object or an array instead.`;
  const notAnObject = `${notSent} request does not serialize to a JSON object. Pass a plain object of attributes.`;

  it.each([
    [
      "NaN in request",
      { request: { discount: NaN } },
      nonFinite("discount", "NaN"),
    ],
    [
      "Infinity in user",
      { user: { id: "u-42", limit: Infinity } },
      nonFinite("limit", "Infinity"),
    ],
    [
      "-Infinity deep in context",
      { context: { geo: { lat: -Infinity } } },
      nonFinite("lat", "-Infinity"),
    ],
    [
      "a Map in request",
      { request: { filters: new Map([["status", "open"]]) } },
      container("filters", "Map"),
    ],
    [
      "a Set in context",
      { context: { tags: new Set(["eu"]) } },
      container("tags", "Set"),
    ],
    [
      "a Map in an array in user",
      { user: { id: "u-42", grants: [new Map()] } },
      container("0", "Map"),
    ],
    [
      "URLSearchParams in request",
      { request: { filters: new URLSearchParams("status=open") } },
      container("filters", "URLSearchParams"),
    ],
    [
      "an Error in context",
      { context: { lastError: new Error("timeout") } },
      container("lastError", "Error"),
    ],
    [
      "a RegExp in user",
      { user: { id: "u-42", pattern: /inv-.*/ } },
      container("pattern", "RegExp"),
    ],
    [
      "an invalid Date in request",
      { request: { issuedAt: new Date("not a date") } },
      `${notSent} The attribute "issuedAt" is an invalid date. JSON would send null for it. Pass a valid date or leave the attribute out.`,
    ],
    [
      "a key with a line break",
      { request: { "dis\ncount": NaN } },
      `${notSent} The attribute "dis\\ncount" is NaN. JSON would send null for it. Pass a finite number.`,
    ],
    [
      "a request whose toJSON gives null",
      { request: { toJSON: () => null } },
      notAnObject,
    ],
    [
      "a request whose toJSON gives an array",
      { request: { toJSON: () => ["inv-1"] } },
      notAnObject,
    ],
    ["a Date as the whole request", { request: new Date(0) }, notAnObject],
    [
      "a boxed string as the whole request",
      { request: new String("inv-1") },
      notAnObject,
    ],
    [
      "a boxed number as the whole request",
      { request: new Number(42) },
      notAnObject,
    ],
  ])("refuses %s without calling the server", async (_label, part, line) => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      ...(part as object),
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([line]);
  });

  it.each([
    ["a Map", new Map([["invoiceId", "inv-1"]])],
    ["a Set", new Set(["inv-1"])],
  ])("refuses %s as the whole request with E4", async (label, value) => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: value as any,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} request is ${label}. Pass a plain object of attributes.`,
    ]);
  });

  it.each([
    ["already rejected", () => Promise.reject(new Error("unawaited"))],
    [
      "rejecting later",
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("unawaited")), 5),
        ),
    ],
    ["resolved", () => Promise.resolve(10)],
  ])(
    "refuses an attribute that is a promise %s and observes it",
    async (_label, make) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", listener);
      try {
        const result = await makeClient(logger).checkPermission({
          actionCode: "invoices:edit",
          user: { id: "u-42" },
          context: {},
          request: { invoiceId: "inv-1", discount: make() },
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(fetchMock).not.toHaveBeenCalled();
        expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
        expect(lines).toEqual([
          `${notSent} The attribute "discount" is a promise. Await it before you pass it.`,
        ]);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", listener);
      }
    },
  );

  it.each([
    [
      "NaN and then a rejected promise",
      () => ({ discount: NaN, region: Promise.reject(new Error("unawaited")) }),
      `${notSent} The attribute "discount" is NaN. JSON would send null for it. Pass a finite number.`,
    ],
    [
      "two rejected promises",
      () => ({
        discount: Promise.reject(new Error("unawaited")),
        region: Promise.reject(new Error("unawaited")),
      }),
      `${notSent} The attribute "discount" is a promise. Await it before you pass it.`,
    ],
  ])(
    "observes every promise of a request with %s, and logs one line",
    async (_label, make, line) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", listener);
      try {
        const result = await makeClient(logger).checkPermission({
          actionCode: "invoices:edit",
          user: { id: "u-42" },
          context: {},
          request: make(),
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(fetchMock).not.toHaveBeenCalled();
        expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
        expect(lines).toEqual([line]);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", listener);
      }
    },
  );

  it("escapes U+2028 and U+2029 in the name of an attribute", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: { "dis\u2028count\u2029": NaN },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} The attribute "dis\\u2028count\\u2029" is NaN. JSON would send null for it. Pass a finite number.`,
    ]);
  });

  it("refuses URLSearchParams as the whole request with E4", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: new URLSearchParams("invoiceId=inv-1") as any,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} request is an object of type URLSearchParams. Pass a plain object of attributes.`,
    ]);
  });

  it("refuses an extractor that returns URLSearchParams with E5", async () => {
    await expect(
      makeClient().buildPermissionRequest("invoices:edit", req, {
        request: () => new URLSearchParams("invoiceId=inv-1") as any,
      }),
    ).rejects.toThrowError(
      "The request extractor for action invoices:edit returned an object of type URLSearchParams. Return a plain object of attributes.",
    );
  });

  it("sends a class instance with data, a value with its own toJSON and a boxed number as JSON gives them", async () => {
    const { bodies } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: {
        invoice: new InvoiceAttributes(),
        amount: { toJSON: () => 120 },
        count: new Number(3),
      },
    });

    expect(result).toEqual({ granted: true, mode: "NORMAL" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].request).toEqual({
      invoice: { invoiceId: "inv-1", amount: 120 },
      amount: 120,
      count: 3,
    });
    expect(lines).toEqual([]);
  });

  it("refuses an extractor that returns a Map with E5", async () => {
    await expect(
      makeClient().buildPermissionRequest("invoices:edit", req, {
        request: () => new Map() as any,
      }),
    ).rejects.toThrowError(
      "The request extractor for action invoices:edit returned a Map. Return a plain object of attributes.",
    );
  });

  it("sends a Date attribute as its string and leaves an undefined attribute out", async () => {
    const { bodies } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: {},
      request: { issuedAt: new Date(0), discount: undefined },
    });

    expect(result).toEqual({ granted: true, mode: "NORMAL" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].request).toEqual({
      issuedAt: "1970-01-01T00:00:00.000Z",
    });
    expect(lines).toEqual([]);
  });
});

describe("the data calls send the same attributes, so they get the same check", () => {
  const dataCalls = [
    [
      "a read condition",
      "Read condition",
      (arkveil: Arkveil, user: any, context: any) =>
        arkveil.buildReadCondition({
          datasetCode: "billing.public.invoices",
          user,
          context,
        }),
      { readCondition: "FALSE", mode: "UNAVAILABLE" },
    ],
    [
      "write checks",
      "Write checks",
      (arkveil: Arkveil, user: any, context: any) =>
        arkveil.buildWriteChecks({
          datasetCode: "billing.public.invoices",
          user,
          context,
          operation: "UPDATE",
          ids: ["inv-1"],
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
      (arkveil: Arkveil, user: any, context: any) =>
        arkveil.buildTouchCondition({
          datasetCode: "billing.public.invoices",
          user,
          context,
          operation: "DELETE",
        }),
      { touchCondition: "FALSE", mode: "UNAVAILABLE" },
    ],
    [
      "write templates",
      "Write templates",
      (arkveil: Arkveil, user: any, context: any) =>
        arkveil.buildWriteTemplates({
          datasetCode: "billing.public.invoices",
          user,
          context,
          operations: ["DELETE"],
        }),
      { delete: { touchSql: "SELECT FALSE" }, mode: "UNAVAILABLE" },
    ],
  ] as const;

  it.each(dataCalls)(
    "refuses NaN in the context of %s",
    async (_label, name, call, denied) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();

      const result = await call(
        makeClient(logger),
        { id: "u-42" },
        { region: NaN },
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${name} request for dataset billing.public.invoices was not sent. The attribute "region" is NaN. JSON would send null for it. Pass a finite number.`,
      ]);
    },
  );

  it.each(dataCalls)(
    "refuses a Set in the user of %s",
    async (_label, name, call, denied) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();

      const result = await call(
        makeClient(logger),
        { id: "u-42", roles: new Set(["admin"]) },
        {},
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${name} request for dataset billing.public.invoices was not sent. The attribute "roles" is of type Set, and JSON would send {} for it. Pass a plain object or an array instead.`,
      ]);
    },
  );

  it.each(dataCalls)(
    "refuses a Map as the whole user of %s",
    async (_label, name, call, denied) => {
      const { fetchMock } = captureBodies();
      const { lines, logger } = linesLogger();

      const result = await call(
        makeClient(logger),
        new Map([["suspended", true]]),
        {},
      );

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result).toEqual(denied);
      expect(lines).toEqual([
        `error [Arkveil] ${name} request for dataset billing.public.invoices was not sent. user is a Map. Pass a plain object of attributes.`,
      ]);
    },
  );

  it("refuses a Date as the whole user of a direct permission check", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: new Date(0) as any,
      context: {},
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} user is an object of type Date. It does not serialize to a JSON object. Pass a plain object of attributes.`,
    ]);
  });

  it("refuses a Date as the whole user of a read condition", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).buildReadCondition({
      datasetCode: "billing.public.invoices",
      user: new Date(0) as any,
      context: {},
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ readCondition: "FALSE", mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      "error [Arkveil] Read condition request for dataset billing.public.invoices was not sent. user is an object of type Date. It does not serialize to a JSON object. Pass a plain object of attributes.",
    ]);
  });

  it("refuses null as the whole user of a direct permission check", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: null as any,
      context: {},
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} user is null. Pass a plain object of attributes.`,
    ]);
  });

  it("refuses a Map as the whole context of a direct permission check", async () => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();

    const result = await makeClient(logger).checkPermission({
      actionCode: "invoices:edit",
      user: { id: "u-42" },
      context: new Map([["region", "eu"]]) as any,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
    expect(lines).toEqual([
      `${notSent} context is a Map. Pass a plain object of attributes.`,
    ]);
  });
});

describe("a model's toJSON runs once, in the one serialization of the request", () => {
  // Grants when the user carries no suspended attribute.
  function grantUnlessSuspended() {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const granted =
        JSON.parse(String(init.body)).user.suspended === undefined;
      return new Response(JSON.stringify({ granted, mode: "NORMAL" }), {
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function sessionModel() {
    const calls = { toJSON: 0 };
    // Its toJSON reads an iterator, which a second call finds empty.
    class Session {
      flags = new Map([["suspended", true]]).entries();

      toJSON() {
        calls.toJSON++;
        return { id: "u-1", ...Object.fromEntries(this.flags) };
      }
    }
    return { calls, Session };
  }

  it("sends a session model from getUserAttributes whole, calling its toJSON once", async () => {
    const fetchMock = grantUnlessSuspended();
    const { calls, Session } = sessionModel();
    const client = new Arkveil({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      getUserAttributes: () => new Session(),
    });

    const result = await client.checkPermission(
      await client.buildPermissionRequest("invoices:edit", req),
    );

    expect(calls.toJSON).toBe(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).user).toEqual({
      id: "u-1",
      suspended: true,
    });
    expect(result.granted).toBe(false);
  });

  it("sends a session model given directly whole, calling its toJSON once", async () => {
    const fetchMock = grantUnlessSuspended();
    const { calls, Session } = sessionModel();

    const result = await makeClient().checkPermission({
      actionCode: "invoices:edit",
      user: new Session() as any,
      context: {},
    });

    expect(calls.toJSON).toBe(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).user).toEqual({
      id: "u-1",
      suspended: true,
    });
    expect(result.granted).toBe(false);
  });

  it.each([
    [
      "a permission check built from getUserAttributes",
      async (client: Arkveil, user: object) =>
        client.checkPermission(
          await client.buildPermissionRequest("invoices:edit", { user }),
        ),
    ],
    [
      "a direct permission check",
      (client: Arkveil, user: object) =>
        client.checkPermission({
          actionCode: "invoices:edit",
          user: user as any,
          context: {},
        }),
    ],
    [
      "a read condition",
      (client: Arkveil, user: object) =>
        client.buildReadCondition({
          datasetCode: "billing.public.invoices",
          user: user as any,
          context: {},
        }),
    ],
    [
      "write checks",
      (client: Arkveil, user: object) =>
        client.buildWriteChecks({
          datasetCode: "billing.public.invoices",
          user: user as any,
          context: {},
          operation: "DELETE",
          ids: ["inv-1"],
        }),
    ],
  ])("calls the toJSON of a model once for %s", async (_label, call) => {
    const { bodies } = captureBodies();
    const toJSON = vi.fn(() => ({ id: "u-1", role: "editor" }));
    class Profile {
      toJSON() {
        return toJSON();
      }
    }

    await call(makeClient(), new Profile());

    expect(toJSON).toHaveBeenCalledOnce();
    expect(bodies.map((body) => body.user)).toEqual([
      { id: "u-1", role: "editor" },
    ]);
  });
});

describe("a promise that toJSON gives", () => {
  class Rejecting {
    async toJSON() {
      throw new Error("rejected transform");
    }
  }

  it.each([
    [
      "NaN, then an attribute whose toJSON rejects",
      (client: Arkveil) =>
        client.checkPermission({
          actionCode: "invoices:edit",
          user: { id: "u-42" },
          context: {},
          request: { discount: NaN, profile: new Rejecting() },
        }),
      `${notSent} The attribute "discount" is NaN. JSON would send null for it. Pass a finite number.`,
    ],
    [
      "an attribute whose toJSON rejects",
      (client: Arkveil) =>
        client.checkPermission({
          actionCode: "invoices:edit",
          user: { id: "u-42" },
          context: {},
          request: { profile: new Rejecting() },
        }),
      `${notSent} The attribute "profile" has a toJSON that returns a promise. Make toJSON return the value itself.`,
    ],
    [
      "a whole direct user whose toJSON rejects",
      (client: Arkveil) =>
        client.checkPermission({
          actionCode: "invoices:edit",
          user: new Rejecting() as any,
          context: {},
        }),
      `${notSent} user has a toJSON that returns a promise. Make toJSON return the value itself.`,
    ],
    [
      "a whole user from getUserAttributes whose toJSON rejects",
      async (client: Arkveil) =>
        client.checkPermission(
          await client.buildPermissionRequest("invoices:edit", {
            user: new Rejecting(),
          }),
        ),
      `${notSent} user has a toJSON that returns a promise. Make toJSON return the value itself.`,
    ],
  ])("observes it with %s, and logs one line", async (_label, call, line) => {
    const { fetchMock } = captureBodies();
    const { lines, logger } = linesLogger();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const result = await call(makeClient(logger));
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(result).toEqual({ granted: false, mode: "UNAVAILABLE" });
      expect(lines).toEqual([line]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});
