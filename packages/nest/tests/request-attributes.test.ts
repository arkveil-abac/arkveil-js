import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Arkveil } from "arkveil";
// Built output, like guard-di.test.ts: the decorator and the guard ship bundled.
import {
  PermissionPoint,
  PermissionPointGuard,
  createPermissionPoint,
} from "../dist/index.js";

// The guard hands over the stack of an error. Its first line is the error.
function lineOf(level: string, args: unknown[]) {
  return `${level} ${args.map((arg) => String(arg).split("\n    at ")[0]).join(" ")}`;
}

function httpContext(
  controller: new () => object,
  method: string,
  request: unknown,
) {
  return {
    getType: () => "http",
    getHandler: () => (controller.prototype as any)[method],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as any;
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

function guard() {
  const arkveil = new Arkveil({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
    getUserAttributes: (req: any) => req.user,
  });
  return new PermissionPointGuard(new Reflector(), arkveil);
}

const req = { user: { id: "u-42" }, params: { id: "inv-1" } };

const fromParams = (r: any) => ({ invoiceId: r.params.id });
const fromClass = (_r: any) => ({ invoiceId: "from-the-class" });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  ["PermissionPoint", PermissionPoint],
  ["createPermissionPoint()", createPermissionPoint<string>()],
] as const)("%s with a request extractor", (_name, Point) => {
  it("takes the code and the extractor of the class", async () => {
    @Point("invoices:edit", { request: fromParams })
    class Controller {
      edit() {}
    }
    const { bodies } = captureBodies();

    await expect(
      guard().canActivate(httpContext(Controller, "edit", req)),
    ).resolves.toBe(true);

    expect(bodies).toEqual([
      {
        actionCode: "invoices:edit",
        user: { id: "u-42" },
        context: {},
        request: { invoiceId: "inv-1" },
      },
    ]);
  });

  it("takes the code and the extractor of the method", async () => {
    class Controller {
      @Point("invoices:edit", { request: fromParams })
      edit() {}
    }
    const { bodies } = captureBodies();

    await guard().canActivate(httpContext(Controller, "edit", req));

    expect(bodies).toHaveLength(1);
    expect(bodies[0].actionCode).toBe("invoices:edit");
    expect(bodies[0].request).toEqual({ invoiceId: "inv-1" });
  });

  it("takes the method's extractor when both have one", async () => {
    @Point("invoices:view", { request: fromClass })
    class Controller {
      @Point("invoices:edit", { request: fromParams })
      edit() {}
    }
    const { bodies } = captureBodies();

    await guard().canActivate(httpContext(Controller, "edit", req));

    expect(bodies).toHaveLength(1);
    expect(bodies[0].actionCode).toBe("invoices:edit");
    expect(bodies[0].request).toEqual({ invoiceId: "inv-1" });
  });

  it("never takes the class's extractor for a method without one", async () => {
    @Point("invoices:view", { request: fromClass })
    class Controller {
      @Point("invoices:edit")
      edit() {}
    }
    const { bodies } = captureBodies();

    await guard().canActivate(httpContext(Controller, "edit", req));

    expect(bodies).toHaveLength(1);
    expect(bodies[0].actionCode).toBe("invoices:edit");
    expect("request" in bodies[0]).toBe(false);
  });

  it.each([
    [
      "an Error",
      () => new Error("inner"),
      false,
      ["error [Arkveil] Permission check error: Error: inner"],
    ],
    ["a ForbiddenException", () => new ForbiddenException("inner"), true, []],
    [
      "an UnauthorizedException",
      () => new UnauthorizedException("inner"),
      true,
      [],
    ],
  ])(
    "an extractor that throws %s",
    async (_label, make, rethrown, expectedLines) => {
      const lines: string[] = [];
      for (const level of ["warn", "error"] as const) {
        vi.spyOn(Logger.prototype, level).mockImplementation(
          (...args: any[]) => {
            lines.push(lineOf(level, args));
          },
        );
      }
      const thrown = make();
      class Controller {
        @Point("invoices:edit", {
          request: () => {
            throw thrown;
          },
        })
        edit() {}
      }
      const { fetchMock } = captureBodies();

      const outcome = guard().canActivate(httpContext(Controller, "edit", req));

      if (rethrown) {
        await expect(outcome).rejects.toBe(thrown);
      } else {
        await expect(outcome).rejects.toBeInstanceOf(ForbiddenException);
        await expect(outcome).rejects.toThrowError(
          "Permission check failed. Access denied.",
        );
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lines).toEqual(expectedLines);
    },
  );

  it("denies a refused extractor without calling the server", async () => {
    const lines: string[] = [];
    for (const level of ["warn", "error"] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: any[]) => {
        lines.push(lineOf(level, args));
      });
    }
    class Controller {
      @Point("invoices:edit", { request: () => [] as any })
      edit() {}
    }
    const { fetchMock } = captureBodies();

    const outcome = guard().canActivate(httpContext(Controller, "edit", req));

    await expect(outcome).rejects.toBeInstanceOf(ForbiddenException);
    await expect(outcome).rejects.toThrowError(
      "Permission check failed. Access denied.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lines).toEqual([
      "error [Arkveil] Permission check error: Error: The request extractor for action invoices:edit returned an array. Return a plain object of attributes.",
    ]);
  });
});

