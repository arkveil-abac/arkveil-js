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

/** The filters of an UPDATE: which rows it may change, and which rows it may leave. Only `everything` grants the action. */
export const MODELS = {
  euThenMine: { touch: EU, result: MINE },
  mineThenEu: { touch: MINE, result: EU },
  everything: { touch: "true", result: "true" },
  smallAmounts: { touch: "true", result: "data.amount < 5" },
  nothing: { touch: "false", result: "true" },
};
export type Model = keyof typeof MODELS;

function files(model: Model): Record<string, string> {
  const { touch, result } = MODELS[model];
  const policy = (type: string, operations: string, filter: string) =>
    `title: ${type}\ntype: ${type}\nstatus: ENABLED\ncondition: 'true'\nfilter: '${filter}'\n` +
    (operations && `operations: [${operations}]\n`);
  const written: Record<string, string> = {
    "arkveil.yaml": "version: 1\n",
    "schemas/user.yaml": "type: object\nproperties:\n  id: { type: string }\n",
    "datasources/billing/datasource.yaml": "dialect: POSTGRES\n",
    "actions/billing/payment-list.yaml": "title: List payments\n",
    "targets/payment-list/target.yaml":
      "title: List payments\ntype: ACTION\nmode: CUSTOM\ncondition: 'action.code = \"billing:payment-list\"'\n",
    "targets/payment-list/everybody.yaml": `title: Everybody\ntype: PERMISSION\nstatus: ENABLED\ncondition: '${model === "everything"}'\n`,
  };
  for (const [table, type] of Object.entries(TABLES)) {
    written[`datasources/billing/public.${table}.yaml`] =
      `title: ${table}\nprimaryKey: { name: id, type: ${type} }\n` +
      "columns:\n  owner_id: { type: string }\n  region: { type: string }\n  amount: { type: integer }\n";
    const target = `targets/${table.replaceAll("_", "-")}`;
    written[`${target}/target.yaml`] =
      `title: ${table}\ntype: DATA\nmode: INDIVIDUAL\ndataset: billing.public.${table}\n`;
    written[`${target}/read.yaml`] = policy("READ", "", MINE);
    written[`${target}/update.yaml`] = policy("TOUCH", "UPDATE", touch);
    written[`${target}/updated.yaml`] = policy("RESULT", "UPDATE", result);
    written[`${target}/delete.yaml`] = policy("TOUCH", "DELETE", MINE);
    written[`${target}/created.yaml`] = policy(
      "RESULT",
      "CREATE",
      "data.amount > 0",
    );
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
