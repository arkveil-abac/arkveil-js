// The getting-started walkthrough's guarded route, verbatim, and one route
// whose policy reads a request attribute.
import { Controller, Param, Patch } from "@nestjs/common";
import { PermissionPoint } from "@arkveil/nest";
import "./arkveil.generated.js";

@Controller("invoices")
export class InvoicesController {
  @Patch(":id")
  @PermissionPoint("invoices:edit")
  edit(@Param("id") id: string) {
    return { id, status: "updated" };
  }

  @Patch(":id/issue")
  @PermissionPoint("invoices:issue", {
    request: (req) => ({ invoiceId: req.params.id }),
  })
  issue(@Param("id") id: string) {
    return { id, status: "issued" };
  }
}