describe("the attributes of the user and of the context", () => {
  function nestLines() {
    const lines: string[] = [];
    for (const level of ["warn", "error"] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: any[]) => {
        lines.push(lineOf(level, args));
      });
    }
    return lines;
  }

  // Grants when the attribute is missing.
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

  class User {
    id: string;

    constructor() {
      this.id = "u-1";
    }

    toJSON() {
      return { id: this.id, suspended: true };
    }
  }

  class Controller {
    @PermissionPoint("invoices:edit")
    edit() {}
  }

  it("sends a user model from getUserAttributes as its JSON form", async () => {
    const lines = nestLines();
    const fetchMock = grantUnlessSuspended();
    const arkveil = new Arkveil({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      getUserAttributes: () => new User(),
    });

    const outcome = new PermissionPointGuard(
      new Reflector(),
      arkveil,
    ).canActivate(httpContext(Controller, "edit", req));

    await expect(outcome).rejects.toBeInstanceOf(ForbiddenException);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).user).toEqual({
      id: "u-1",
      suspended: true,
    });
    expect(lines).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit by policy.",
    ]);
  });

  it("refuses an invalid Date as the whole result of getUserAttributes", async () => {
    const lines = nestLines();
    const fetchMock = grantUnlessSuspended();
    const arkveil = new Arkveil({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      logger: {
        log: () => {},
        info: () => {},
        warn: (...args: unknown[]) => lines.push(`warn ${args.join(" ")}`),
        error: (...args: unknown[]) => lines.push(`error ${args.join(" ")}`),
      },
      getUserAttributes: () => new Date("not a date") as any,
    });

    const outcome = new PermissionPointGuard(
      new Reflector(),
      arkveil,
    ).canActivate(httpContext(Controller, "edit", req));

    await expect(outcome).rejects.toBeInstanceOf(ForbiddenException);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lines).toEqual([
      "error [Arkveil] Permission check for action invoices:edit was not sent. user is an object of type Date. It does not serialize to a JSON object. Pass a plain object of attributes.",
      "warn [Arkveil] Access denied to action invoices:edit because the permission check did not complete (mode UNAVAILABLE). No policy decision was available.",
    ]);
  });

  it("sends a session model whose toJSON reads an iterator whole, calling toJSON once", async () => {
    const lines = nestLines();
    const fetchMock = grantUnlessSuspended();
    const calls = { toJSON: 0 };
    class Session {
      flags = new Map([["suspended", true]]).entries();

      toJSON() {
        calls.toJSON++;
        return { id: "u-1", ...Object.fromEntries(this.flags) };
      }
    }
    const arkveil = new Arkveil({
      serviceUrl: "http://api.test",
      apiKey: "test-key",
      retryAttempts: 1,
      getUserAttributes: () => new Session(),
    });

    const outcome = new PermissionPointGuard(
      new Reflector(),
      arkveil,
    ).canActivate(httpContext(Controller, "edit", req));

    await expect(outcome).rejects.toBeInstanceOf(ForbiddenException);
    expect(calls.toJSON).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).user).toEqual({
      id: "u-1",
      suspended: true,
    });
    expect(lines).toEqual([
      "warn [Arkveil] Access denied to action invoices:edit by policy.",
    ]);
  });

  it.each([
    ["getUserAttributes", "user"],
    ["getContextAttributes", "context"],
  ] as const)(
    "refuses a Map from %s before it is copied",
    async (option, source) => {
      const lines: string[] = [];
      for (const level of ["warn", "error"] as const) {
        vi.spyOn(Logger.prototype, level).mockImplementation(
          (...args: any[]) => {
            lines.push(lineOf(level, args));
          },
        );
      }
      // Grants when the attribute is missing.
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        const granted =
          JSON.parse(String(init.body))[source].suspended === undefined;
        return new Response(JSON.stringify({ granted, mode: "NORMAL" }), {
          status: 200,
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      class Controller {
        @PermissionPoint("invoices:edit")
        edit() {}
      }
      const arkveil = new Arkveil({
        serviceUrl: "http://api.test",
        apiKey: "test-key",
        retryAttempts: 1,
        [option]: () => new Map([["suspended", true]]),
      });

      const outcome = new PermissionPointGuard(
        new Reflector(),
        arkveil,
      ).canActivate(httpContext(Controller, "edit", req));

      await expect(outcome).rejects.toBeInstanceOf(ForbiddenException);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lines).toEqual([
        `error [Arkveil] Permission check error: Error: The ${option} extractor for action invoices:edit returned a Map. Return a plain object of attributes.`,
      ]);
    },
  );
});
