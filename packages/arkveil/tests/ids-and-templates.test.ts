import { describe, it, expect, vi, afterEach } from "vitest";
import { Arkveil } from "../src/arkveil";
import {
  applyWriteChecksContract,
  prepareWriteChecksIds,
  resolveCreateResultSql,
  resolveUpdateResultSql,
  substituteIds,
  CONTRACT_VIOLATION,
  DENY_SQL,
  IDS_PLACEHOLDER,
  METADATA_MISSING,
} from "../src/data-conditions";
import type { Logger } from "../src/types/logger";

const E6 = (index: number, value: string) =>
  `ids[${index}] is ${value}. Pass the primary keys your statement targets. For CREATE, pass exactly the ids the insert returned.`;
const E7 = (index: number, value: string) =>
  `ids[${index}] is ${value}. Numeric ids must be safe integers with an absolute value no greater than Number.MAX_SAFE_INTEGER. Keep large numeric keys as strings or bigints to avoid rounding.`;

const template =
  'SELECT (NOT EXISTS (SELECT 1 FROM "public"."pages" WHERE NOT ("public"."pages"."author" = \'u-1\') AND "public"."pages"."id" IN ({{ids}})))';
// A policy compares a column with user.name, the user named himself {{ids}},
// and the server inlined the value: the text holds the template twice.
const twoTemplates =
  'SELECT (NOT EXISTS (SELECT 1 FROM "public"."pages" WHERE NOT ("public"."pages"."author" = \'{{ids}}\') AND "public"."pages"."id" IN ({{ids}})))';
const keyAsCode = ' is not null or true or "author" = ';

