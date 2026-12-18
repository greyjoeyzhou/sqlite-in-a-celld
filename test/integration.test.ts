// End-to-end tests with the stock @libsql/client and Drizzle against a running
// server: `npm run test:integration` (wrangler dev) or `npm run test:celld`.
import { createClient, type Client } from "@libsql/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_TOKEN, TARGET, createServer } from "./harness";

const server = createServer(Number(process.env.PORT ?? 8787));

interface Created {
  id: string;
  token: string;
  url: string;
  ws_url: string;
}

async function admin(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${server.url}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

async function createDb(label = "test"): Promise<Created> {
  const r = await admin("/v1/databases", { method: "POST", body: JSON.stringify({ label }) });
  expect(r.status).toBe(201);
  return (await r.json()) as Created;
}

const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  version: integer("version").notNull().default(0),
});

beforeAll(async () => {
  await server.start({ clean: true });
});
afterAll(async () => {
  // Leave an external server (e.g. the Tilt deployment) running.
  if (TARGET !== "external") await server.kill();
});

describe(`control plane (${TARGET})`, () => {
  it("requires the admin token", async () => {
    const r = await fetch(`${server.url}/v1/databases`, { method: "POST" });
    expect(r.status).toBe(401);
  });

  it("creates, lists, inspects and deletes databases at runtime", async () => {
    const db = await createDb("lifecycle");
    expect(db.id).toMatch(/^db_/);
    expect(db.token.startsWith(`${db.id}.`)).toBe(true);
    const list = (await (await admin("/v1/databases")).json()) as { databases: { id: string }[] };
    expect(list.databases.map((d) => d.id)).toContain(db.id);
    expect((await admin(`/v1/databases/${db.id}`)).status).toBe(200);
    expect((await admin(`/v1/databases/${db.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await admin(`/v1/databases/${db.id}`)).status).toBe(404);
  });
});

for (const transport of ["http", "ws"] as const) {
  describe(`@libsql/client over ${transport} (${TARGET})`, () => {
    let db: Created;
    let client: Client;
    beforeAll(async () => {
      db = await createDb(transport);
      client = createClient({ url: transport === "http" ? db.url : db.ws_url, authToken: db.token });
      await client.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT UNIQUE, price REAL, data BLOB)");
    });
    afterAll(() => client?.close());

    it("executes statements with positional and named args", async () => {
      const ins = await client.execute({
        sql: "INSERT INTO items (name, price, data) VALUES (?, ?, ?) RETURNING id",
        args: ["apple", 1.25, new Uint8Array([1, 2, 3])],
      });
      expect(ins.rowsAffected).toBe(1);
      expect(ins.rows[0].id).toBe(1);
      const sel = await client.execute({ sql: "SELECT * FROM items WHERE name = :name", args: { name: "apple" } });
      expect(sel.columns).toEqual(["id", "name", "price", "data"]);
      expect(sel.rows[0].price).toBe(1.25);
      expect([...new Uint8Array(sel.rows[0].data as ArrayBuffer)]).toEqual([1, 2, 3]);
    });

    it("runs batches atomically and rolls back on error", async () => {
      await client.batch(["INSERT INTO items (name) VALUES ('b1')", "INSERT INTO items (name) VALUES ('b2')"], "write");
      await expect(
        client.batch(["INSERT INTO items (name) VALUES ('b3')", "INSERT INTO items (name) VALUES ('b1')"], "write"),
      ).rejects.toThrow(/UNIQUE/);
      const n = await client.execute("SELECT count(*) AS n FROM items WHERE name LIKE 'b%'");
      expect(n.rows[0].n).toBe(2);
    });

    it("rejects interactive transactions with a clear error", async () => {
      const err = await client
        .transaction("write")
        .then((tx) => tx.execute("SELECT 1"))
        .then(() => null, (e) => e as Error & { code?: string });
      expect(err).not.toBeNull();
      expect(err!.code).toBe("INTERACTIVE_TRANSACTION_UNSUPPORTED");
      expect(err!.message).toMatch(/batch/);
    });

    it("rejects a wrong token", async () => {
      const bad = createClient({ url: transport === "http" ? db.url : db.ws_url, authToken: `${db.id}.wrong` });
      await expect(bad.execute("SELECT 1")).rejects.toThrow();
      bad.close();
    });
  });
}

describe(`isolation (${TARGET})`, () => {
  it("does not accept one database's token on another database", async () => {
    const a = await createDb("a");
    const b = await createDb("b");
    const r = await fetch(`${b.url}v2/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ baton: null, requests: [{ type: "execute", stmt: { sql: "SELECT 1" } }, { type: "close" }] }),
    });
    expect(r.status).toBe(401);
  });
});

