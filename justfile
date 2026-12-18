# Local dev commands. `just` lists them.

set dotenv-load := false

ns := "sqlite-in-a-celld"
celld := env_var_or_default("CELLD_BIN", if path_exists("bin/celld") == "true" { "bin/celld" } else { "celld" })

[private]
default:
    @just --list --unsorted

# ---------------------------------------------------------------- setup

# Install npm deps and create .dev.vars from the example
install:
    npm ci
    test -f .dev.vars || cp .dev.vars.example .dev.vars

# Build celld v0.6.3 from the pinned commit into bin/celld (~5 min)
build-celld:
    scripts/build-celld.sh

# ---------------------------------------------------------------- run without k8s

# Run under wrangler dev (workerd) on :8787
dev:
    npx wrangler dev --ip 127.0.0.1 --port 8787

# Run under celld dev (local object store in .celld/dev) on :9876
dev-celld *args:
    PATH="$PWD/node_modules/.bin:$PATH" {{celld}} dev --port 9876 {{args}}

# Create a database and use it from Drizzle (BASE_URL defaults to wrangler dev)
example base_url="http://127.0.0.1:8787":
    BASE_URL={{base_url}} node examples/drizzle.ts

# ---------------------------------------------------------------- local k8s (Tilt)

# Start MinIO + celld on the current kube context (orbstack, docker-desktop or k3s)
up *args:
    tilt up {{args}}

# Bring everything up once, wait until healthy, then exit (CI-style smoke run)
ci *args:
    tilt ci {{args}}

# Remove everything Tilt created (the MinIO volume included)
down:
    tilt down --delete-namespaces

# Pods in the namespace
status:
    kubectl -n {{ns}} get pods,svc,pvc,jobs

# Follow the celld logs
logs component="celld":
    kubectl -n {{ns}} logs -f -l app.kubernetes.io/name={{component}} --all-containers --max-log-requests 10

# Run N celld nodes (2+ = writes acknowledged by a peer instead of the bucket)
scale n="2":
    kubectl -n {{ns}} scale deployment/celld --replicas={{n}}

# Restore drill: hard-kill every celld pod; replacements restore from MinIO alone
kill-nodes:
    kubectl -n {{ns}} delete pod -l app.kubernetes.io/name=celld --grace-period=0 --force

# Integration suite against the Tilt deployment, including the restore drill
test-k8s:
    TARGET=external SERVER_URL=http://127.0.0.1:8080 KILL_CMD="just kill-nodes" npx vitest run test/integration.test.ts

# Validate the k8s manifests (needs kubeconform)
lint-k8s:
    kubeconform -strict -summary k8s/

# ---------------------------------------------------------------- tests

# Unit tests (node:sqlite stand-in for the DO SQL API)
test:
    npm test

# Integration tests against wrangler dev (the suite starts it)
test-int:
    npm run test:integration

# Integration tests against celld dev (the suite starts it)
test-celld:
    TARGET=celld CELLD_BIN={{celld}} npm run test:integration

# Typecheck
typecheck:
    npm run typecheck

# Typecheck, unit and both integration suites
check: typecheck test test-int test-celld

# ---------------------------------------------------------------- docker compose

# MinIO + one celld node via docker compose (see docker-compose.yml)
compose-up:
    docker compose up -d minio createbucket
    ADMIN_TOKEN=${ADMIN_TOKEN:-dev-admin-token} CELLD_BUCKET=s3://cells S3_ENDPOINT=http://127.0.0.1:9000 \
      AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin \
      CELLD_BIN={{celld}} scripts/deploy.sh
    docker compose up -d celld

# Stop the compose stack and delete its volumes
compose-down:
    docker compose down -v

# Delete local state (.wrangler, .celld)
clean:
    rm -rf .wrangler .celld
