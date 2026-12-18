// Worker entrypoint: control plane (/v1/databases) and routing of Hrana
// traffic (/db/<id>/...) to the database's cell.

import { bearer, isDatabaseId, newDatabaseId, newToken, safeEqual, sha256Hex, tokenDatabaseId } from "./auth";
import type { Env } from "./env";

export { Database } from "./database";
export { Registry } from "./registry";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}
function err(status: number, message: string, code?: string): Response {
  return json({ error: { message, code } }, status);
}

function dbUrls(req: Request, id: string) {
  const origin = new URL(req.url).origin;
  const http = `${origin}/db/${id}/`;
  return { url: http, ws_url: http.replace(/^http/, "ws") };
}

async function isAdmin(req: Request, env: Env): Promise<boolean> {
  const token = bearer(req);
  if (!env.ADMIN_TOKEN || !token) return false;
  return safeEqual(await sha256Hex(token), await sha256Hex(env.ADMIN_TOKEN));
}

async function controlPlane(req: Request, env: Env, path: string): Promise<Response> {
  if (!env.ADMIN_TOKEN) return err(503, "ADMIN_TOKEN is not configured", "ADMIN_DISABLED");
  if (!(await isAdmin(req, env))) return err(401, "invalid or missing admin token", "UNAUTHORIZED");
  const registry = env.REGISTRY.getByName("registry");
  const parts = path.split("/").filter(Boolean); // ["v1","databases",id?,action?]
  const id = parts[2];
  const action = parts[3];

  if (!id) {
    if (req.method === "GET") return json({ databases: await registry.list() });
    if (req.method === "POST") {
      let label: string | null = null;
      if (req.headers.get("Content-Type")?.includes("json")) {
        const body = (await req.json().catch(() => ({}))) as { label?: unknown };
        if (typeof body.label === "string") label = body.label.slice(0, 200);
      }
      const newId = newDatabaseId();
      const token = newToken(newId);
      await env.DATABASE.getByName(newId).init(newId, await sha256Hex(token), label);
      await registry.add(newId, label);
      return json({ id: newId, label, token, ...dbUrls(req, newId) }, 201);
    }
    return err(405, "method not allowed");
  }

  if (!isDatabaseId(id)) return err(404, "database not found", "DATABASE_NOT_FOUND");
  const db = env.DATABASE.getByName(id);
  if (!action) {
    if (req.method === "GET") {
      const info = await db.info();
      return info ? json({ ...info, ...dbUrls(req, id) }) : err(404, "database not found", "DATABASE_NOT_FOUND");
    }
    if (req.method === "DELETE") {
      const existed = await db.destroy();
      await registry.remove(id);
      return existed ? json({ deleted: id }) : err(404, "database not found", "DATABASE_NOT_FOUND");
    }
    return err(405, "method not allowed");
  }
  if (action === "rotate-token" && req.method === "POST") {
    const token = newToken(id);
    return (await db.rotateToken(await sha256Hex(token)))
      ? json({ id, token, ...dbUrls(req, id) })
      : err(404, "database not found", "DATABASE_NOT_FOUND");
  }
  return err(404, "not found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "/health") return json({ ok: true, service: "sqlite-in-a-celld" });
    if (path === "/v1/databases" || path.startsWith("/v1/databases/")) return controlPlane(req, env, path);

    // Data plane. Preferred: /db/<id>/<hrana path>. Fallback for clients given
    // a URL without the id (or without the trailing slash): take the id from
    // the token prefix ("<id>.<secret>"). WebSockets always need the id in the
    // path, because the token only arrives in the first message.
    let id: string | null = null;
    let suffix: string;
    const m = /^\/db\/(db_[a-z0-9]{16})(?:\/(.*))?$/.exec(path);
    if (m) {
      id = m[1];
      suffix = m[2] ?? "";
    } else {
      id = tokenDatabaseId(bearer(req));
      suffix = path.replace(/^\/(db\/)?/, "");
    }
    if (!id) return err(404, "not found");
    const target = new URL(`https://db/${suffix}`);
    return env.DATABASE.getByName(id).fetch(new Request(target, req));
  },
} satisfies ExportedHandler<Env>;
