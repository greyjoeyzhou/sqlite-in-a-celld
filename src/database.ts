// One Durable Object (a celld "cell") per database. It owns the SQLite file,
// speaks Hrana over hibernatable WebSockets and over HTTP pipelines, and
// checks the per-database token.

import { DurableObject } from "cloudflare:workers";
import { bearer, safeEqual, sha256Hex } from "./auth";
import { Engine, toHranaError, type SqlBackend } from "./hrana/engine";
import { ProtocolError } from "./hrana/proto";
import {
  handlePipelineRequest,
  handleWsRequest,
  newWsConnState,
  type HttpStreamState,
  type WsConnState,
} from "./hrana/session";
import type { SqlParam } from "./hrana/values";
import type { Env } from "./env";

interface Meta {
  id: string;
  tokenHash: string;
  label: string | null;
  createdAt: number;
}

interface WsAttachment {
  authed: boolean;
  version: number;
  streams: number[];
}

const META_KEY = "__celld_sqlite_meta";
const HTTP_STREAM_IDLE_MS = 5 * 60 * 1000;
const WS_SUBPROTOCOLS: [string, number][] = [
  ["hrana3", 3],
  ["hrana2", 2],
  ["hrana1", 1],
];

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function httpError(status: number, message: string, code?: string): Response {
  return json({ error: { message, code } }, status);
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Database extends DurableObject<Env> {
  private engine: Engine;
  private meta: Meta | null | undefined = undefined;
  private conns = new Map<WebSocket, WsConnState>();
  private chains = new Map<WebSocket, Promise<void>>();
  private httpStreams = new Map<string, HttpStreamState>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const backend: SqlBackend = {
      exec: (q: string, ...p: SqlParam[]) => sql.exec(q, ...p),
      transactionSync: <T>(fn: () => T) => ctx.storage.transactionSync(fn),
      databaseSize: () => sql.databaseSize,
    };
    this.engine = new Engine(backend, { maxDatabaseBytes: Number(env.MAX_DB_BYTES ?? 0) || 0 });
  }

  private async getMeta(): Promise<Meta | null> {
    if (this.meta === undefined) this.meta = (await this.ctx.storage.get<Meta>(META_KEY)) ?? null;
    return this.meta;
  }

  private async checkToken(token: string | null | undefined): Promise<boolean> {
    const meta = await this.getMeta();
    if (!meta || !token) return false;
    return safeEqual(await sha256Hex(token), meta.tokenHash);
  }

  // ------------------------------------------------------------ control RPC

  async init(id: string, tokenHash: string, label: string | null): Promise<void> {
    if (await this.getMeta()) throw new Error(`database ${id} already exists`);
    const meta: Meta = { id, tokenHash, label, createdAt: Date.now() };
    await this.ctx.storage.put(META_KEY, meta);
    this.meta = meta;
  }

  async info(): Promise<{ id: string; label: string | null; createdAt: number; sizeBytes: number } | null> {
    const meta = await this.getMeta();
    if (!meta) return null;
    return { id: meta.id, label: meta.label, createdAt: meta.createdAt, sizeBytes: this.ctx.storage.sql.databaseSize };
  }

  async rotateToken(tokenHash: string): Promise<boolean> {
    const meta = await this.getMeta();
    if (!meta) return false;
    this.meta = { ...meta, tokenHash };
    await this.ctx.storage.put(META_KEY, this.meta);
    // Drop connections authenticated with the old token.
    for (const ws of this.ctx.getWebSockets()) ws.close(1008, "token rotated");
    this.httpStreams.clear();
    return true;
  }

  async destroy(): Promise<boolean> {
    const meta = await this.getMeta();
    if (!meta) return false;
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, "database deleted");
    this.httpStreams.clear();
    await this.ctx.storage.deleteAll();
    this.meta = null;
    return true;
  }

  // ------------------------------------------------------------ data plane

  async fetch(req: Request): Promise<Response> {
    if (!(await this.getMeta())) return httpError(404, "database not found", "DATABASE_NOT_FOUND");
    // The Worker rewrites the URL to https://db/<suffix>.
    const suffix = new URL(req.url).pathname.replace(/^\/+/, "").replace(/\/+$/, "");

    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") return this.acceptWs(req);

    if (req.method === "GET") {
      if (suffix === "" || suffix === "v2" || suffix === "v3") return new Response("ok\n");
      return httpError(404, "not found");
    }
    if (req.method === "POST") {
      const m = /^(v2|v3)\/(pipeline|cursor)$/.exec(suffix);
      if (m) {
        if (!(await this.checkToken(bearer(req)))) return httpError(401, "invalid or missing token", "UNAUTHORIZED");
        const version = m[1] === "v3" ? 3 : 2;
        if (m[2] === "pipeline") return this.pipeline(req, version);
        if (version === 3) return this.cursor(req);
      }
    }
    return httpError(404, "not found");
  }

  // ---- HTTP

  private gcHttpStreams(): void {
    const now = Date.now();
    for (const [id, s] of this.httpStreams) if (now - s.lastUsed > HTTP_STREAM_IDLE_MS) this.httpStreams.delete(id);
  }

  private openHttpStream(baton: string | null | undefined): { id: string; stream: HttpStreamState } | Response {
    this.gcHttpStreams();
    if (!baton) {
      const id = randomHex(16);
      const stream: HttpStreamState = { sqls: new Map(), seq: 0, lastUsed: Date.now() };
      this.httpStreams.set(id, stream);
      return { id, stream };
    }
    const [id, seqText] = String(baton).split(".");
    const stream = this.httpStreams.get(id);
    if (!stream || String(stream.seq) !== seqText) {
      return httpError(
        400,
        "invalid or expired baton (the stream timed out or the database restarted); open a new stream",
        "BATON_INVALID",
      );
    }
    return { id, stream };
  }

  private nextBaton(id: string, stream: HttpStreamState): string {
    stream.seq++;
    stream.lastUsed = Date.now();
    return `${id}.${stream.seq}`;
  }

  private async pipeline(req: Request, version: number): Promise<Response> {
    // deno-lint-ignore no-explicit-any
    let body: any;
    try {
      body = await req.json();
    } catch {
      return httpError(400, "body is not JSON", "HRANA_PROTO_ERROR");
    }
    const opened = this.openHttpStream(body?.baton);
    if (opened instanceof Response) return opened;
    const { id, stream } = opened;
    let closed = false;
    const results = (Array.isArray(body?.requests) ? body.requests : []).map((r: unknown) => {
      if (closed) return { type: "error", error: { message: "stream is closed", code: "STREAM_CLOSED" } };
      try {
        const response = handlePipelineRequest(this.engine, stream, r, version);
        if (response.type === "close") closed = true;
        return { type: "ok", response };
      } catch (e) {
        return { type: "error", error: toHranaError(e) };
      }
    });
    let baton: string | null = null;
    if (closed) this.httpStreams.delete(id);
    else baton = this.nextBaton(id, stream);
    return json({ baton, base_url: null, results });
  }

  private async cursor(req: Request): Promise<Response> {
    // deno-lint-ignore no-explicit-any
    let body: any;
    try {
      body = await req.json();
    } catch {
      return httpError(400, "body is not JSON", "HRANA_PROTO_ERROR");
    }
    const opened = this.openHttpStream(body?.baton);
    if (opened instanceof Response) return opened;
    const { id, stream } = opened;
    const entries = this.engine.batchToCursorEntries(body?.batch ?? { steps: [] }, stream.sqls);
    const baton = this.nextBaton(id, stream);
    const lines = [JSON.stringify({ baton, base_url: null }), ...entries.map((e) => JSON.stringify(e))];
    return new Response(lines.join("\n") + "\n", { headers: { "Content-Type": "text/plain" } });
  }

  // ---- WebSocket (hibernation API)

  private acceptWs(req: Request): Response {
    const offered = (req.headers.get("Sec-WebSocket-Protocol") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let chosen: [string, number] | undefined;
    if (offered.length === 0) chosen = ["", 1];
    else chosen = WS_SUBPROTOCOLS.find(([p]) => offered.includes(p));
    if (!chosen) return httpError(400, `no supported Hrana subprotocol in ${JSON.stringify(offered)}`, "HRANA_PROTO_ERROR");
    const [protocol, version] = chosen;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    const att: WsAttachment = { authed: false, version, streams: [] };
    server.serializeAttachment(att);
    this.conns.set(server, newWsConnState(version));
    const headers = protocol ? { "Sec-WebSocket-Protocol": protocol } : undefined;
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  private connState(ws: WebSocket): WsConnState {
    let st = this.conns.get(ws);
    if (!st) {
      // Woken from hibernation: rebuild from the attachment. Stored SQL texts
      // and cursors are not kept across hibernation (see README).
      const att = (ws.deserializeAttachment() ?? { authed: false, version: 3, streams: [] }) as WsAttachment;
      st = newWsConnState(att.version);
      st.authed = att.authed;
      for (const s of att.streams) st.streams.add(s);
      this.conns.set(ws, st);
    }
    return st;
  }

  private persistConn(ws: WebSocket, st: WsConnState): void {
    const att: WsAttachment = { authed: st.authed, version: st.version, streams: [...st.streams] };
    ws.serializeAttachment(att);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Process each connection's messages strictly in order (hello is async).
    const prev = this.chains.get(ws) ?? Promise.resolve();
    const next = prev.then(() => this.handleWsMessage(ws, message)).catch((e) => {
      try {
        ws.close(1011, String(e instanceof Error ? e.message : e).slice(0, 120));
      } catch {
        /* already closed */
      }
    });
    this.chains.set(ws, next);
    await next;
  }

  private async handleWsMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") {
      ws.close(1003, "binary messages (hrana3-protobuf) are not supported");
      return;
    }
    // deno-lint-ignore no-explicit-any
    let msg: any;
    try {
      msg = JSON.parse(message);
    } catch {
      ws.close(1007, "message is not JSON");
      return;
    }
    const st = this.connState(ws);
    if (msg?.type === "hello") {
      if (await this.checkToken(msg.jwt)) {
        st.authed = true;
        this.persistConn(ws, st);
        ws.send(JSON.stringify({ type: "hello_ok" }));
      } else {
        st.authed = false;
        this.persistConn(ws, st);
        ws.send(JSON.stringify({ type: "hello_error", error: { message: "invalid or missing token", code: "UNAUTHORIZED" } }));
        ws.close(1008, "unauthorized");
      }
      return;
    }
    if (msg?.type !== "request") {
      ws.close(1002, `unexpected message type ${JSON.stringify(msg?.type)}`);
      return;
    }
    if (!st.authed) {
      ws.close(1008, "hello required before requests");
      return;
    }
    const requestId = msg.request_id;
    try {
      const streamsBefore = st.streams.size;
      const response = handleWsRequest(this.engine, st, msg.request);
      if (st.streams.size !== streamsBefore) this.persistConn(ws, st);
      ws.send(JSON.stringify({ type: "response_ok", request_id: requestId, response }));
    } catch (e) {
      const error = e instanceof ProtocolError ? e.toHrana() : toHranaError(e);
      ws.send(JSON.stringify({ type: "response_error", request_id: requestId, error }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.conns.delete(ws);
    this.chains.delete(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, reason);
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.conns.delete(ws);
    this.chains.delete(ws);
  }
}
