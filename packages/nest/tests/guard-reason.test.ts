import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForbiddenException, Logger } from "@nestjs/common";
// Built output, like guard-di.test.ts: the guard ships bundled, so its logging
// is asserted on what the package actually publishes.
import { PermissionPointGuard } from "../dist/index.js";

function httpContext(request: unknown) {
  return {
    getType: () => "http",
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => request }),
  } as any;
}

function guardWith(response: Record<string, unknown>) {
  const reflector = {
    getAllAndOverride: () => ({ code: "orders:read" }),
  } as any;
  const arkveil = {
    buildPermissionRequest: vi.fn(async () => ({
      actionCode: "orders:read",
      user: {},
      context: {},
    })),
    checkPermission: vi.fn(async () => response),
  } as any;
  return new PermissionPointGuard(reflector, arkveil);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PermissionPointGuard — denial reasons (built output)", () => {
  it("logs a reasoned denial distinctly and still throws 403", async () => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    const guard = guardWith({
      granted: false,
      reason: "DATASOURCE_UNRESOLVED",
      mode: "NORMAL",
    });

    await expect(guard.canActivate(httpContext({}))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "Access denied to action orders:read with reason DATASOURCE_UNRESOLVED",
      ),
    );
  });

  it("logs a plain policy deny without a reason", async () => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    const guard = guardWith({ granted: false, mode: "NORMAL" });

    await expect(guard.canActivate(httpContext({}))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(warn).toHaveBeenCalledWith(
      "[Arkveil] Access denied to action orders:read by policy.",
    );
  });

  it("logs a denial in a mode other than NORMAL and still throws 403", async () => {
    const warn = vi
      .spyOn(Logger.prototype, "warn")
      .mockImplementation(() => {});
    const error = vi
      .spyOn(Logger.prototype, "error")
      .mockImplementation(() => {});
    const guard = guardWith({ granted: false, mode: "MIRROR_STALE" });

    await expect(guard.canActivate(httpContext({}))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(warn).toHaveBeenCalledWith(
      "[Arkveil] Access denied to action orders:read in mode MIRROR_STALE. The server either evaluated the policies it last received or denied without evaluating them.",
    );
    expect(error).not.toHaveBeenCalled();
  });

  it("lets a grant through", async () => {
    const guard = guardWith({ granted: true, mode: "NORMAL" });

    await expect(guard.canActivate(httpContext({}))).resolves.toBe(true);
  });

  it("lets nothing through but granted === true", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const guard = guardWith({ granted: "true", mode: "NORMAL" });

    await expect(guard.canActivate(httpContext({}))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
