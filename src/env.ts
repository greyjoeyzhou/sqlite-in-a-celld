import type { Database } from "./database";
import type { Registry } from "./registry";

export interface Env {
  DATABASE: DurableObjectNamespace<Database>;
  REGISTRY: DurableObjectNamespace<Registry>;
  /** Bearer token for the control plane (/v1/...). Unset = control plane disabled. */
  ADMIN_TOKEN?: string;
  /** Per-database size quota in bytes ("0" = none). */
  MAX_DB_BYTES?: string;
}
