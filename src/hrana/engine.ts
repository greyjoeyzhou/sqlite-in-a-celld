// Executes Hrana statements and batches against a Durable Object SQLite
// database. Batch-only: explicit transactions are allowed only when a batch
// opens *and* closes them (that is how @libsql/client's `batch()` works);
// a BEGIN that would leave a transaction open across round trips is rejected.

import {
  INTERACTIVE_TX_CODE,
  INTERACTIVE_TX_MESSAGE,
  ProtocolError,
  type Batch,
  type BatchCond,
  type BatchResult,
  type CursorEntry,
  type HranaError,
  type Stmt,
  type StmtResult,
} from "./proto";
import { classify, classifyAll, rewriteParams, type StmtKind } from "./sql";
import { decodeValue, encodeValue, type SqlParam } from "./values";

/** The subset of `SqlStorage` / `DurableObjectStorage` the engine needs. */
export interface SqlCursorLike {
  readonly columnNames: string[];
  raw(): Iterable<unknown[]>;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}
export interface SqlBackend {
  exec(sql: string, ...params: SqlParam[]): SqlCursorLike;
  transactionSync<T>(fn: () => T): T;
  /** Current database size in bytes, if known. */
  databaseSize?(): number;
}

export interface EngineOptions {
  /** Reject writes once the database is larger than this (bytes). 0 = no limit. */
  maxDatabaseBytes?: number;
}

/** Stored SQL texts (`store_sql`), per WebSocket connection or HTTP stream. */
export type SqlStore = Map<number, string>;

const EMPTY_RESULT: StmtResult = {
  cols: [],
  rows: [],
  affected_row_count: 0,
  last_insert_rowid: null,
  rows_read: 0,
  rows_written: 0,
};

export function toHranaError(e: unknown): HranaError {
  if (e instanceof ProtocolError) return e.toHrana();
  let message = e instanceof Error ? e.message : String(e);
  const m = /\b(SQLITE_[A-Z_]+)\b/.exec(message);
  // workerd reports "no such table: x: SQLITE_ERROR"; clients prepend the code.
  message = message.replace(/^(SQLITE_[A-Z_]+):\s*/, "").replace(/^SQL error: (prepare SQL cursor: )?/, "").replace(/:\s*SQLITE_[A-Z_]+$/, "");
  return { message, code: m ? m[1] : "SQLITE_ERROR" };
}

export class Engine {
  constructor(
    private db: SqlBackend,
    private opts: EngineOptions = {},
  ) {}

  resolveSql(stmt: { sql?: string | null; sql_id?: number | null }, sqls: SqlStore): string {
    if (stmt.sql !== undefined && stmt.sql !== null) return stmt.sql;
    if (stmt.sql_id !== undefined && stmt.sql_id !== null) {
      const s = sqls.get(stmt.sql_id);
      if (s === undefined) {
        throw new ProtocolError(
          `SQL text ${stmt.sql_id} is not stored on this connection (it may have been lost when the database hibernated; reconnect)`,
          "SQL_NOT_FOUND",
        );
      }
      return s;
    }
    throw new ProtocolError("Statement has neither sql nor sql_id", "HRANA_PROTO_ERROR");
  }

  private bind(sql: string, stmt: Stmt): { sql: string; params: SqlParam[] } {
    const { sql: rewritten, refs } = rewriteParams(sql);
    if (refs.length === 0) {
      if ((stmt.args?.length ?? 0) > 0 || (stmt.named_args?.length ?? 0) > 0) {
        throw new ProtocolError("Statement has arguments but no parameters", "ARGS_INVALID");
      }
      return { sql, params: [] };
    }
    const named = new Map<string, SqlParam>();
    for (const a of stmt.named_args ?? []) {
      const v = decodeValue(a.value);
      if (/^[:@$]/.test(a.name)) named.set(a.name, v);
      else for (const p of [":", "@", "$"]) named.set(p + a.name, v);
    }
    const args = stmt.args ?? [];
    const params = refs.map((r) => {
      if (r.name !== undefined && named.has(r.name)) return named.get(r.name)!;
      const v = args[r.index - 1];
      return v === undefined ? null : decodeValue(v);
    });
    return { sql: rewritten, params };
  }

