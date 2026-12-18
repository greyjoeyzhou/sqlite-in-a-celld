// A node:sqlite stand-in for the Durable Object SQL API, so the engine can be
// unit tested without a Workers runtime. Like the DO API it refuses explicit
// transaction statements and offers a nestable transactionSync().
import { DatabaseSync } from "node:sqlite";
import type { SqlBackend, SqlCursorLike } from "../src/hrana/engine";
import type { SqlParam } from "../src/hrana/values";
import { classifyAll, splitStatements } from "../src/hrana/sql";

export function nodeSqliteBackend(): SqlBackend & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  let depth = 0;
  return {
    db,
    exec(sql: string, ...params: SqlParam[]): SqlCursorLike {
      if (classifyAll(sql).some((k) => k !== "read" && k !== "write")) {
        throw new Error("To execute a transaction, please use the state.storage.transaction() API: SQLITE_AUTH");
      }
      if (splitStatements(sql).length > 1) {
        db.exec(sql);
        return { columnNames: [], raw: () => [], rowsRead: 0, rowsWritten: 0 };
      }
      const stmt = db.prepare(sql);
      stmt.setReturnArrays(true);
      const args = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const columnNames = stmt.columns().map((c) => c.name);
      const rows = columnNames.length ? (stmt.all(...args) as unknown as unknown[][]) : (stmt.run(...args), []);
      return { columnNames, raw: () => rows, rowsRead: rows.length, rowsWritten: 0 };
    },
    transactionSync<T>(fn: () => T): T {
      const name = `sp${depth++}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const r = fn();
        db.exec(`RELEASE ${name}`);
        return r;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      } finally {
        depth--;
      }
    },
  };
}
