// Starts the service under `wrangler dev` (workerd, default) or `celld dev`
// (TARGET=celld, CELLD_BIN=/path/to/celld) and lets a test kill and restart it.
// TARGET=external tests a server that is already running (e.g. the Tilt/k8s
// setup): SERVER_URL is its URL and KILL_CMD is a shell command that kills the
// node(s) hard; the test then waits for the replacement to come up.
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

export type Target = "wrangler" | "celld" | "external";
export const TARGET: Target =
  process.env.TARGET === "celld" ? "celld" : process.env.TARGET === "external" ? "external" : "wrangler";
export const ADMIN_TOKEN = "dev-admin-token"; // from .dev.vars
const ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(ROOT, "node_modules", ".bin");

export interface Server {
  url: string;
  /** SIGKILL the whole process group: no graceful shutdown. */
  kill(): Promise<void>;
  /** Delete node-local state, keeping only the object store (celld) / persisted state (wrangler). */
  wipeLocalNodeState(): void;
  start(opts?: { clean?: boolean }): Promise<void>;
}

async function waitHealthy(url: string, proc: ChildProcess | undefined, logs: () => string): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) throw new Error(`server exited early:\n${logs()}`);
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become healthy:\n${logs()}`);
}

function createExternalServer(): Server {
  const url = (process.env.SERVER_URL ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
  const killCmd = process.env.KILL_CMD;
  return {
    url,
    async start() {
      await waitHealthy(url, undefined, () => `no healthy server at ${url}`);
    },
    async kill() {
      if (!killCmd) throw new Error("TARGET=external needs KILL_CMD for the durability test");
      execSync(killCmd, { stdio: "inherit" });
      // Wait until the old node is really gone before polling for the new one.
      await new Promise((r) => setTimeout(r, 3000));
    },
    wipeLocalNodeState() {
      /* a replacement pod starts with an empty emptyDir */
    },
  };
}

export function createServer(port: number): Server {
  if (TARGET === "external") return createExternalServer();
  const url = `http://127.0.0.1:${port}`;
  const wranglerState = path.join(ROOT, ".wrangler", `test-state-${port}`);
  let proc: ChildProcess | undefined;
  let out = "";
  return {
    url,
    async start({ clean = false } = {}) {
      out = "";
      if (!existsSync(path.join(ROOT, ".dev.vars"))) copyFileSync(path.join(ROOT, ".dev.vars.example"), path.join(ROOT, ".dev.vars"));
      const env = { ...process.env, PATH: `${BIN}:${process.env.PATH}`, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" };
      if (TARGET === "celld") {
        const bin = process.env.CELLD_BIN ?? "celld";
        const args = ["dev", ROOT, "--port", String(port), "--no-watch"];
        if (clean) args.push("--clean");
        proc = spawn(bin, args, { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      } else {
        if (clean) rmSync(wranglerState, { recursive: true, force: true });
        proc = spawn(
          path.join(BIN, "wrangler"),
          ["dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", wranglerState, "--log-level", "warn"],
          { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
        );
      }
      proc.stdout!.on("data", (d) => (out += d));
      proc.stderr!.on("data", (d) => (out += d));
      await waitHealthy(url, proc, () => out.slice(-4000));
    },
    async kill() {
      if (!proc || proc.exitCode !== null) return;
      const exited = new Promise((r) => proc!.once("exit", r));
      try {
        process.kill(-proc.pid!, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
      await exited;
      await new Promise((r) => setTimeout(r, 500));
    },
    wipeLocalNodeState() {
      // celld dev keeps the object store in .celld/dev/objects.sqlite3 and the
      // node's local disk in .celld/dev/runtime. Removing the latter simulates
      // starting celld on a fresh machine pointed at the same bucket.
      if (TARGET === "celld") rmSync(path.join(ROOT, ".celld", "dev", "runtime"), { recursive: true, force: true });
    },
  };
}
