import { describe, expect, it } from "vitest";
import { Engine } from "../src/hrana/engine";
import { INTERACTIVE_TX_CODE, type Batch, type Stmt, type Value } from "../src/hrana/proto";
import { classify, rewriteParams, splitStatements } from "../src/hrana/sql";
import { nodeSqliteBackend } from "./sqlite-backend";

const text = (value: string): Value => ({ type: "text", value });
const int = (n: number): Value => ({ type: "integer", value: String(n) });
const s = (sql: string, args?: Value[]): Stmt => ({ sql, args });

function setup() {
  const backend = nodeSqliteBackend();
  const engine = new Engine(backend);
  const sqls = new Map<number, string>();
  engine.execute(s("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)"), sqls);
  const count = () => Number((engine.execute(s("SELECT count(*) FROM t"), sqls).rows[0][0] as { value: string }).value);
  return { engine, sqls, count };
}

// The batch @libsql/client sends for client.batch([...], "write") on Hrana 3.
function libsqlBatch(stmts: Stmt[]): Batch {
  const steps: Batch["steps"] = [{ stmt: s("BEGIN IMMEDIATE") }];
  stmts.forEach((stmt, i) => {
    steps.push({
      stmt,
      condition: { type: "and", conds: [{ type: "ok", step: i }, { type: "not", cond: { type: "is_autocommit" } }] },
    });
  });
  const last = steps.length - 1;
  steps.push({
    stmt: s("COMMIT"),
    condition: { type: "and", conds: [{ type: "ok", step: last }, { type: "not", cond: { type: "is_autocommit" } }] },
  });
  steps.push({ stmt: s("ROLLBACK"), condition: { type: "not", cond: { type: "ok", step: last + 1 } } });
  return { steps };
}

describe("sql lexer", () => {
  it("classifies transaction control", () => {
    expect(classify("  -- hi\n begin immediate")).toBe("begin");
    expect(classify("END TRANSACTION")).toBe("commit");
    expect(classify("ROLLBACK")).toBe("rollback");
    expect(classify("ROLLBACK TO sp1")).toBe("savepoint");
    expect(classify("SELECT 'BEGIN'")).toBe("read");
    expect(classify("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x")).toBe("write");
  });
  it("splits scripts, keeping trigger bodies whole", () => {
    const parts = splitStatements(
      "CREATE TABLE a(x); CREATE TRIGGER tr AFTER INSERT ON a BEGIN INSERT INTO a VALUES (1); END; SELECT ';'",
    );
    expect(parts).toHaveLength(3);
    expect(parts[1]).toContain("END;");
  });
  it("rewrites parameters with SQLite numbering", () => {
    const r = rewriteParams("SELECT :a, ?, ?5, :a, $b, '?' -- ?\n");
    expect(r.sql).toBe("SELECT ?, ?, ?, ?, ?, '?' -- ?\n");
    expect(r.refs.map((x) => x.index)).toEqual([1, 2, 5, 1, 6]);
  });
});

describe("engine", () => {
  it("executes with positional and named args", () => {
    const { engine, sqls } = setup();
    const ins = engine.execute(s("INSERT INTO t (name) VALUES (?)", [text("a")]), sqls);
    expect(ins.affected_row_count).toBe(1);
    expect(ins.last_insert_rowid).toBe("1");
    const sel = engine.execute(
      { sql: "SELECT id, name FROM t WHERE name = :name", named_args: [{ name: "name", value: text("a") }] },
      sqls,
    );
    expect(sel.cols.map((c) => c.name)).toEqual(["id", "name"]);
    expect(sel.rows).toEqual([[int(1), text("a")]]);
    expect(sel.affected_row_count).toBe(0);
  });

  it("rejects BEGIN outside a batch with a clear error", () => {
    const { engine, sqls } = setup();
    expect(() => engine.execute(s("BEGIN"), sqls)).toThrow(/batch/);
    try {
      engine.execute(s("BEGIN"), sqls);
    } catch (e) {
      expect((e as { code: string }).code).toBe(INTERACTIVE_TX_CODE);
    }
  });

  it("commits a libsql-style batch atomically", () => {
    const { engine, sqls, count } = setup();
    const r = engine.batch(libsqlBatch([s("INSERT INTO t (name) VALUES ('a')"), s("INSERT INTO t (name) VALUES ('b')")]), sqls);
    expect(r.step_errors.every((e) => e === null)).toBe(true);
    expect(count()).toBe(2);
  });

  it("rolls back a libsql-style batch when a step fails", () => {
    const { engine, sqls, count } = setup();
    const r = engine.batch(
      libsqlBatch([s("INSERT INTO t (name) VALUES ('a')"), s("INSERT INTO t (name) VALUES ('a')")]),
      sqls,
    );
    expect(r.step_errors[2]?.message).toMatch(/UNIQUE/);
    expect(r.step_results[3]).toBeNull(); // COMMIT skipped
    expect(r.step_results[4]).not.toBeNull(); // ROLLBACK ran
    expect(count()).toBe(0);
  });

  it("rejects a batch that would leave a transaction open (interactive transaction)", () => {
    const { engine, sqls, count } = setup();
    const r = engine.batch(
      {
        steps: [
          { stmt: s("BEGIN DEFERRED") },
          { stmt: s("INSERT INTO t (name) VALUES ('x')"), condition: { type: "ok", step: 0 } },
        ],
      },
      sqls,
    );
    expect(r.step_errors[0]?.code).toBe(INTERACTIVE_TX_CODE);
    expect(r.step_results[1]).toBeNull();
    expect(count()).toBe(0);
  });

  it("keeps autocommit steps of a plain batch independent", () => {
    const { engine, sqls, count } = setup();
    const r = engine.batch(
      { steps: [{ stmt: s("INSERT INTO t (name) VALUES ('a')") }, { stmt: s("INSERT INTO nope VALUES (1)") }] },
      sqls,
    );
    expect(r.step_errors[1]).not.toBeNull();
    expect(count()).toBe(1);
  });

  it("evaluates error/or conditions and is_autocommit", () => {
    const { engine, sqls } = setup();
    const r = engine.batch(
      {
        steps: [
          { stmt: s("SELECT * FROM nope") },
          { stmt: s("SELECT 1"), condition: { type: "error", step: 0 } },
          { stmt: s("SELECT 2"), condition: { type: "or", conds: [{ type: "ok", step: 0 }, { type: "is_autocommit" }] } },
          { stmt: s("SELECT 3"), condition: { type: "ok", step: 0 } },
        ],
      },
      sqls,
    );
    expect(r.step_results.map((x) => x !== null)).toEqual([false, true, true, false]);
  });

  it("uses stored SQL", () => {
    const { engine, sqls } = setup();
    sqls.set(7, "SELECT ? + 1");
    expect(engine.execute({ sql_id: 7, args: [int(41)] }, sqls).rows[0][0]).toEqual(int(42));
  });

  it("renders cursor entries", () => {
    const { engine, sqls } = setup();
    const entries = engine.batchToCursorEntries({ steps: [{ stmt: s("SELECT 1 AS a UNION ALL SELECT 2") }, { stmt: s("SELECT * FROM nope") }] }, sqls);
    expect(entries.map((e) => e.type)).toEqual(["step_begin", "row", "row", "step_end", "step_error"]);
  });
});