  private checkQuota(): void {
    const max = this.opts.maxDatabaseBytes ?? 0;
    if (!max || !this.db.databaseSize) return;
    const size = this.db.databaseSize();
    if (size > max) {
      throw new ProtocolError(
        `Database is over its size quota (${size} > ${max} bytes); only reads, DELETE and DROP are allowed`,
        "SQLITE_FULL",
      );
    }
  }

  /** Run one non-transaction-control statement. Throws on SQL error. */
  private runPlain(sql: string, stmt: Stmt): StmtResult {
    const kinds = classifyAll(sql);
    for (const k of kinds) {
      if (k === "begin" || k === "commit" || k === "rollback") {
        throw new ProtocolError(
          "Transaction control statements must be sent as separate statements (one per step)",
          INTERACTIVE_TX_CODE,
        );
      }
      if (k === "savepoint" || k === "release") {
        throw new ProtocolError("SAVEPOINT/RELEASE are not supported (batch-only server)", INTERACTIVE_TX_CODE);
      }
    }
    if (kinds.includes("write") && !/^\s*(DELETE|DROP)\b/i.test(sql)) this.checkQuota();
    const { sql: bound, params } = this.bind(sql, stmt);
    const t0 = Date.now();
    const before = this.db.exec("SELECT total_changes()").raw();
    const beforeChanges = Number([...before][0]?.[0] ?? 0);
    const cursor = this.db.exec(bound, ...params);
    const cols = cursor.columnNames.map((name) => ({ name, decltype: null }));
    const rawRows = [...cursor.raw()];
    const [after] = [...this.db.exec("SELECT total_changes(), last_insert_rowid()").raw()];
    const affected = Number(after[0]) - beforeChanges;
    const wantRows = stmt.want_rows !== false;
    return {
      cols,
      rows: wantRows ? rawRows.map((r) => r.map(encodeValue)) : [],
      affected_row_count: affected,
      last_insert_rowid: affected > 0 ? String(after[1]) : null,
      rows_read: cursor.rowsRead,
      rows_written: cursor.rowsWritten,
      query_duration_ms: Date.now() - t0,
    };
  }

  /** Hrana `execute` outside a batch. There is never an open transaction. */
  execute(stmt: Stmt, sqls: SqlStore): StmtResult {
    const sql = this.resolveSql(stmt, sqls);
    switch (classify(sql)) {
      case "begin":
        throw new ProtocolError(INTERACTIVE_TX_MESSAGE, INTERACTIVE_TX_CODE);
      case "commit":
        throw new ProtocolError("cannot commit - no transaction is active", "SQLITE_ERROR");
      case "rollback":
        throw new ProtocolError("cannot rollback - no transaction is active", "SQLITE_ERROR");
      case "savepoint":
      case "release":
        throw new ProtocolError("SAVEPOINT/RELEASE are not supported (batch-only server)", INTERACTIVE_TX_CODE);
      case "empty":
        return { ...EMPTY_RESULT };
    }
    return this.db.transactionSync(() => this.runPlain(sql, stmt));
  }

  /** Hrana `sequence`: run a script, discard results. */
  sequence(req: { sql?: string | null; sql_id?: number | null }, sqls: SqlStore): void {
    const sql = this.resolveSql(req, sqls);
    for (const k of classifyAll(sql)) {
      if (k === "begin") throw new ProtocolError(INTERACTIVE_TX_MESSAGE, INTERACTIVE_TX_CODE);
      if (k !== "read" && k !== "write") {
        throw new ProtocolError("Transaction control is not supported in sequence (batch-only server)", INTERACTIVE_TX_CODE);
      }
    }
    this.db.transactionSync(() => {
      this.db.exec(sql);
    });
  }

