import { describe, it, expect, vi, afterEach } from "vitest";
import { Arkveil } from "../src/arkveil";
import {
  DENY_CONDITION,
  DENY_SQL,
  MODE_NO_OP,
  MODE_UNAVAILABLE,
  resolveCreateResultSql,
  substituteIds,
  type TouchConditionResponse,
} from "../src/data-conditions";

/**
 * The mutation recipes an application follows with the artifacts the SDK
 * hands it: which check runs when, and what a `false` costs. The SDK never
 * touches the application's database, so the database here is a fake that
 * records the statements it was asked to run.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeClient() {
  return new Arkveil({
    serviceUrl: "http://api.test",
    apiKey: "test-key",
    retryAttempts: 1,
  });
}

/** A transaction that records statements and answers checks from `verdicts`. */
class FakeTx {
  public readonly statements: string[] = [];
  public rolledBack = false;
  public committed = false;

  constructor(
    private readonly verdicts: (sql: string) => boolean = () => true,
  ) {}

  async check(sql: string): Promise<boolean> {
    this.statements.push(sql);
    return this.verdicts(sql);
  }

  async run(sql: string): Promise<string[]> {
    this.statements.push(sql);
    return [];
  }

  rollback(): "rolled back" {
    this.rolledBack = true;
    return "rolled back";
  }

  commit(): "committed" {
    this.committed = true;
    return "committed";
  }
}

const DATASET = "billing.public.payments";
const USER = { id: "u1" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("named-rows recipes", () => {
  it("CREATE: insert, then fill the {{ids}} template with the inserted ids and check", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          resultSql: `SELECT NOT EXISTS (SELECT 1 FROM p WHERE id IN ({{ids}}) AND amount > 100)`,
          mode: "NORMAL",
        }),
      ),
    );
    const tx = new FakeTx();

    const checks = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "CREATE",
    });

    await tx.run("INSERT INTO payments (amount) VALUES (50) RETURNING id");
    const insertedIds = [7, 8];
    const allowed = await tx.check(resolveCreateResultSql(checks, insertedIds));
    allowed ? tx.commit() : tx.rollback();

    expect(tx.statements).toEqual([
      "INSERT INTO payments (amount) VALUES (50) RETURNING id",
      `SELECT NOT EXISTS (SELECT 1 FROM p WHERE id IN ('7', '8') AND amount > 100)`,
    ]);
    expect(tx.committed).toBe(true);
  });

  it("CREATE: a false post-state check rolls the insert back", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          resultSql: `SELECT check_result({{ids}})`,
          mode: "NORMAL",
        }),
      ),
    );
    const tx = new FakeTx(() => false);

    const checks = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "CREATE",
    });
    await tx.run("INSERT INTO payments (amount) VALUES (5000)");
    const allowed = await tx.check(resolveCreateResultSql(checks, ["7"]));
    if (!allowed) tx.rollback();

    expect(tx.rolledBack).toBe(true);
  });

  it("CREATE: a fail-closed response yields a check that cannot pass", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );

    const checks = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "CREATE",
    });

    expect(resolveCreateResultSql(checks, ["7"])).toBe("SELECT FALSE");
  });

  it("UPDATE: pre-state check, mutation, post-state check — in that order", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          touchSql: "SELECT touch_ok()",
          resultSql: "SELECT result_ok()",
          mode: "NORMAL",
        }),
      ),
    );
    const tx = new FakeTx();

    const { touchSql, resultSql } = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "UPDATE",
      ids: [42],
    });

    if (await tx.check(touchSql!)) {
      await tx.run("UPDATE payments SET amount = 10 WHERE id = 42");
      (await tx.check(resultSql!)) ? tx.commit() : tx.rollback();
    }

    expect(tx.statements).toEqual([
      "SELECT touch_ok()",
      "UPDATE payments SET amount = 10 WHERE id = 42",
      "SELECT result_ok()",
    ]);
    expect(tx.committed).toBe(true);
  });

  it("UPDATE: a false pre-state check stops the mutation from running at all", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          touchSql: "SELECT touch_ok()",
          resultSql: "SELECT result_ok()",
          mode: "NORMAL",
        }),
      ),
    );
    const tx = new FakeTx((sql) => sql !== "SELECT touch_ok()");

    const { touchSql } = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "UPDATE",
      ids: [42],
    });
    if (!(await tx.check(touchSql!))) tx.rollback();

    expect(tx.statements).toEqual(["SELECT touch_ok()"]);
    expect(tx.rolledBack).toBe(true);
  });

  it("UPDATE: a false post-state check rolls the applied mutation back", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          touchSql: "SELECT touch_ok()",
          resultSql: "SELECT result_ok()",
          mode: "NORMAL",
        }),
      ),
    );
    const tx = new FakeTx((sql) => sql !== "SELECT result_ok()");

    const { touchSql, resultSql } = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "UPDATE",
      ids: [42],
    });
    if (await tx.check(touchSql!)) {
      await tx.run("UPDATE payments SET amount = 10 WHERE id = 42");
      if (!(await tx.check(resultSql!))) tx.rollback();
    }

    expect(tx.statements).toHaveLength(3);
    expect(tx.rolledBack).toBe(true);
    expect(tx.committed).toBe(false);
  });

  it("DELETE: the pre-state check is the whole of it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ touchSql: "SELECT touch_ok()", mode: "NORMAL" }),
      ),
    );
    const tx = new FakeTx();

    const checks = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "DELETE",
      ids: [42],
    });
    if (await tx.check(checks.touchSql!)) {
      await tx.run("DELETE FROM payments WHERE id = 42");
      tx.commit();
    }

    expect(checks.resultSql).toBeUndefined();
    expect(tx.statements).toEqual([
      "SELECT touch_ok()",
      "DELETE FROM payments WHERE id = 42",
    ]);
  });

  it("a mutation targeting no rows runs no request and no checks", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tx = new FakeTx();

    const checks = await makeClient().buildWriteChecks({
      datasetCode: DATASET,
      user: USER,
      context: {},
      operation: "DELETE",
      ids: [],
    });

    expect(checks.mode).toBe(MODE_NO_OP);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(tx.statements).toEqual([]);
  });
});