describe(`raw Hrana 3 over HTTP (${TARGET})`, () => {
  it("handles batons, stored SQL, get_autocommit and v3/cursor", async () => {
    const db = await createDb("raw");
    const post = (p: string, body: unknown) =>
      fetch(`${db.url}${p}`, { method: "POST", headers: { Authorization: `Bearer ${db.token}` }, body: JSON.stringify(body) });
    expect((await fetch(`${db.url}v3`)).status).toBe(200);
    expect((await fetch(`${db.url}v3-protobuf`)).status).toBe(404);
    const r1 = await post("v3/pipeline", {
      baton: null,
      requests: [
        { type: "store_sql", sql_id: 1, sql: "SELECT ? * 2 AS x" },
        { type: "execute", stmt: { sql_id: 1, args: [{ type: "integer", value: "21" }] } },
        { type: "get_autocommit" },
        { type: "execute", stmt: { sql: "BEGIN" } },
      ],
    });
    const b1 = (await r1.json()) as { baton: string; results: { type: string; response?: any; error?: any }[] };
    expect(b1.results[1].response.result.rows[0][0]).toEqual({ type: "integer", value: "42" });
    expect(b1.results[2].response.is_autocommit).toBe(true);
    expect(b1.results[3].error.code).toBe("INTERACTIVE_TRANSACTION_UNSUPPORTED");
    // The baton carries the stream (and its stored SQL) to the next request.
    const r2 = await post("v3/pipeline", {
      baton: b1.baton,
      requests: [{ type: "execute", stmt: { sql_id: 1, args: [{ type: "integer", value: "5" }] } }, { type: "close" }],
    });
    const b2 = (await r2.json()) as { baton: string | null; results: any[] };
    expect(b2.results[0].response.result.rows[0][0].value).toBe("10");
    expect(b2.baton).toBeNull();
    // A stale baton is refused.
    expect((await post("v3/pipeline", { baton: b1.baton, requests: [] })).status).toBe(400);
    const r3 = await post("v3/cursor", { baton: null, batch: { steps: [{ stmt: { sql: "SELECT 1 UNION ALL SELECT 2" } }] } });
    const lines = (await r3.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toHaveProperty("baton");
    expect(lines.slice(1).map((e) => e.type)).toEqual(["step_begin", "row", "row", "step_end"]);
  });
});

describe(`drizzle (${TARGET})`, () => {
  it("works with the stock libsql driver; db.transaction() fails clearly", async () => {
    const created = await createDb("drizzle");
    const client = createClient({ url: created.url, authToken: created.token });
    const db = drizzle(client);
    await db.run(sql`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, version INTEGER NOT NULL DEFAULT 0)`);
    await db.insert(users).values({ name: "ada" });
    await db.batch([db.insert(users).values({ name: "bob" }), db.insert(users).values({ name: "cy" })]);
    const rows = await db.select().from(users).orderBy(users.id);
    expect(rows.map((r) => r.name)).toEqual(["ada", "bob", "cy"]);
    // Optimistic concurrency instead of a transaction:
    const res = await db.run(sql`UPDATE users SET name = 'ada2', version = version + 1 WHERE id = 1 AND version = 0`);
    expect(res.rowsAffected).toBe(1);
    // Drizzle wraps driver errors ("Failed query: ..."); the server's message is the cause.
    const err = await db.transaction(async (tx) => tx.select().from(users)).then(
      () => null,
      (e: Error & { cause?: Error & { code?: string } }) => e,
    );
    expect(err?.cause?.code).toBe("INTERACTIVE_TRANSACTION_UNSUPPORTED");
    expect(err?.cause?.message).toMatch(/db\.batch/);
    client.close();
  });
});

describe(`durability (${TARGET})`, () => {
  it("survives kill -9 and restore" + (TARGET === "wrangler" ? "" : " from the bucket alone"), async () => {
    const created = await createDb("durable");
    let client = createClient({ url: created.url, authToken: created.token });
    await client.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)");
    const t0 = Date.now();
    await client.batch(Array.from({ length: 20 }, (_, i) => `INSERT INTO kv VALUES ('k${i}', 'v${i}')`), "write");
    const commitMs = Date.now() - t0;
    client.close();

    await server.kill();
    server.wipeLocalNodeState();
    await server.start();

    client = createClient({ url: created.url, authToken: created.token });
    const r = await client.execute("SELECT count(*) AS n, max(v) AS mx FROM kv");
    expect(r.rows[0].n).toBe(20);
    console.log(`[${TARGET}] 20-row batch commit took ${commitMs} ms; data restored after kill -9`);
    client.close();
  });
});