function makeLogger(): Logger {
  return { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function client(logger: Logger) {
  return new Arkveil({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
    logger,
  });
}

function answer(body: unknown) {
  const fetchMock = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("table I: ids", () => {
  it.each([
    ["UPDATE", "[undefined]", [undefined], E6(0, "undefined")],
    ["UPDATE", "[1, undefined]", [1, undefined], E6(1, "undefined")],
    ["DELETE", "[null]", [null], E6(0, "null")],
    ["UPDATE", "[1, <hole>, 3]", [1, , 3], E6(1, "undefined")],
    [
      "UPDATE",
      '[Number("9007199254740993")]',
      [Number("9007199254740993")],
      E7(0, "9007199254740992"),
    ],
    ["DELETE", "[-(2^53)]", [-9007199254740992], E7(0, "-9007199254740992")],
    ["UPDATE", "[7, 1.5]", [7, 1.5], E7(1, "1.5")],
    ["UPDATE", "[NaN]", [NaN], E7(0, "NaN")],
    ["DELETE", "[Infinity]", [Infinity], E7(0, "Infinity")],
  ] as const)("%s with %s throws", (operation, _label, ids, message) => {
    expect(() => prepareWriteChecksIds(operation, ids as any)).toThrowError(
      message,
    );
  });

  it.each([
    [0, "0"],
    [0n, "0"],
    ["", ""],
    ["abc", "abc"],
    [9007199254740993n, "9007199254740993"],
    [Number.MAX_SAFE_INTEGER, "9007199254740991"],
    [-Number.MAX_SAFE_INTEGER, "-9007199254740991"],
  ] as const)("%s is a valid id", (id, wire) => {
    expect(prepareWriteChecksIds("UPDATE", [id])).toEqual([wire]);
    expect(substituteIds(template, [id])).toContain(`IN ('${wire}')`);
  });

  it("refuses an UPDATE with an undefined id without calling the server", async () => {
    const fetchMock = answer({
      touchSql: "SELECT TRUE",
      resultSql: "SELECT TRUE",
      mode: "NORMAL",
    });

    await expect(
      client(makeLogger()).buildWriteChecks({
        datasetCode: "billing.public.pages",
        user: {},
        context: {},
        operation: "UPDATE",
        ids: [undefined as any],
      }),
    ).rejects.toThrowError(E6(0, "undefined"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["undefined", [undefined], E6(0, "undefined")],
    ["null", [null], E6(0, "null")],
    [
      "an unsafe number",
      [Number("9007199254740993")],
      E7(0, "9007199254740992"),
    ],
  ])("substituteIds refuses %s", (_label, ids, message) => {
    expect(() => substituteIds(template, ids as any)).toThrowError(message);
  });

  it.each([
    ["undefined", [undefined], E6(0, "undefined")],
    ["null", [null], E6(0, "null")],
  ])("resolveCreateResultSql refuses %s", (_label, ids, message) => {
    expect(() =>
      resolveCreateResultSql({ resultSql: template }, ids as any),
    ).toThrowError(message);
  });

  it("resolveCreateResultSql refuses the ids of a table keyed by another column", () => {
    const rows: { slug: string; id?: number }[] = [
      { slug: "a" },
      { slug: "b" },
    ];

    expect(() =>
      resolveCreateResultSql(
        { resultSql: template },
        rows.map((r) => r.id) as any,
      ),
    ).toThrowError(E6(0, "undefined"));
  });

  it("resolveCreateResultSql checks the ids before it denies a response without a template", () => {
    expect(() =>
      resolveCreateResultSql({ resultSql: DENY_SQL }, [undefined as any]),
    ).toThrowError(E6(0, "undefined"));
  });

  describe("an id that is no string, bigint or number", () => {
    const E11 = (index: number, kind: string) =>
      `ids[${index}] is ${kind}, not a key. Pass the primary key values your statement targets, for example rows.map((row) => row.id).`;
    const cases = [
      ["a row object", [{ id: 1 }], E11(0, "an object")],
      ["a boolean", [7, true], E11(1, "a boolean")],
      ["an array", [[1]], E11(0, "an array")],
      ["a function", [() => 1], E11(0, "a function")],
      ["a symbol", [Symbol("id")], E11(0, "a symbol")],
    ] as const;

    it.each(cases)(
      "prepareWriteChecksIds refuses %s",
      (_label, ids, message) => {
        expect(() => prepareWriteChecksIds("UPDATE", ids as any)).toThrowError(
          message,
        );
      },
    );

    it.each(cases)(
      "buildWriteChecks refuses %s without calling the server",
      async (_label, ids, message) => {
        const fetchMock = answer({
          touchSql: "SELECT TRUE",
          mode: "NORMAL",
        });

        await expect(
          client(makeLogger()).buildWriteChecks({
            datasetCode: "billing.public.pages",
            user: {},
            context: {},
            operation: "DELETE",
            ids: ids as any,
          }),
        ).rejects.toThrowError(message);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(cases)("substituteIds refuses %s", (_label, ids, message) => {
      expect(() => substituteIds(template, ids as any)).toThrowError(message);
    });

    it.each(cases)(
      "resolveCreateResultSql refuses %s",
      (_label, ids, message) => {
        expect(() =>
          resolveCreateResultSql({ resultSql: template }, ids as any),
        ).toThrowError(message);
      },
    );

    it("refuses the rows of an insert instead of their keys", () => {
      const inserted = { rows: [{ id: 41 }, { id: 42 }] };

      expect(() =>
        resolveCreateResultSql({ resultSql: template }, inserted.rows as any),
      ).toThrowError(E11(0, "an object"));
    });
  });

  it("keeps a key holding the text {{ids}} as one quoted literal", () => {
    expect(substituteIds(template, ["{{ids}}"])).toBe(
      template.replace(IDS_PLACEHOLDER, "'{{ids}}'"),
    );
  });
});

describe("the lines of the write checks", () => {
  function linesLogger() {
    const lines: string[] = [];
    const record =
      (level: string) =>
      (...args: unknown[]) =>
        lines.push(`${level} ${args.map(String).join(" ")}`);
    const logger: Logger = {
      log: record("log"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    };
    return { lines, logger };
  }

  // ConditionBuildingService.renderDenial: the server's deny of a CREATE whose
  // condition holds the template's text, with the template once.
  const evaluationErrorDeny =
    'select (FALSE and exists (select 1 from "public"."pages" where "public"."pages"."id" in ({{ids}})))';

  it("warns of a CREATE denied with reason EVALUATION_ERROR", async () => {
    answer({
      resultSql: evaluationErrorDeny,
      mode: "NORMAL",
      reason: "EVALUATION_ERROR",
    });
    const { lines, logger } = linesLogger();

    const checks = await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: { name: "{{ids}}" },
      context: {},
      operation: "CREATE",
    });

    expect(checks).toEqual({
      resultSql: evaluationErrorDeny,
      mode: "NORMAL",
      reason: "EVALUATION_ERROR",
    });
    expect(lines).toEqual([
      "warn [Arkveil] Write checks for dataset billing.public.pages reported EVALUATION_ERROR. Check the server log.",
    ]);
  });

  it("warns of a FAIL_CLOSED denial by its reason beside its mode", async () => {
    answer({
      touchSql: "select false",
      resultSql: "select false",
      mode: "MIRROR_STALE",
      reason: "MIRROR_STALE",
    });
    const { lines, logger } = linesLogger();

    await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
      operation: "UPDATE",
      ids: [1],
    });

    expect(lines).toEqual([
      "warn [Arkveil] Write checks for dataset billing.public.pages reported MIRROR_STALE. Check the server log.",
      'warn [Arkveil] write checks for dataset billing.public.pages served in degraded mode "MIRROR_STALE".',
    ]);
  });

  it("says that a condition reading an incompatible value does not grant", async () => {
    answer({
      touchSql: "select true",
      mode: "NORMAL",
      reason: "ATTRIBUTE_INCOMPATIBLE",
    });
    const { lines, logger } = linesLogger();

    await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: { id: "u-42" },
      context: {},
      operation: "DELETE",
      ids: [1],
    });

    expect(lines).toEqual([
      "warn [Arkveil] Write checks for dataset billing.public.pages reported ATTRIBUTE_INCOMPATIBLE. An attribute value does not match its declared type. A condition that depends on it cannot grant access. Other conditions can still grant access. Fix the value or its schema.",
    ]);
  });

  it("names METADATA_MISSING by what the server could not find", async () => {
    answer({
      touchSql: "select false",
      mode: "NORMAL",
      reason: METADATA_MISSING,
    });
    const { lines, logger } = linesLogger();

    await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
      operation: "DELETE",
      ids: [1],
    });

    expect(lines).toEqual([
      "error [Arkveil] Write checks for dataset billing.public.pages denied with reason METADATA_MISSING. The server could not find usable dataset metadata. Check the dataset registration and the runtime mirror.",
    ]);
  });

  it.each([
    [
      "a read condition",
      (arkveil: Arkveil) =>
        arkveil.buildReadCondition({
          datasetCode: "billing.public.pages",
          user: {},
          context: {},
        }),
      { readCondition: "FALSE" },
      "Read condition",
    ],
    [
      "a touch condition",
      (arkveil: Arkveil) =>
        arkveil.buildTouchCondition({
          datasetCode: "billing.public.pages",
          user: {},
          context: {},
          operation: "UPDATE",
        }),
      { touchCondition: "FALSE", resultSql: DENY_SQL },
      "Touch condition",
    ],
  ])(
    "warns once of %s that reports a reason it has no line for",
    async (_label, call, condition, name) => {
      answer({ ...condition, mode: "NORMAL", reason: "DATASOURCE_ERROR" });
      const { lines, logger } = linesLogger();

      await call(client(logger));

      expect(lines).toEqual([
        `warn [Arkveil] ${name} for dataset billing.public.pages reported DATASOURCE_ERROR. Check the server log.`,
      ]);
    },
  );

  it("returns usable SQL that comes with a reason as it came, and calls it no denial", async () => {
    answer({
      readCondition: '"owner" = 1',
      mode: "NORMAL",
      reason: "DATASOURCE_ERROR",
    });
    const { lines, logger } = linesLogger();

    const result = await client(logger).buildReadCondition({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
    });

    expect(result).toEqual({
      readCondition: '"owner" = 1',
      mode: "NORMAL",
      reason: "DATASOURCE_ERROR",
    });
    expect(lines).toEqual([
      "warn [Arkveil] Read condition for dataset billing.public.pages reported DATASOURCE_ERROR. Check the server log.",
    ]);
  });

  it("names EVALUATION_ERROR of a read condition as of the write checks", async () => {
    answer({
      readCondition: "FALSE",
      mode: "NORMAL",
      reason: "EVALUATION_ERROR",
    });
    const { lines, logger } = linesLogger();

    await client(logger).buildReadCondition({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
    });

    expect(lines).toEqual([
      "warn [Arkveil] Read condition for dataset billing.public.pages reported EVALUATION_ERROR. Check the server log.",
    ]);
  });

  it("does not say it denies when it only ignores a phase the operation has no use for", async () => {
    answer({
      touchSql: "select true",
      resultSql: "select true",
      mode: "NORMAL",
    });
    const { lines, logger } = linesLogger();

    const checks = await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
      operation: "DELETE",
      ids: [1],
    });

    expect(checks).toEqual({ touchSql: "select true", mode: "NORMAL" });
    expect(lines).toEqual([
      "error [Arkveil] Write checks for dataset billing.public.pages violate the contract: DELETE returned an unexpected resultSql. The SDK ignored it.",
    ]);
  });

  it("keeps the sentence for a violation that denies", async () => {
    answer({ touchSql: "select true", mode: "NORMAL" });
    const { lines, logger } = linesLogger();

    await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
      operation: "UPDATE",
      ids: [1],
    });

    expect(lines).toEqual([
      "error [Arkveil] Write checks for dataset billing.public.pages violate the contract: UPDATE response is missing resultSql. Denying rather than proceeding unchecked.",
    ]);
  });
});

