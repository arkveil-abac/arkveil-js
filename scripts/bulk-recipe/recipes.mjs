/**
 * Takes the wrapper and the recipes out of the README as they stand and writes them as one TypeScript module.
 * A recipe becomes a function of what its page leaves to the reader: the pool, the client, the user, what to save.
 *
 * usage: node recipes.mjs <README.md> <recipes.ts>
 */
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const [readme, target] = process.argv.slice(2);
const page = readFileSync(readme, "utf8");

/** The TypeScript blocks of a section, from its heading to the next heading of its level or above. */
function blocks(heading) {
  const start = page.indexOf(`\n${heading}`);
  if (start < 0) throw new Error(`The README has no section "${heading}".`);
  const level = heading.match(/^#+/)[0].length;
  const rest = page.slice(start + 1 + heading.length);
  const end = rest.search(new RegExp(`\n#{1,${level}} `));
  return [
    ...rest
      .slice(0, end < 0 ? undefined : end)
      .matchAll(/```typescript\n(.*?)```/gs),
  ].map((block) => block[1]);
}

function replaced(text, from, to) {
  if (!text.includes(from)) throw new Error(`The recipe has no "${from}".`);
  return text.replaceAll(from, to);
}

const imports = new Set(["type Arkveil"]);
/** A block without what it imports from the SDK. These names go to the top of the module. */
function withoutImports(block) {
  return block.replace(/^import \{(.*?)\} from "arkveil";\n/gms, (_, names) => {
    for (const each of names.split(","))
      if (each.trim()) imports.add(each.trim());
    return "";
  });
}

/** A function around the recipe. */
function recipe(name, block) {
  const body = withoutImports(block);
  return `export async function ${name}({ pool, arkveil, user, amount, products, changes }: Given) {\n${body}}\n`;
}

const [wrapper] = blocks("#### The transaction");
const [namedUpdate] = blocks("#### UPDATE over named rows");
const [create] = blocks("#### The CREATE path");
const [introduction] = blocks("### `buildWriteTemplates(request)`");
const [saveProducts] = blocks("#### Upserts");
const upsert = `${saveProducts}await saveProducts(products);\n`;
const [saveLines] = blocks("#### An order with its lines");
const order = `${saveLines}await saveLines("1", changes);\n`;
const [decision, bulkDelete, bulkUpdate] = blocks(
  "### `buildTouchCondition(request)`",
);
const stop = withoutImports(decision);
const recipes = [
  recipe("namedUpdate", namedUpdate),
  recipe("create", create),
  recipe("introduction", `${introduction}return checks;\n`),
  recipe("upsert", upsert),
  recipe("upsertWithoutReturning", replaced(upsert, "RETURNING id", "")),
  recipe("order", order),
  recipe("orderWithoutReturning", replaced(order, "RETURNING id", "")),
  recipe("bulkDelete", bulkDelete),
  recipe("bulkUpdate", bulkUpdate),
  recipe(
    "bulkUpdateByUuid",
    replaced(bulkUpdate, "payments", "payments_by_uuid"),
  ),
  recipe(
    "bulkUpdateByText",
    replaced(bulkUpdate, "payments", "payments_by_text"),
  ),
  recipe(
    "bulkUpdateWithoutReturning",
    replaced(bulkUpdate, "RETURNING p.id", ""),
  ),
];
const given = `export interface Given {
  pool: Pool; arkveil: Arkveil; user: Record<string, unknown>; amount: number;
  products: { sku: string; price: number }[];
  changes: { added: { product: string; quantity: number }[]; changed: { id: string; quantity: number }[]; removedIds: string[] };
}
`;
writeFileSync(
  target,
  `import { ${[...imports].sort().join(", ")} } from "arkveil";\n${wrapper}\n${stop}\n${given}\n${recipes.join("\n")}`,
);
