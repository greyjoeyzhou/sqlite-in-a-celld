// Hrana request dispatch for the WebSocket and HTTP variants. Transport and
// auth live in the Durable Object; this file maps requests onto the Engine.

import { Engine, type SqlStore } from "./engine";
import { ProtocolError, type Batch, type CursorEntry, type Stmt } from "./proto";

// ---------------------------------------------------------------- WebSocket

export interface WsConnState {
  authed: boolean;
  version: number;
  streams: Set<number>;
  /** Stored SQL is per connection in the WebSocket variant. */
  sqls: SqlStore;
  cursors: Map<number, { entries: CursorEntry[]; pos: number }>;
}

export function newWsConnState(version: number): WsConnState {
  return { authed: false, version, streams: new Set(), sqls: new Map(), cursors: new Map() };
}

// deno-lint-ignore no-explicit-any
type Json = any;

function needStream(st: WsConnState, id: unknown): void {
  if (typeof id !== "number" || !st.streams.has(id)) {
    throw new ProtocolError(`Stream ${String(id)} is not open`, "STREAM_NOT_FOUND");
  }
}

function needVersion(st: WsConnState, min: number, what: string): void {
  if (st.version < min) throw new ProtocolError(`${what} requires Hrana ${min}`, "HRANA_PROTO_ERROR");
}

/** Handle one `request` message body; returns the `response` object. */
export function handleWsRequest(engine: Engine, st: WsConnState, req: Json): Json {
  switch (req?.type) {
    case "open_stream":
      if (st.streams.has(req.stream_id)) throw new ProtocolError("Stream id already in use", "HRANA_PROTO_ERROR");
      st.streams.add(req.stream_id);
      return { type: "open_stream" };
    case "close_stream":
      st.streams.delete(req.stream_id);
      return { type: "close_stream" };
    case "execute":
      needStream(st, req.stream_id);
      return { type: "execute", result: engine.execute(req.stmt as Stmt, st.sqls) };
    case "batch":
      needStream(st, req.stream_id);
      return { type: "batch", result: engine.batch(req.batch as Batch, st.sqls) };
    case "sequence":
      needVersion(st, 2, "sequence");
      needStream(st, req.stream_id);
      engine.sequence(req, st.sqls);
      return { type: "sequence" };
    case "describe":
      needVersion(st, 2, "describe");
      throw new ProtocolError("describe is not supported yet", "NOT_SUPPORTED");
    case "store_sql":
      needVersion(st, 2, "store_sql");
      if (st.sqls.has(req.sql_id)) throw new ProtocolError("SQL id already in use", "HRANA_PROTO_ERROR");
      st.sqls.set(req.sql_id, String(req.sql));
      return { type: "store_sql" };
    case "close_sql":
      st.sqls.delete(req.sql_id);
      return { type: "close_sql" };
    case "get_autocommit":
      needVersion(st, 3, "get_autocommit");
      needStream(st, req.stream_id);
      // No transaction ever outlives a request on this server.
      return { type: "get_autocommit", is_autocommit: true };
    case "open_cursor": {
      needVersion(st, 3, "open_cursor");
      needStream(st, req.stream_id);
      if (st.cursors.has(req.cursor_id)) throw new ProtocolError("Cursor id already in use", "HRANA_PROTO_ERROR");
      st.cursors.set(req.cursor_id, { entries: engine.batchToCursorEntries(req.batch as Batch, st.sqls), pos: 0 });
      return { type: "open_cursor" };
    }
    case "fetch_cursor": {
      const c = st.cursors.get(req.cursor_id);
      if (!c) throw new ProtocolError(`Cursor ${req.cursor_id} is not open`, "CURSOR_NOT_FOUND");
      const max = Math.max(1, Number(req.max_count) || 1000);
      const entries = c.entries.slice(c.pos, c.pos + max);
      c.pos += entries.length;
      return { type: "fetch_cursor", entries, done: c.pos >= c.entries.length };
    }
    case "close_cursor":
      st.cursors.delete(req.cursor_id);
      return { type: "close_cursor" };
    default:
      throw new ProtocolError(`Unsupported request type ${JSON.stringify(req?.type)}`, "HRANA_PROTO_ERROR");
  }
}

// ---------------------------------------------------------------- HTTP

export interface HttpStreamState {
  sqls: SqlStore;
  seq: number;
  lastUsed: number;
}

/** Handle one StreamRequest of a pipeline. Returns the StreamResponse, or "close". */
export function handlePipelineRequest(engine: Engine, stream: HttpStreamState, req: Json, version: number): Json {
  switch (req?.type) {
    case "close":
      return { type: "close" };
    case "execute":
      return { type: "execute", result: engine.execute(req.stmt as Stmt, stream.sqls) };
    case "batch":
      return { type: "batch", result: engine.batch(req.batch as Batch, stream.sqls) };
    case "sequence":
      engine.sequence(req, stream.sqls);
      return { type: "sequence" };
    case "describe":
      throw new ProtocolError("describe is not supported yet", "NOT_SUPPORTED");
    case "store_sql":
      if (stream.sqls.has(req.sql_id)) throw new ProtocolError("SQL id already in use", "HRANA_PROTO_ERROR");
      stream.sqls.set(req.sql_id, String(req.sql));
      return { type: "store_sql" };
    case "close_sql":
      stream.sqls.delete(req.sql_id);
      return { type: "close_sql" };
    case "get_autocommit":
      if (version < 3) throw new ProtocolError("get_autocommit requires Hrana 3", "HRANA_PROTO_ERROR");
      return { type: "get_autocommit", is_autocommit: true };
    default:
      throw new ProtocolError(`Unsupported request type ${JSON.stringify(req?.type)}`, "HRANA_PROTO_ERROR");
  }
}
