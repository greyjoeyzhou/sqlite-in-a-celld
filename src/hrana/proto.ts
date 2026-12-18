// Hrana JSON wire types (subset used by @libsql/client, Drizzle and Kysely).
// Spec: https://github.com/tursodatabase/libsql/blob/main/docs/HRANA_3_SPEC.md

export type Value =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

export interface NamedArg {
  name: string;
  value: Value;
}

export interface Stmt {
  sql?: string;
  sql_id?: number;
  args?: Value[];
  named_args?: NamedArg[];
  want_rows?: boolean;
}

export type BatchCond =
  | { type: "ok"; step: number }
  | { type: "error"; step: number }
  | { type: "not"; cond: BatchCond }
  | { type: "and"; conds: BatchCond[] }
  | { type: "or"; conds: BatchCond[] }
  | { type: "is_autocommit" };

export interface BatchStep {
  condition?: BatchCond | null;
  stmt: Stmt;
}

export interface Batch {
  steps: BatchStep[];
}

export interface Col {
  name: string | null;
  decltype: string | null;
}

export interface StmtResult {
  cols: Col[];
  rows: Value[][];
  affected_row_count: number;
  last_insert_rowid: string | null;
  rows_read?: number;
  rows_written?: number;
  query_duration_ms?: number;
}

export interface HranaError {
  message: string;
  code?: string;
}

export interface BatchResult {
  step_results: (StmtResult | null)[];
  step_errors: (HranaError | null)[];
}

export type CursorEntry =
  | { type: "step_begin"; step: number; cols: Col[] }
  | { type: "step_end"; affected_row_count: number; last_insert_rowid: string | null }
  | { type: "step_error"; step: number; error: HranaError }
  | { type: "row"; row: Value[] }
  | { type: "error"; error: HranaError };

/** An error that becomes a Hrana `Error` object (response_error / step error). */
export class ProtocolError extends Error {
  constructor(message: string, public code: string = "SQLITE_ERROR") {
    super(message);
  }
  toHrana(): HranaError {
    return { message: this.message, code: this.code };
  }
}

export const INTERACTIVE_TX_MESSAGE =
  "Interactive transactions are not supported by this server (batch-only). " +
  "Use client.batch([...]) / Drizzle db.batch([...]) for atomic multi-statement writes, " +
  "or conditional SQL (UPDATE ... WHERE version = ?, INSERT ... ON CONFLICT DO UPDATE, RETURNING).";

export const INTERACTIVE_TX_CODE = "INTERACTIVE_TRANSACTION_UNSUPPORTED";