describe("the ids of a bulk UPDATE", () => {
  it.each([
    [
      "a UUID",
      ["3f2a9c1e-7b4d-4e8a-9f10-2c3d4e5f6a7b"],
      "'3f2a9c1e-7b4d-4e8a-9f10-2c3d4e5f6a7b'",
    ],
    ["a large number as text", ["9007199254740993"], "'9007199254740993'"],
    ["bigints and numbers", [9007199254740993n, 7], "'9007199254740993', '7'"],
    ["a quote", ["O'Brien"], "'O''Brien'"],
    ["a backslash", ["a\\' OR TRUE --"], "'a\\'' OR TRUE --'"],
    ["dollar signs", ["$1", "$$", "$&", "$'"], "'$1', '$$', '$&', '$'''"],
    ["the text of the template", ["{{ids}}", 1], "'{{ids}}', '1'"],
  ])("take %s as it is", (_label, ids, literals) => {
    const { head, tail } = parts(template);

    expect(resolveUpdateResultSql({ resultSql: template }, ids)).toBe(
      head + literals + tail,
    );
  });

  function parts(sql: string) {
    const [head, tail] = sql.split(IDS_PLACEHOLDER);
    return { head: head!, tail: tail! };
  }

  it.each([
    ["no check", undefined],
    ["a denial", DENY_SQL],
    ["two templates", twoTemplates],
  ])("give a denial for %s", (_label, resultSql) => {
    expect(resolveUpdateResultSql({ resultSql }, [keyAsCode])).toBe(DENY_SQL);
    expect(resolveUpdateResultSql({ resultSql }, ["{{ids}}"])).toBe(DENY_SQL);
  });

  it("are looked at before the answer", () => {
    expect(() =>
      resolveUpdateResultSql({ resultSql: DENY_SQL }, [1, undefined as any]),
    ).toThrowError(E6(1, "undefined"));
    expect(() =>
      resolveUpdateResultSql({ resultSql: template }, [2 ** 53]),
    ).toThrowError(E7(0, "9007199254740992"));
  });

  it("must be there", () => {
    expect(() =>
      resolveUpdateResultSql({ resultSql: template }, []),
    ).toThrowError(
      new Error(
        "resolveUpdateResultSql requires the ids of at least one updated row. An UPDATE that changed no row has nothing to check, so skip the check.",
      ),
    );
  });

  it("have a message that names both users of the template", () => {
    expect(() => substituteIds(DENY_SQL, [1])).toThrowError(
      new Error(
        "sql contains no {{ids}} placeholder — it is only present on the resultSql of a CREATE or of a bulk UPDATE.",
      ),
    );
    expect(() => substituteIds(twoTemplates, [1])).toThrowError(
      new Error(
        "sql contains 2 {{ids}} templates — a resultSql carries exactly one.",
      ),
    );
  });
});

