// A single cell that lists the databases, so the control plane can enumerate
// and clean them up. Data lives in each database's own cell, not here.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export interface RegistryEntry {
  id: string;
  label: string | null;
  created_at: number;
}

export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS databases (
         id TEXT PRIMARY KEY,
         label TEXT,
         created_at INTEGER NOT NULL
       )`,
    );
  }

  async add(id: string, label: string | null): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO databases (id, label, created_at) VALUES (?, ?, ?)", id, label, Date.now());
  }

  async remove(id: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("DELETE FROM databases WHERE id = ?", id).rowsWritten > 0;
  }

  async list(): Promise<RegistryEntry[]> {
    return this.ctx.storage.sql
      .exec<{ id: string; label: string | null; created_at: number }>(
        "SELECT id, label, created_at FROM databases ORDER BY created_at",
      )
      .toArray();
  }
}
