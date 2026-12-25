import { Arkveil } from "../src/arkveil";
import type { PermissionPointOptions } from "../index";

// Compile-time only: `pnpm --filter arkveil run check-types` compiles this file.

const arkveil = new Arkveil({ serviceUrl: "http://api.test", apiKey: "k" });

export async function directCall() {
  return arkveil.checkPermission({
    actionCode: "invoices:edit",
    user: { id: "u-42" },
    context: {},
    request: { invoiceId: "inv-1" },
  });
}

export const options: PermissionPointOptions = {
  request: (req) => ({ invoiceId: req.params.id }),
};

export const asyncOptions: PermissionPointOptions = {
  request: async (req) => ({ invoiceId: req.params.id }),
};

export async function builtWithOptions(req: unknown) {
  return arkveil.buildPermissionRequest("invoices:edit", req, options);
}
