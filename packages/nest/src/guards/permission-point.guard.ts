import {
  Inject,
  Injectable,
  type CanActivate,
  type ExecutionContext,
  UnauthorizedException,
  ForbiddenException,
  Logger,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  Arkveil,
  MODE_UNAVAILABLE,
  type PermissionCheckResponse,
  type PermissionPointOptions,
} from "arkveil";
import { getRequestFromContext } from "../utils/get-request-from-context";

export const PERMISSION_POINT_KEY = "arkveil:permission-point";

/**
 * One decorator's value: the code and the extractor travel together, so a
 * method's decorator never takes the extractor of its class.
 */
export type PermissionPointMetadata = {
  code: string;
  options?: PermissionPointOptions;
};

@Injectable()
export class PermissionPointGuard implements CanActivate {
  private readonly logger = new Logger(PermissionPointGuard.name);

  // The @Inject decorators are load-bearing: they record the dependencies as
  // runtime metadata, which survives bundlers that never emit
  // design:paramtypes (esbuild/tsup). Implicit constructor injection does not.
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(Arkveil) private readonly arkveil: Arkveil,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const point = this.reflector.getAllAndOverride<
      PermissionPointMetadata | undefined
    >(PERMISSION_POINT_KEY, [context.getHandler(), context.getClass()]);

    // If no permission point is set, deny access
    if (!point) {
      this.logger.warn("[Arkveil] No permission point set for handler");
      throw new ForbiddenException(
        "Permission point is required for permission check",
      );
    }

    const { code, options } = point;
    const request = await getRequestFromContext(context);

    try {
      const permissionRequest = await this.arkveil.buildPermissionRequest(
        code,
        request,
        options,
      );

      const result = await this.arkveil.checkPermission(permissionRequest);

      if (result.granted !== true) {
        this.logger.warn(deniedLine(code, result));
        throw new ForbiddenException(
          "You do not have permission to perform this action",
        );
      }

      return true;
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof ForbiddenException
      ) {
        throw error;
      }

      // The stack only: an error of an HTTP client carries its headers.
      this.logger.error(
        "[Arkveil] Permission check error:",
        error instanceof Error ? error.stack : error,
      );
      throw new ForbiddenException("Permission check failed. Access denied.");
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
