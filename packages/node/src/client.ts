import {
  Arkveil,
  MODE_UNAVAILABLE,
  type ArkveilParams,
  type ArkveilCode,
  type ArkveilUser,
  type ArkveilContext,
  type PermissionCheckResponse,
  type PermissionPointOptions,
} from "arkveil";

export class ArkveilNodeClient<
  TCode extends string = ArkveilCode,
  TUser extends Record<string, any> = ArkveilUser,
  TContext extends Record<string, any> = ArkveilContext,
> extends Arkveil<TCode, TUser, TContext> {
  constructor(params: ArkveilParams<TUser, TContext>) {
    super(params);
  }

  /**
   * Node.js middleware that checks permissions before allowing access.
   * Works with Express and Node's `http` server.
   *
   * Usage:
   * app.post("/api/admin", arkveil.permissionPoint("content-service:article-delete"), handler)
   *
   * @param code - The permission code to check
   * @param options - `request`: an extractor of the request attributes the
   *   action's policies read
   * @returns Middleware function. It resolves to `true` when access is
   *   granted, after calling `next()`, and to `false` when access is denied,
   *   after the denial handler. Without `next`, run the protected code only on
   *   `true`. If the denial handler throws, the error goes to `next`; without
   *   `next`, the promise rejects. A thrown value that is no `Error` is
   *   wrapped in one first. A custom `onDenied` sends the response itself.
   */
  public permissionPoint(code: TCode, options?: PermissionPointOptions) {
    return async (req: any, res: any, next?: any): Promise<boolean> => {
      let result: PermissionCheckResponse | undefined;
      try {
        const permissionRequest = await this.buildPermissionRequest(
          code,
          req,
          options,
        );
        result = await this.checkPermission(permissionRequest);
      } catch (error) {
        this.logger?.error("[Arkveil] permissionPoint error:", error);
      }

      if (result?.granted === true) {
        next?.();
        return true;
      }

      if (result) {
        this.logger?.warn(deniedLine(code, result));
      }
      try {
        await this.handleDenied(req, res, next, undefined, result?.reason);
      } catch (error) {
        // Express reads next(undefined), next(null) and next("route") as "go on".
        const wrapped =
          error instanceof Error
            ? error
            : new Error(
                "The onDenied handler threw a value that is not an Error. Throw an Error instead.",
                { cause: error },
              );
        if (!next) throw wrapped;
        next(wrapped);
      }
      return false;
    };
  }

  /**
   * Node.js-specific implementation of handleDenied
   * Works with Express and Node's `http` server.
   *
   * The handler receives the server's reason when one is available. The
   * default 403 response omits it.
   */
  override handleDenied(
    req: any,
    res: any,
    next: any,
    onDenied?: (req: any, res: any, reason?: string) => void | Promise<void>,
    reason?: string,
  ) {
    // Use custom handler if provided (either in request or parameter)
    const customHandler = onDenied || this.onDenied;

    if (customHandler) {
      return customHandler(req, res, reason);
    }

    // Node.js-specific denial handler
    // Detect if this is an Express style response
    if (res.status && typeof res.status === "function") {
      // Express style
      return res.status(403).json({
        error: "Access denied",
        reason: "You do not have permission to perform this action",
      });
    } else {
      // Handle other Node.js HTTP response cases
      res.statusCode = 403;
      res.end(
        JSON.stringify({
          error: "Access denied",
          reason: "You do not have permission to perform this action",
        }),
      );
    }
  }
}

/**
 * The warning for a denial. A check that did not complete, a denial with a
 * reason, a denial by policy (an evaluated decision answers `mode: "NORMAL"`)
 * and a denial served in any other mode each have their own line. The line of a
 * decision ends with its number when the server gave one.
 */
function deniedLine(code: string, result: PermissionCheckResponse): string {
  if (result.mode === MODE_UNAVAILABLE) {
    return (
      `[Arkveil] Access denied to action ${code} because the permission check did not complete ` +
      `(mode ${MODE_UNAVAILABLE}). No policy decision was available.`
    );
  }
  const number =
    typeof result.decisionId === "string"
      ? ` Decision ${result.decisionId}.`
      : "";
  if (result.reason) {
    return (
      `[Arkveil] Access denied to action ${code} with reason ${result.reason}: ` +
      "the evaluation was degraded — not an ordinary policy deny (compare against the exported reason constants)." +
      number
    );
  }
  if (result.mode === "NORMAL") {
    return `[Arkveil] Access denied to action ${code} by policy.${number}`;
  }
  return (
    `[Arkveil] Access denied to action ${code} in mode ${result.mode}. ` +
    "The server either evaluated the policies it last received or denied without evaluating them." +
    number
  );
}