describe("bulk recipes (conditions/touch)", () => {
  // The stop and the recipes of the README, with the words of a fake database.
  function decided({
    touchCondition,
    resultSql,
    mode,
    reason,
  }: TouchConditionResponse) {
    return !(
      mode === MODE_UNAVAILABLE ||
      resultSql === DENY_SQL ||
      (touchCondition === DENY_CONDITION && reason)
    );
  }

  async function bulkDelete(tx: FakeTx) {
    const touch = await makeClient().buildTouchCondition({
      datasetCode: DATASET,
      user: USER,
      context: {},
      alias: "p",
      operation: "DELETE",
    });
    if (!decided(touch)) return "no decision";
    await tx.run(
      `DELETE FROM payments p WHERE p.status = 'draft' AND (${touch.touchCondition})`,
    );
    return tx.commit();
  }

  it("DELETE: composing the touch condition into WHERE is the whole recipe", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      jsonResponse({ touchCondition: `"p"."owner_id" = 'u1'`, mode: "NORMAL" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const tx = new FakeTx();

    expect(await bulkDelete(tx)).toBe("committed");
    expect(tx.statements).toEqual([
      `DELETE FROM payments p WHERE p.status = 'draft' AND ("p"."owner_id" = 'u1')`,
    ]);
    // One request: a delete has no result phase to ask about.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://api.test/api/v1/abac/conditions/touch",
    );
  });

  async function bulkUpdate(
    tx: FakeTx,
    updatedIds: string[],
    rowCount = updatedIds.length,
  ) {
    const touch = await makeClient().buildTouchCondition({
      datasetCode: DATASET,
      user: USER,
      context: {},
      alias: "p",
      operation: "UPDATE",
    });
    if (!decided(touch)) return "no decision";
    await tx.run(
      `UPDATE public.payments p SET amount = 10 WHERE p.status = 'draft' AND (${touch.touchCondition}) RETURNING p.id`,
    );
    if (rowCount !== updatedIds.length) return tx.rollback();
    if (updatedIds.length === 0) return tx.commit();
    return (await tx.check(substituteIds(touch.resultSql, updatedIds)))
      ? tx.commit()
      : tx.rollback();
  }

  function answers(body: object) {
    const fetchMock = vi.fn(async (_url: string) =>
      jsonResponse({ mode: "NORMAL", ...body }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const UPDATE = `UPDATE public.payments p SET amount = 10 WHERE p.status = 'draft' AND ("p"."owner_id" = 'u1') RETURNING p.id`;
  const bothParts = {
    touchCondition: `"p"."owner_id" = 'u1'`,
    resultSql: "SELECT result_ok({{ids}})",
  };

  it("UPDATE: both parts come from one answer", async () => {
    const fetchMock = answers(bothParts);
    const tx = new FakeTx();

    expect(await bulkUpdate(tx, ["42", "o'brien"])).toBe("committed");
    expect(tx.statements).toEqual([
      UPDATE,
      "SELECT result_ok('42', 'o''brien')",
    ]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://api.test/api/v1/abac/conditions/touch",
    ]);
  });

  it("UPDATE: a false post-state check rolls the whole bulk update back", async () => {
    answers(bothParts);
    const tx = new FakeTx(() => false);

    expect(await bulkUpdate(tx, ["42"])).toBe("rolled back");
  });

  it("UPDATE: no returned row needs no check, and a changed row that is not returned rolls back", async () => {
    answers(bothParts);
    const tx = new FakeTx();

    expect(await bulkUpdate(tx, [])).toBe("committed");
    expect(await bulkUpdate(tx, [], 3)).toBe("rolled back");
    expect(tx.statements).toEqual([UPDATE, UPDATE]);
  });

  it("without a decision no statement runs", async () => {
    const tx = new FakeTx();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );
    expect(await bulkUpdate(tx, [])).toBe("no decision");
    expect(await bulkDelete(tx)).toBe("no decision");

    answers({
      touchCondition: "FALSE",
      resultSql: "SELECT FALSE",
      reason: "METADATA_MISSING",
    });
    expect(await bulkUpdate(tx, [])).toBe("no decision");

    answers({ touchCondition: "FALSE", reason: "METADATA_MISSING" });
    expect(await bulkDelete(tx)).toBe("no decision");

    // The policies of the condition broke, those of the check did not.
    const broken = { touchCondition: "FALSE", reason: "EVALUATION_ERROR" };
    answers({ ...broken, resultSql: bothParts.resultSql });
    expect(await bulkUpdate(tx, [])).toBe("no decision");
    answers(broken);
    expect(await bulkDelete(tx)).toBe("no decision");

    expect(tx.statements).toEqual([]);
  });

  it("a decision goes on: no policy admits the user, a model is stale, a filter broke beside one that holds", async () => {
    const { resultSql, touchCondition } = bothParts;
    for (const answer of [
      { touchCondition: "FALSE" },
      { touchCondition, mode: "MIRROR_STALE" },
      { touchCondition, reason: "EVALUATION_ERROR" },
    ]) {
      const tx = new FakeTx();
      answers({ ...answer, resultSql });
      expect(await bulkUpdate(tx, [])).toBe("committed");
      answers(answer);
      expect(await bulkDelete(tx)).toBe("committed");
      expect(tx.statements).toHaveLength(2);
    }
  });
});

describe("several operations in one transaction (conditions/write-templates)", () => {
  // The order of the README, with the words of a fake database.
  async function save(tx: FakeTx, addedIds: number[], removedIds: number[]) {
    const checks = await makeClient().buildWriteTemplates({
      datasetCode: "shop.public.order_line",
      user: USER,
      context: {},
      operations: ["CREATE", "DELETE"],
    });
    if (addedIds.length > 0) {
      await tx.run("INSERT");
      const { resultSql } = checks.create;
      if (!(await tx.check(substituteIds(resultSql, addedIds)))) {
        return tx.rollback();
      }
    }
    if (removedIds.length > 0) {
      const { touchSql } = checks.delete;
      if (!(await tx.check(substituteIds(touchSql, removedIds)))) {
        return tx.rollback();
      }
      await tx.run("DELETE");
    }
    return tx.commit();
  }

  const answer = {
    create: { resultSql: "SELECT added({{ids}})" },
    delete: { touchSql: "SELECT removable({{ids}})" },
    mode: "NORMAL",
  };

  it("one answer has the checks of both statements", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(answer));
    vi.stubGlobal("fetch", fetchMock);
    const tx = new FakeTx();

    expect(await save(tx, [7], [1, 2])).toBe("committed");
    expect(tx.statements).toEqual([
      "INSERT",
      "SELECT added('7')",
      "SELECT removable('1', '2')",
      "DELETE",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a false check stops before the next statement", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(answer)),
    );
    const tx = new FakeTx((sql) => !sql.includes("removable"));

    expect(await save(tx, [7], [1])).toBe("rolled back");
    expect(tx.statements).not.toContain("DELETE");
  });

  it.each([
    ["a stopped server", () => Promise.reject(new Error("refused"))],
    ["an older server", async () => jsonResponse({}, 404)],
    [
      "a server without the dataset",
      async () =>
        jsonResponse({
          create: { resultSql: DENY_SQL },
          delete: { touchSql: DENY_SQL },
          mode: "NORMAL",
          reason: "METADATA_MISSING",
        }),
    ],
  ])("%s ends in a false check, and nothing stays", async (_label, respond) => {
    vi.stubGlobal("fetch", vi.fn(respond));
    const tx = new FakeTx((sql) => sql !== DENY_SQL);

    expect(await save(tx, [7], [])).toBe("rolled back");
    expect(await save(tx, [], [1])).toBe("rolled back");
    expect(tx.statements).toEqual(["INSERT", DENY_SQL, DENY_SQL]);
  });
});
