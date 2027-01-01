/** The versions of the model that the run applies, as files of the CLI, and the rows that they decide on. */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

const TABLES = {
  payments: "integer",
  payments_by_uuid: "string, format: uuid",
  payments_by_text: "string",
};
const EU = 'data.region = "eu"';
const MINE = "data.owner_id = user.id";

/** The tables of the shop. Each of their checks has a rule of its own. */
const SHOP = {
  product: {
    columns: "  owner_id: { type: string }\n  price: { type: integer }\n",
    created: "data.price > 0",
    touch: MINE,
    result: "data.price < 100",
    delete: "false",
  },
  order_line: {
    columns:
      "  owner_id: { type: string }\n  status: { type: string }\n  quantity: { type: integer }\n",
    created: "data.quantity > 0",
    touch: 'data.status = "open"',
    result: "data.quantity < 100",
    delete: MINE,
  },
};
const ALL = ["CREATE", "UPDATE", "DELETE"];
const NONE: string[] = [];

/**
 * The filters of an UPDATE of payments: which rows it may change, and which rows it may leave. `shop` names the
 * operations that the tables of the shop grant at all.
 */
export const MODELS = {
  euThenMine: { touch: EU, result: MINE, shop: ALL },
  mineThenEu: { touch: MINE, result: EU, shop: ALL },
  everything: { touch: "true", result: "true", shop: ALL },
  smallAmounts: { touch: "true", result: "data.amount < 5", shop: ALL },
  nothing: { touch: "false", result: "true", shop: NONE },
  onlyInserts: { touch: "true", result: "true", shop: ["CREATE"] },
  onlyUpdates: { touch: "true", result: "true", shop: ["UPDATE"] },
  noDeletes: { touch: "true", result: "true", shop: ["CREATE", "UPDATE"] },
};
export type Model = keyof typeof MODELS;

function files(model: Model): Record<string, string> {
  const { touch, result, shop } = MODELS[model];
  const policy = (type: string, operation: string, filter: string) =>
    `title: ${type}\ntype: ${type}\nstatus: ENABLED\ncondition: 'true'\nfilter: '${filter}'\noperations: [${operation}]\n`;
  const written: Record<string, string> = {
    "arkveil.yaml": "version: 1\n",
    "schemas/user.yaml": "type: object\nproperties:\n  id: { type: string }\n",
    "datasources/billing/datasource.yaml": "dialect: POSTGRES\n",
    "datasources/shop/datasource.yaml": "dialect: POSTGRES\n",
  };
  for (const [table, type] of Object.entries(TABLES)) {
    written[`datasources/billing/public.${table}.yaml`] =
      `title: ${table}\nprimaryKey: { name: id, type: ${type} }\n` +
      "columns:\n  owner_id: { type: string }\n  region: { type: string }\n  amount: { type: integer }\n";
    const target = `targets/${table.replaceAll("_", "-")}`;
    written[`${target}/target.yaml`] =
      `title: ${table}\ntype: DATA\nmode: INDIVIDUAL\ndataset: billing.public.${table}\n`;
    written[`${target}/update.yaml`] = policy("TOUCH", "UPDATE", touch);
    written[`${target}/updated.yaml`] = policy("RESULT", "UPDATE", result);
    written[`${target}/delete.yaml`] = policy("TOUCH", "DELETE", MINE);
    written[`${target}/created.yaml`] = policy(
      "RESULT",
      "CREATE",
      "data.amount > 0",
    );
  }
  for (const [table, rules] of Object.entries(SHOP)) {
    written[`datasources/shop/public.${table}.yaml`] =
      `title: ${table}\nprimaryKey: { name: id, type: integer }\ncolumns:\n${rules.columns}`;
    const target = `targets/${table.replaceAll("_", "-")}`;
    written[`${target}/target.yaml`] =
      `title: ${table}\ntype: DATA\nmode: INDIVIDUAL\ndataset: shop.public.${table}\n`;
    const granted = (operation: string, filter: string) =>
      shop.includes(operation) ? filter : "false";
    for (const [name, type, operation, filter] of [
      ["created", "RESULT", "CREATE", rules.created],
      ["update", "TOUCH", "UPDATE", rules.touch],
      ["updated", "RESULT", "UPDATE", rules.result],
      ["delete", "TOUCH", "DELETE", rules.delete],
    ] as const) {
      written[`${target}/${name}.yaml`] = policy(
        type,
        operation,
        granted(operation, filter),
      );
    }
  }
  return written;
}

export function arkveil(
  url: string,
  key: Record<string, string>,
  ...args: string[]
): string {
  return execFileSync("npx", ["--no-install", "arkveil", ...args], {
    encoding: "utf8",
    env: { ...process.env, ARKVEIL_BASE_URL: url, ...key },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function apply(model: Model, url = process.env.RUNTIME_URL!) {
  const directory = join(process.cwd(), "arkveil");
  rmSync(directory, { recursive: true, force: true });
  for (const [path, text] of Object.entries(files(model))) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  arkveil(
    url,
    { ARKVEIL_MANAGEMENT_KEY: process.env.APPLY_KEY! },
    "apply",
    "--yes",
    "--model",
    directory,
  );
}
