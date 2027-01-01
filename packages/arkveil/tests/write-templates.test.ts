import { describe, it, expect, vi, afterEach } from "vitest";
import { Arkveil } from "../src/arkveil";
import {
  CONTRACT_VIOLATION,
  DENY_SQL,
  METADATA_MISSING,
  substituteIds,
  type WriteOperation,
} from "../src/data-conditions";
import type { Logger } from "../src/types/logger";

const DATASET = "shop.public.order_line";
const asked = { datasetCode: DATASET, user: { id: "u-1" }, context: {} };
const ALL: WriteOperation[] = ["CREATE", "UPDATE", "DELETE"];

/** A usable answer for all three operations. */
const usable = {
  create: { resultSql: "SELECT added({{ids}})" },
  update: {
    touchSql: "SELECT changeable({{ids}})",
    resultSql: "SELECT changed({{ids}})",
  },
  delete: { touchSql: "SELECT removable({{ids}})" },
};
const denied = {
  create: { resultSql: DENY_SQL },
  update: { touchSql: DENY_SQL, resultSql: DENY_SQL },
  delete: { touchSql: DENY_SQL },
};
const model = { revision: 12, store: "w/e", decisionId: "d-1" };

function respond(body: unknown, status = 200, statusText = "OK") {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify(body), { status, statusText }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function client() {
  const lines: string[] = [];
  const record = (level: string) => (text: string) =>
    lines.push(`${level} ${text}`);
  const logger: Logger = {
    log: record("log"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
  const arkveil = new Arkveil({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
    logger,
  });
  return { arkveil, lines };
}

async function answerTo(
  body: unknown,
  operations: readonly WriteOperation[] = ALL,
) {
  respond(body);
  const { arkveil, lines } = client();
  const answer = await arkveil.buildWriteTemplates({ ...asked, operations });
  return { answer, lines };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("buildWriteTemplates — the request", () => {
  it("asks once for all operations, and sends no ids", async () => {
    const fetchMock = respond({ ...usable, mode: "NORMAL" });

    await client().arkveil.buildWriteTemplates({
      ...asked,
      datasetCode: " Shop.Public.ORDER_LINE ",
      operations: ["CREATE", "UPDATE", "DELETE"],
      ...{ ids: ["42"], alias: "l", operation: "UPDATE" },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://api.test/api/v1/abac/conditions/write-templates");
    expect(JSON.parse(init.body as string)).toEqual({
      ...asked,
      operations: ["CREATE", "UPDATE", "DELETE"],
    });
  });

  it("takes a word that stands twice for one", async () => {
    const { delete: removed, create } = usable;
    const { answer, lines } = await answerTo(
      { create, delete: removed, mode: "NORMAL" },
      ["DELETE", "CREATE", "DELETE"],
    );

    expect(answer).toEqual({ create, delete: removed, mode: "NORMAL" });
    expect(lines).toEqual([]);
  });

  it.each([
    ["an empty list", [], "[]"],
    ["no list", undefined, "undefined"],
    ["one word", "CREATE", '"CREATE"'],
    ["an unknown word", ["CREATE", "READ"], '["CREATE","READ"]'],
    ["null inside", ["UPDATE", null], '["UPDATE",null]'],
    ["a hole", ["UPDATE", , "DELETE"], '["UPDATE",null,"DELETE"]'],
  ])(
    "throws for %s without calling the server",
    async (_label, operations, shown) => {
      const fetchMock = respond({ ...usable, mode: "NORMAL" });

      await expect(
        client().arkveil.buildWriteTemplates({
          ...asked,
          operations: operations as any,
        }),
      ).rejects.toThrowError(
        new Error(
          `operations must name one or more of CREATE, UPDATE, DELETE and nothing else: ${shown}`,
        ),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("throws for a dataset code of another shape", async () => {
    await expect(
      client().arkveil.buildWriteTemplates({
        ...asked,
        datasetCode: "order_line",
        operations: ["CREATE"],
      }),
    ).rejects.toThrowError(/exactly 3 segments/);
  });
});

describe("buildWriteTemplates — the answer", () => {
  it.each([
    ["alone", {}],
    ["with the model that decided", model],
    ["with a reason beside it", { reason: "ATTRIBUTE_INCOMPATIBLE" }],
    ["with a member that this SDK does not know", { hint: "x" }],
  ])("gives usable checks as they came, %s", async (_label, more) => {
    const body = { ...usable, mode: "NORMAL", ...more };

    expect((await answerTo(body)).answer).toEqual(body);
  });

  it.each([
    ["CREATE", "create"],
    ["UPDATE", "update"],
    ["DELETE", "delete"],
  ] as const)("has the checks of %s alone", async (operation, member) => {
    const body = { [member]: usable[member], mode: "NORMAL" };
    const { answer, lines } = await answerTo(body, [operation]);

    expect(answer).toEqual(body);
    expect(lines).toEqual([]);
  });

  it.each([
    [METADATA_MISSING, "NORMAL"],
    ["MIRROR_STALE", "MIRROR_STALE"],
    ["MIRROR_EMPTY", "MIRROR_EMPTY"],
  ])(
    "keeps a denial of the server with its reason %s, and calls it no violation",
    async (reason, mode) => {
      const body = { ...denied, mode, reason, ...model };
      const { answer, lines } = await answerTo(body);

      expect(answer).toEqual(body);
      expect(lines.join("\n")).toContain(reason);
      expect(lines.join("\n")).not.toContain("contract");
    },
  );

  it("keeps the usable checks beside one that the server denied", async () => {
    const body = {
      ...usable,
      update: { ...usable.update, touchSql: DENY_SQL },
      mode: "NORMAL",
      reason: "EVALUATION_ERROR",
    };
    const { answer } = await answerTo(body);

    expect(answer).toEqual(body);
    expect(substituteIds(answer.update!.touchSql, [1])).toBe(DENY_SQL);
    expect(substituteIds(answer.update!.resultSql, [1])).toBe(
      "SELECT changed('1')",
    );
  });

  const places = [
    ["create", "resultSql"],
    ["update", "touchSql"],
    ["update", "resultSql"],
    ["delete", "touchSql"],
  ] as const;
  const defects = [
    ["is absent", undefined, "is missing"],
    ["is null", null, "is missing"],
    ["is no text", 7, "is missing"],
    ["would pass every row", "SELECT TRUE", templates(0)],
    ["is empty", "", templates(0)],
    ["is a denial in other letters", "select false", templates(0)],
    ["has two places", "SELECT ok({{ids}}) OR ok({{ids}})", templates(2)],
  ] as const;

  function templates(count: number) {
    return `contains ${count} {{ids}} templates. It must contain exactly one`;
  }

  describe.each(places)("%s.%s", (member, check) => {
    // The reason can belong to another check, so it excuses nothing.
    it.each(
      defects.flatMap(([label, sql, says]) => [
        [label, "without a reason", sql, says, {}] as const,
        [
          label,
          "beside a reason",
          sql,
          says,
          { reason: "ATTRIBUTE_INCOMPATIBLE" },
        ] as const,
      ]),
    )(
      "%s %s: the whole answer is denied",
      async (_label, _reason, sql, says, reason) => {
        const { answer, lines } = await answerTo({
          ...usable,
          [member]: { ...usable[member], [check]: sql },
          mode: "NORMAL",
          ...reason,
          ...model,
        });

        expect(answer).toEqual({
          ...denied,
          mode: "NORMAL",
          reason: CONTRACT_VIOLATION,
        });
        expect(lines).toEqual([
          `error [Arkveil] Write templates for dataset ${DATASET} violate the contract: ${member}.${check} ${says}. Denying rather than proceeding unchecked.`,
        ]);
      },
    );

    it("is a denial that gives no reason: the whole answer is denied", async () => {
      const { answer } = await answerTo({
        ...usable,
        [member]: { ...usable[member], [check]: DENY_SQL },
        mode: "NORMAL",
      });

      expect(answer).toEqual({
        ...denied,
        mode: "NORMAL",
        reason: CONTRACT_VIOLATION,
      });
    });
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["a text", "SELECT ok({{ids}})"],
  ])(
    "denies the whole answer when an asked member is %s",
    async (_label, removed) => {
      const { answer, lines } = await answerTo({
        ...usable,
        delete: removed,
        mode: "NORMAL",
        reason: METADATA_MISSING,
      });

      expect(answer).toEqual({
        ...denied,
        mode: "NORMAL",
        reason: CONTRACT_VIOLATION,
      });
      expect(lines).toEqual([
        `error [Arkveil] Write templates for dataset ${DATASET} violate the contract: delete.touchSql is missing. Denying rather than proceeding unchecked.`,
      ]);
    },
  );

  it("leaves out an operation that was not asked for", async () => {
    const { answer, lines } = await answerTo({ ...usable, mode: "NORMAL" }, [
      "CREATE",
    ]);

    expect(answer).toEqual({ create: usable.create, mode: "NORMAL" });
    expect(lines).toEqual([]);
  });

  it.each([
    ["create", "touchSql", "CREATE"],
    ["delete", "resultSql", "DELETE"],
  ] as const)(
    "denies the whole answer for a %s.%s, which nobody would run",
    async (member, check, operation) => {
      const { answer, lines } = await answerTo({
        ...usable,
        [member]: { ...usable[member], [check]: "SELECT ok({{ids}})" },
        mode: "NORMAL",
      });

      expect(answer).toEqual({
        ...denied,
        mode: "NORMAL",
        reason: CONTRACT_VIOLATION,
      });
      expect(lines).toEqual([
        `error [Arkveil] Write templates for dataset ${DATASET} violate the contract: ${member}.${check} is no check of ${operation}. Denying rather than proceeding unchecked.`,
      ]);
    },
  );
});

describe("buildWriteTemplates — no answer", () => {
  const unavailable = { ...denied, mode: "UNAVAILABLE" };

  it("denies every check when the server cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const { arkveil, lines } = client();

    const checks = await arkveil.buildWriteTemplates({
      ...asked,
      operations: ["CREATE", "UPDATE", "DELETE"],
    });

    expect(checks).toEqual(unavailable);
    // The database gets a check that is false, and not an error in place of it.
    expect(substituteIds(checks.create.resultSql, [1])).toBe("SELECT FALSE");
    expect(lines).toEqual([
      `error [Arkveil] Write templates request for dataset ${DATASET} failed: cannot reach http://api.test (fetch failed).`,
    ]);
  });

  it("denies every check when an older server does not know the request", async () => {
    respond({ detail: "No static resource." }, 404, "Not Found");
    const { arkveil, lines } = client();

    expect(
      await arkveil.buildWriteTemplates({ ...asked, operations: ALL }),
    ).toEqual(unavailable);
    expect(lines).toEqual([
      `error [Arkveil] Write templates request for dataset ${DATASET} failed. The server returned 404 Not Found: No static resource.`,
    ]);
  });

  it("denies only what was asked for", async () => {
    respond({}, 503, "Service Unavailable");

    expect(
      await client().arkveil.buildWriteTemplates({
        ...asked,
        operations: ["DELETE", "CREATE"],
      }),
    ).toEqual({
      create: denied.create,
      delete: denied.delete,
      mode: "UNAVAILABLE",
    });
  });
});
