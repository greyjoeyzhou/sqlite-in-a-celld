# sqlite-in-a-celld

SQLite-as-a-service on Durable Objects: one Durable Object (a celld *cell*) per
database, persisted to object storage by celld, spoken to with libSQL's
**Hrana** protocol over WebSocket and HTTP, so `@libsql/client` and Drizzle's
libsql driver work unchanged (both tested; Kysely's libsql dialect is untested).

Phase 1: TypeScript on celld, batch-only, per-database tokens, runtime
database creation.

> **celld status (checked 2026-12-18).** Deno stopped celld on 2026-12-10:
> the README now says there will be no more releases and the effort is being
> merged into workerd, and the source was removed from `main`. The last
> release, **v0.6.3** (commit `8702f6d`), is still in the git history, and
> `scripts/build-celld.sh` builds it. This repo only uses the standard
> Cloudflare Workers / Durable Objects API (`cloudflare:workers`,
> `ctx.storage.sql`, `transactionSync`, hibernatable WebSockets), so the same
> code runs on celld 0.6.3, on workerd (`wrangler dev`) and on Cloudflare.
> What only celld gives you is the S3-backed durability and failover for a
> self-hosted node.

## Layout

```
src/index.ts          Worker: control plane (/v1/databases) + routing to cells
src/database.ts       Database cell: auth, Hrana over WS (hibernation API) and HTTP
src/registry.ts       Registry cell: list of databases for the control plane
src/auth.ts           Per-database tokens "<db_id>.<secret>", stored as SHA-256
src/hrana/engine.ts   execute / batch / sequence / cursors, batch-only rules
src/hrana/session.ts  Hrana request dispatch (WS requests, HTTP pipeline)
src/hrana/sql.ts      Small SQLite lexer: classify, split, rewrite :named params
src/hrana/values.ts   Hrana value <-> DO SQL value conversion
test/engine.test.ts   Unit tests of the engine on node:sqlite
test/integration.test.ts  @libsql/client (HTTP+WS), Drizzle, raw Hrana, kill-and-restore
examples/drizzle.ts   Create a DB at runtime and use it from Drizzle
scripts/build-celld.sh  Build celld v0.6.3 from the pinned commit into bin/celld
scripts/deploy.sh     celld deploy with ADMIN_TOKEN injected
scripts/k8s-node.sh   Container entrypoint: deploy, then run a celld node
justfile              All local dev commands
Tiltfile              Local k8s dev loop (OrbStack, Docker Desktop, k3s)
Dockerfile.dev        celld v0.6.3 + Node/esbuild + the Worker source
k8s/                  MinIO, bucket Job, celld Deployment, dev-only credentials
docker-compose.yml    MinIO + one celld node, without Kubernetes
```

## Run it

Requirements: Node 22+ and [just](https://just.systems). For the local
cluster: [Tilt](https://tilt.dev), kubectl, Docker, and one of OrbStack,
Docker Desktop (Kubernetes enabled) or k3s. Building celld from source needs
Rust 1.94+.

```sh
just install        # npm ci + .dev.vars (ADMIN_TOKEN=dev-admin-token)
just                # list all recipes
```

### Local Kubernetes with Tilt (main dev loop)

```sh
just up             # tilt up: MinIO + bucket + celld on your current kube context
just status         # pods, services, jobs
just logs           # follow celld logs (just logs minio for MinIO)
just test-k8s       # integration suite against it, incl. the restore drill
just scale 2        # two celld nodes: writes acked by a peer, not the bucket
just kill-nodes     # restore drill by hand: kill every node, watch them restore
just down           # delete everything, MinIO volume included
```

What runs: a `minio` Deployment (the bucket, standing in for OVH object
storage), a Job that creates the `cells` bucket, and a `celld` Deployment
built from `Dockerfile.dev` (the pinned `ghcr.io/denoland/celld:v0.6.3` binary
plus Node and esbuild). Each node runs `celld deploy` and then serves. Its
local state is an `emptyDir`, so a deleted pod is a fresh machine that has to
restore from MinIO. Tilt forwards `:8080` (Worker), `:9000` (S3) and `:9001`
(MinIO console). Edits under `src/` are synced into the pods and redeployed
with `celld deploy`; the nodes adopt the new version in place.

The cluster is detected from the kube context:

| Context | Cluster | Images |
| --- | --- | --- |
| `orbstack` | OrbStack | built on the shared Docker daemon, no push |
| `docker-desktop` | Docker Desktop | built on the shared Docker daemon, no push |
| `default` or a name containing `k3s` | k3s | `docker build`, then `docker save \| sudo k3s ctr images import -` |

Overrides: `LOCAL_CLUSTER=orbstack|docker|k3s` when the context name is
unusual; `K3S_IMPORT_CMD` to change the k3s import (for example without
`sudo`); `TILT_REGISTRY=localhost:5000` to push to a local registry that k3s
mirrors instead of importing; `CELLD_SOURCE=build` to compile celld from the
pinned commit if the published image disappears; `just up -- --replicas 2`.
Tilt refuses any other context, so it never deploys to a remote cluster.

### Without Kubernetes

```sh
just dev            # wrangler dev (workerd) on :8787, state in .wrangler/
just build-celld    # build celld v0.6.3 into bin/celld (~5 min)
just dev-celld      # celld dev on :9876, local object store in .celld/dev
just example        # create a DB and use it from Drizzle (just example http://127.0.0.1:9876)
just compose-up     # MinIO + one celld node via docker compose, on :8080
```

For the OVH VPS, run `celld` with the same flags as `scripts/k8s-node.sh`, with
`--endpoint` pointing at the region-local OVH object storage, and deploy with
`scripts/deploy.sh`. A single node waits for the bucket on every commit
(celld's README quotes ~90 ms region-local), so batch writes.

## API

### Control plane (admin token: `ADMIN_TOKEN`)

| Request | Result |
| --- | --- |
| `POST /v1/databases` `{"label"?: string}` | `201 {id, label, token, url, ws_url}` |
| `GET /v1/databases` | `{databases: [{id, label, created_at}]}` |
| `GET /v1/databases/:id` | `{id, label, createdAt, sizeBytes, url, ws_url}` |
| `DELETE /v1/databases/:id` | wipes the cell's storage, closes its sockets |
| `POST /v1/databases/:id/rotate-token` | new token; old sockets are closed |

Databases are created at runtime; nothing is redeployed.

### Data plane (per-database token)

```ts
import { createClient } from "@libsql/client";
const db = createClient({ url, authToken: token });     // url = http://host/db/<id>/
const ws = createClient({ url: ws_url, authToken: token }); // ws://host/db/<id>/
```

- WebSocket: `GET /db/<id>/` with `Sec-WebSocket-Protocol: hrana3 | hrana2 | hrana1`
  (JSON). The token is checked on `hello`.
- HTTP: `GET /db/<id>/v2|v3`, `POST /db/<id>/v2/pipeline`, `/v3/pipeline`,
  `/v3/cursor`, with `Authorization: Bearer <token>`.
- Keep the trailing slash in the HTTP URL (the client resolves `v2/pipeline`
  relative to it). Without it, HTTP still works because the router takes the
  database id from the token prefix.

Implemented requests: `open_stream`, `close_stream`, `execute`, `batch`
(all conditions: `ok`, `error`, `not`, `and`, `or`, `is_autocommit`),
`sequence`, `store_sql`, `close_sql`, `get_autocommit`, `open_cursor`,
`fetch_cursor`, `close_cursor`. Not yet: `describe`, protobuf encodings.

### Batch-only semantics

The DO API forbids `BEGIN`/`COMMIT` in `sql.exec()`, and a transaction held
across round trips would lock the whole single-threaded database. So:

- A batch may contain `BEGIN … COMMIT/ROLLBACK` **if the same batch closes
  it**. That is exactly what `client.batch()` / Drizzle `db.batch()` send, and
  it maps onto a nested `transactionSync()`; a failing step makes the client's
  conditional `ROLLBACK` step undo everything since `BEGIN`.
- A `BEGIN` that would leave a transaction open (an `execute("BEGIN")`, or a
  batch with `BEGIN` but no `COMMIT`/`ROLLBACK`, which is how
  `client.transaction()` and Drizzle `db.transaction()` start) gets a Hrana
  error with code `INTERACTIVE_TRANSACTION_UNSUPPORTED` and a message pointing
  to `db.batch()` and conditional SQL.
- `get_autocommit` is always `true`; `SAVEPOINT`/`RELEASE` are rejected.

Patterns that replace read-modify-write transactions:

```sql
UPDATE todos SET done = 1, version = version + 1 WHERE id = ? AND version = ?;  -- 0 rows = lost the race
INSERT INTO counters (k, n) VALUES (?, 1) ON CONFLICT (k) DO UPDATE SET n = n + 1 RETURNING n;
```

## Tests

```sh
just test           # engine unit tests on node:sqlite (12)
just test-int       # integration suite against wrangler dev (14)
just test-celld     # integration suite against celld dev (14)
just test-k8s       # integration suite against the Tilt deployment (14)
just check          # typecheck + unit + wrangler + celld suites
```

The integration suite starts the server itself and covers: control-plane auth
and lifecycle; `@libsql/client` over HTTP and WebSocket (positional and named
args, blobs, atomic batch with rollback, interactive transaction rejected,
wrong token); cross-database token isolation; raw Hrana 3 (batons, stored SQL,
stale baton, `v3/cursor`); Drizzle (insert, `db.batch`, optimistic update,
`db.transaction()` rejected with a clear cause); and **kill-and-restore**:
write, `SIGKILL` the server's process group, and restart. Under celld the test
also deletes the node's local disk (`.celld/dev/runtime`) before restarting,
so the data must come back from the object store alone. Against k8s
(`TARGET=external`) it force-deletes the celld pods, and the replacement pods,
starting from an empty `emptyDir`, must restore from MinIO.

### What was run (2026-12-18, Linux x86-64, Node 22.24)

- `just check`: typecheck clean; unit 12/12; integration 14/14 on `wrangler dev`
  4.176 (workerd); integration 14/14 on **celld 0.6.3 built from source**
  (`celld dev`), including restore from the object store after kill -9 with
  the node directory deleted.
- The `TARGET=external` mode that `just test-k8s` uses: 14/14 against a
  separately started `celld dev`, with a kill command that hard-kills the node,
  wipes its disk and restarts it.
- `just lint-k8s` (kubeconform, strict): 8/8 manifests valid. The Tiltfile was
  evaluated with stubbed Tilt builtins for each context (orbstack,
  docker-desktop, k3s `default`, k3s with `TILT_REGISTRY`, a rejected remote
  context) to check cluster detection and image handling.
- **Not run:** Tilt itself, `Dockerfile.dev`, a real cluster (OrbStack, Docker
  Desktop, k3s), and the compose file. That environment had no Docker daemon
  or Kubernetes, and Tilt could not be installed there. Also no real S3 or OVH
  bucket, so commit latency against a remote bucket is unmeasured.

## Known gaps / next steps

1. **celld's future.** No more releases; decide whether to stay on a pinned
   0.6.3 (fork it: Apache-2.0), or move the self-hosted durability story
   elsewhere. The application code is portable either way.
2. **Integers above 2^53 and REAL vs INTEGER.** The DO SQL API returns JS
   numbers, so large integers lose precision (binding one is rejected), and an
   integral REAL (e.g. `2.0`) comes back as an integer.
3. **Column decltypes** are always `null`; `describe` is unsupported.
4. **Hibernation drops per-connection state** other than auth and open stream
   ids: stored SQL (`store_sql`) and open cursors are lost if a socket's cell
   hibernates between requests; the client then gets `SQL_NOT_FOUND`.
   HTTP stream batons live in memory and expire after 5 minutes idle or on
   restart (`BATON_INVALID`).
5. **`affected_row_count`** uses the `total_changes()` delta, so it includes
   rows changed by triggers.
6. **Control plane:** no TTL cleanup of abandoned databases, no per-database
   rate limits; size quota is a coarse check (`MAX_DB_BYTES`, default 100 MiB)
   that blocks writes other than `DELETE`/`DROP` once exceeded. Token rotation
   is immediate (no grace period).
7. **Agent tooling:** CLI/MCP server with `create`, `migrate`, `fork`,
   `snapshot`, `delete`.
8. **Protobuf** encodings (`hrana3-protobuf`, `v3-protobuf`): not offered;
   clients fall back to JSON.
9. **Measure** commit latency against OVH object storage, and do the manual
   kill-and-restore on the VPS with the bucket only.
10. Phase 2 (Rust, LTX/leases/read replicas) and phase 3 (a PocketBase-like
    layer).