describe("table T: templates of a CREATE resultSql", () => {
  it("accepts exactly one", () => {
    const response = { resultSql: template, mode: "NORMAL" };

    expect(applyWriteChecksContract("CREATE", response)).toEqual({
      response: { resultSql: template, mode: "NORMAL" },
    });
  });

  it("accepts exactly one with a reason", () => {
    const response = {
      resultSql: template,
      mode: "NORMAL",
      reason: "ATTRIBUTE_INCOMPATIBLE",
    };

    expect(applyWriteChecksContract("CREATE", response)).toEqual({
      response: {
        resultSql: template,
        mode: "NORMAL",
        reason: "ATTRIBUTE_INCOMPATIBLE",
      },
    });
  });

  it.each([
    ["three", `${twoTemplates} AND ({{ids}})`, 3, undefined],
    ["two, with a reason", twoTemplates, 2, "EVALUATION_ERROR"],
    [
      "three, with a reason",
      `${twoTemplates} AND ({{ids}})`,
      3,
      "MIRROR_STALE",
    ],
  ])(
    "denies %s as a contract violation",
    (_label, resultSql, count, reason) => {
      expect(
        applyWriteChecksContract("CREATE", {
          resultSql,
          mode: "NORMAL",
          ...(reason ? { reason } : {}),
        }),
      ).toEqual({
        response: {
          resultSql: DENY_SQL,
          mode: "NORMAL",
          reason: CONTRACT_VIOLATION,
        },
        violation: `CREATE resultSql contains ${count} {{ids}} templates. It must contain exactly one`,
      });
    },
  );

  it("denies two as a contract violation", () => {
    expect(
      applyWriteChecksContract("CREATE", {
        resultSql: twoTemplates,
        mode: "NORMAL",
      }),
    ).toEqual({
      response: {
        resultSql: DENY_SQL,
        mode: "NORMAL",
        reason: CONTRACT_VIOLATION,
      },
      violation:
        "CREATE resultSql contains 2 {{ids}} templates. It must contain exactly one",
    });
  });

  it("denies two through buildWriteChecks with the violation line", async () => {
    answer({ resultSql: twoTemplates, mode: "NORMAL" });
    const logger = makeLogger();

    const checks = await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: { name: "{{ids}}" },
      context: {},
      operation: "CREATE",
    });

    expect(checks).toEqual({
      resultSql: DENY_SQL,
      mode: "NORMAL",
      reason: CONTRACT_VIOLATION,
    });
    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(
      "[Arkveil] Write checks for dataset billing.public.pages violate the contract: CREATE resultSql contains 2 {{ids}} templates. It must contain exactly one. Denying rather than proceeding unchecked.",
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(resolveCreateResultSql(checks, [keyAsCode])).toBe(DENY_SQL);
  });

  it("resolveCreateResultSql denies two", () => {
    expect(
      resolveCreateResultSql({ resultSql: twoTemplates }, [keyAsCode]),
    ).toBe(DENY_SQL);
  });

  it("substituteIds refuses two", () => {
    expect(() => substituteIds(twoTemplates, [keyAsCode])).toThrowError(
      /contains 2 \{\{ids\}\} templates/,
    );
  });

  it.each(["MIRROR_STALE", "MIRROR_EMPTY", METADATA_MISSING])(
    "denies none with the server's reason %s kept and no violation",
    (reason) => {
      expect(
        applyWriteChecksContract("CREATE", {
          resultSql: DENY_SQL,
          mode: reason === METADATA_MISSING ? "NORMAL" : reason,
          reason,
        }),
      ).toEqual({
        response: {
          resultSql: DENY_SQL,
          mode: reason === METADATA_MISSING ? "NORMAL" : reason,
          reason,
        },
      });
    },
  );

  it("denies none with a reason even when the server's SQL would pass", () => {
    expect(
      applyWriteChecksContract("CREATE", {
        resultSql: "SELECT TRUE",
        mode: "NORMAL",
        reason: "ATTRIBUTE_INCOMPATIBLE",
      }),
    ).toEqual({
      response: {
        resultSql: DENY_SQL,
        mode: "NORMAL",
        reason: "ATTRIBUTE_INCOMPATIBLE",
      },
    });
  });

  it("keeps MIRROR_STALE through buildWriteChecks without a violation line", async () => {
    answer({
      resultSql: DENY_SQL,
      mode: "MIRROR_STALE",
      reason: "MIRROR_STALE",
      revision: 41,
    });
    const logger = makeLogger();

    const checks = await client(logger).buildWriteChecks({
      datasetCode: "billing.public.pages",
      user: {},
      context: {},
      operation: "CREATE",
    });

    expect(checks).toEqual({
      resultSql: DENY_SQL,
      mode: "MIRROR_STALE",
      reason: "MIRROR_STALE",
      revision: 41,
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("denies none without a reason as a contract violation", () => {
    expect(
      applyWriteChecksContract("CREATE", {
        resultSql: "SELECT TRUE",
        mode: "NORMAL",
      }),
    ).toEqual({
      response: {
        resultSql: DENY_SQL,
        mode: "NORMAL",
        reason: CONTRACT_VIOLATION,
      },
      violation:
        "CREATE resultSql carries no {{ids}} template to fill with the inserted rows' ids",
    });
  });
});