  /** Hrana `batch`. */
  batch(batch: Batch, sqls: SqlStore): BatchResult {
    const steps = batch.steps ?? [];
    const n = steps.length;
    const results: (StmtResult | null)[] = new Array(n).fill(null);
    const errors: (HranaError | null)[] = new Array(n).fill(null);
    // Resolve and classify up front so a BEGIN can check that the batch closes it.
    const sqlTexts: (string | null)[] = [];
    const kinds: (StmtKind | null)[] = [];
    for (const step of steps) {
      try {
        const s = this.resolveSql(step.stmt, sqls);
        sqlTexts.push(s);
        kinds.push(classify(s));
      } catch (e) {
        sqlTexts.push(null);
        kinds.push(null);
        void e;
      }
    }
    const evalCond = (c: BatchCond | null | undefined, inTx: boolean): boolean => {
      if (!c) return true;
      switch (c.type) {
        case "ok":
          return results[c.step] !== null && results[c.step] !== undefined;
        case "error":
          return errors[c.step] !== null && errors[c.step] !== undefined;
        case "not":
          return !evalCond(c.cond, inTx);
        case "and":
          return c.conds.every((x) => evalCond(x, inTx));
        case "or":
          return c.conds.some((x) => evalCond(x, inTx));
        case "is_autocommit":
          return !inTx;
        default:
          throw new ProtocolError(`Unknown batch condition ${(c as { type: string }).type}`, "HRANA_PROTO_ERROR");
      }
    };
    const ROLLBACK = Symbol("rollback");
    let i = 0;

    // Runs steps from `i` until the end, or (when inTx) until COMMIT/ROLLBACK.
    const runRange = (inTx: boolean): "commit" | "rollback" | "end" => {
      while (i < n) {
        const idx = i++;
        const step = steps[idx];
        if (!evalCond(step.condition, inTx)) continue;
        const sql = sqlTexts[idx];
        const kind = kinds[idx];
        if (sql === null || kind === null) {
          try {
            this.resolveSql(step.stmt, sqls);
          } catch (e) {
            errors[idx] = toHranaError(e);
          }
          continue;
        }
        if (kind === "begin") {
          if (inTx) {
            errors[idx] = { message: "cannot start a transaction within a transaction", code: "SQLITE_ERROR" };
            continue;
          }
          const closes = kinds.slice(idx + 1).some((k) => k === "commit" || k === "rollback");
          if (!closes) {
            errors[idx] = { message: INTERACTIVE_TX_MESSAGE, code: INTERACTIVE_TX_CODE };
            continue;
          }
          results[idx] = { ...EMPTY_RESULT };
          try {
            this.db.transactionSync(() => {
              const end = runRange(true);
              if (end !== "commit") throw ROLLBACK;
            });
          } catch (e) {
            if (e !== ROLLBACK) throw e;
          }
          continue;
        }
        if (kind === "commit" || kind === "rollback") {
          if (!inTx) {
            errors[idx] = {
              message: `cannot ${kind} - no transaction is active`,
              code: "SQLITE_ERROR",
            };
            continue;
          }
          results[idx] = { ...EMPTY_RESULT };
          return kind;
        }
        if (kind === "savepoint" || kind === "release") {
          errors[idx] = { message: "SAVEPOINT/RELEASE are not supported (batch-only server)", code: INTERACTIVE_TX_CODE };
          continue;
        }
        if (kind === "empty") {
          results[idx] = { ...EMPTY_RESULT };
          continue;
        }
        try {
          results[idx] = this.runPlain(sql, step.stmt);
        } catch (e) {
          errors[idx] = toHranaError(e);
        }
      }
      return "end";
    };

    this.db.transactionSync(() => {
      runRange(false);
    });
    return { step_results: results, step_errors: errors };
  }

  /** Run a batch and render it as Hrana cursor entries (v3 cursors). */
  batchToCursorEntries(batch: Batch, sqls: SqlStore): CursorEntry[] {
    let res: BatchResult;
    try {
      res = this.batch(batch, sqls);
    } catch (e) {
      return [{ type: "error", error: toHranaError(e) }];
    }
    const entries: CursorEntry[] = [];
    res.step_results.forEach((r, step) => {
      const err = res.step_errors[step];
      if (err) {
        entries.push({ type: "step_error", step, error: err });
      } else if (r) {
        entries.push({ type: "step_begin", step, cols: r.cols });
        for (const row of r.rows) entries.push({ type: "row", row });
        entries.push({
          type: "step_end",
          affected_row_count: r.affected_row_count,
          last_insert_rowid: r.last_insert_rowid,
        });
      }
    });
    return entries;
  }
}
