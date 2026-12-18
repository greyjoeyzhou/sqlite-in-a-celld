// Create a database at runtime and use it from Drizzle's stock libsql driver.
//   npm run dev            # or: npm run dev:celld  (port 9876)
//   BASE_URL=http://127.0.0.1:8787 ADMIN_TOKEN=dev-admin-token node examples/drizzle.ts
import { createClient } from "@libsql/client";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:8787";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "dev-admin-token";

const todos = sqliteTable("todos", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull().default(false),
  version: integer("version").notNull().default(0),
});

// 1. Control plane: create a database (no redeploy needed).
const res = await fetch(`${BASE_URL}/v1/databases`, {
  method: "POST",
  headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify({ label: "drizzle-example" }),
});
if (!res.ok) throw new Error(`create failed: ${res.status} ${await res.text()}`);
const created = (await res.json()) as { id: string; token: string; url: string; ws_url: string };
console.log("created", created.id);

// 2. Data plane: any libSQL client. Use created.ws_url for a WebSocket.
const client = createClient({ url: created.url, authToken: created.token });
const db = drizzle(client);

await db.run(sql`CREATE TABLE todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0
)`);

// Atomic multi-statement write: db.batch() (all or nothing).
await db.batch([
  db.insert(todos).values({ title: "read the Hrana spec" }),
  db.insert(todos).values({ title: "kill the node, restore from the bucket" }),
]);

// Read -> decide -> write without a transaction: optimistic concurrency.
const [first] = await db.select().from(todos).where(eq(todos.id, 1));
const updated = await db
  .update(todos)
  .set({ done: true, version: first.version + 1 })
  .where(and(eq(todos.id, first.id), eq(todos.version, first.version)))
  .returning();
console.log(updated.length === 1 ? "updated" : "lost the race, retry", updated);

console.log(await db.select().from(todos));

// Interactive transactions are rejected with a pointer to db.batch().
try {
  await db.transaction(async (tx) => tx.select().from(todos));
} catch (e) {
  console.log("transaction rejected:", (e as { cause?: Error }).cause?.message);
}

client.close();
