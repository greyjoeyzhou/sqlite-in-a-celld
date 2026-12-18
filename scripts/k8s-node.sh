#!/bin/sh
# Container entrypoint for k8s/Tilt: deploy the Worker to the bucket, then run
# one celld node. Config comes from the pod env (see k8s/celld.yaml).
set -eu
: "${CELLD_BUCKET:?}" "${S3_ENDPOINT:?}" "${AWS_REGION:=us-east-1}" "${POD_IP:?}"
export AWS_REGION
mkdir -p "${CELLD_WATCH:-/var/lib/celld/state}"

# Several replicas may start together; every one deploys the same bundle, and
# celld keeps the latest committed deployment, so this is idempotent.
until /app/scripts/deploy.sh; do
  echo "deploy failed (bucket not ready?); retrying in 2s" >&2
  sleep 2
done

exec celld \
  --bucket "$CELLD_BUCKET" \
  --endpoint "$S3_ENDPOINT" \
  --region "$AWS_REGION" \
  --listen 0.0.0.0:8080 \
  --internal-listen 0.0.0.0:8081 \
  --advertise "$POD_IP:8081"
