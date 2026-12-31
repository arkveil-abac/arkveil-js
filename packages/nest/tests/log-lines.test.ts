import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenException, Logger } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Arkveil } from "arkveil";
// Built output, like guard-di.test.ts.
import { PermissionPoint, PermissionPointGuard } from "../dist/index.js";

class InvoicesController {
  @PermissionPoint("invoices:edit")
  edit() {}
}

function httpContext() {
  return {
    getType: () => "http",
    getHandler: () => InvoicesController.prototype.edit,
    getClass: () => InvoicesController,
    switchToHttp: () => ({ getRequest: () => ({}) }),
  } as any;
}

const json = (body: unknown, status = 200, statusText = "") =>
  new Response(JSON.stringify(body), { status, statusText });

const API_KEY = "test-key";
// Every argument given to a logger, checked for the key after each test.
const leaks: string[] = [];

async function linesFor(
  respond: () => Promise<Response>,
  apiKey = API_KEY,
  secret = API_KEY,
) {
  vi.stubGlobal("fetch", vi.fn(respond));
  const lines: string[] = [];
  const record =
    (level: string) =>
    (...args: unknown[]) => {
      for (const arg of args) {
        if (String(arg).includes(secret)) leaks.push(String(arg));
      }
      lines.push(`${level} ${args.map(String).join(" ")}`);
    };
  const arkveil = new Arkveil({
    serviceUrl: "http://localhost:8080",
    apiKey,
    retryAttempts: 1,
    logger: {
      log: record("log"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    },
  });
  vi.spyOn(Logger.prototype, "warn").mockImplementation((...args: any[]) => {
    record("warn")(...args);
  });
  vi.spyOn(Logger.prototype, "error").mockImplementation((...args: any[]) => {
    record("error")(...args);
  });
  const guard = new PermissionPointGuard(new Reflector(), arkveil);

  await expect(guard.canActivate(httpContext())).rejects.toBeInstanceOf(
    ForbiddenException,
  );
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  const found = leaks.splice(0);
  expect(found).toEqual([]);
});

describe("PermissionPointGuard: the key in the text of a denial (built output)", () => {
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

describe("PermissionPointGuard: three causes, three sets of lines (built output)", () => {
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

  it.each([
    ["granted that is no boolean", '{"granted":"false","mode":"NORMAL"}'],
    ["an empty object", "{}"],
    ["an HTML page", "<html><body>Sign in to continue</body></html>"],
  ])("a 200 with %s: no grant, E8 once", async (_label, body) => {
    expect(
      await linesFor(async () => new Response(body, { status: 200 })),
    ).toEqual([
      "error [Arkveil] Permission check for action invoices:edit failed. The server answered 200, but not with a permission decision. Check serviceUrl.",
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
        json({ granted: false, mode: "MIRROR_EMPTY" }),
      ),
    ).toEqual([
      'warn [Arkveil] Permission check for action invoices:edit served in degraded mode "MIRROR_EMPTY".',
      "warn [Arkveil] Access denied to action invoices:edit in mode MIRROR_EMPTY. The server either evaluated the policies it last received or denied without evaluating them.",
    ]);
  });
});

const NUMBER = "5b0e6a52-8d0e-4f0b-9a3e-2b1c7d9e4f10";

describe("PermissionPointGuard: the number of the decision in the line of a denial (built output)", () => {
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
