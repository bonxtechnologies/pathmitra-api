#!/bin/bash
# Zero-downtime release on one EC2 instance.
# Usage: pathmitra-deploy <release-id|latest>
# Invoked by bootstrap.sh and by GitHub Actions through SSM Run Command.
set -euo pipefail

RELEASE="${1:-latest}"
source /etc/pathmitra/stack.env

APP_ROOT=/opt/pathmitra
TS=$(date +%Y%m%d%H%M%S)
DIR="$APP_ROOT/releases/${RELEASE}-${TS}"

echo "[deploy] fetching release ${RELEASE}"
aws s3 cp "s3://${ARTIFACT_BUCKET}/releases/${RELEASE}.tgz" /tmp/release.tgz --region "$AWS_REGION"
mkdir -p "$DIR"
tar -xzf /tmp/release.tgz -C "$DIR"

ENV_FILE="$DIR/.env.prod"
echo "[deploy] writing .env.prod from SSM /pathmitra/${STACK_ENV}/"
aws ssm get-parameters-by-path --path "/pathmitra/${STACK_ENV}/" --with-decryption --recursive \
  --region "$AWS_REGION" --query 'Parameters[*].[Name,Value]' --output json \
  | jq -r '.[] | "\(.[0] | split("/") | last)=\(.[1])"' > "$ENV_FILE"

DB_JSON=$(aws secretsmanager get-secret-value --secret-id "$DB_SECRET_ARN" --region "$AWS_REGION" --query SecretString --output text)
DB_USER=$(echo "$DB_JSON" | jq -r .username)
DB_PASS=$(echo "$DB_JSON" | jq -r .password | jq -sRr @uri)
DB_POOL=$(grep -E '^DB_CONNECTION_LIMIT=' "$ENV_FILE" | cut -d= -f2 || true)
APP_ROLE="${APP_ROLE:-all}"
# Runtime traffic goes through RDS Proxy when the stack has one; migrations always use the instance
RUNTIME_DB_HOST="${DB_POOL_HOST:-$DB_HOST}"
DB_PARAMS="schema=public&sslmode=require&connection_limit=${DB_POOL:-10}&pool_timeout=10&connect_timeout=5"
{
  echo "NODE_ENV=production"
  echo "APP_VERSION=${RELEASE}"
  echo "APP_ROLE=${APP_ROLE}"
  echo "DATABASE_URL=postgresql://${DB_USER}:${DB_PASS}@${RUNTIME_DB_HOST}:5432/pathmitra?${DB_PARAMS}"
  [ -n "${DB_READ_HOST:-}" ] && echo "DATABASE_READ_URL=postgresql://${DB_USER}:${DB_PASS}@${DB_READ_HOST}:5432/pathmitra?${DB_PARAMS}"
  echo "REDIS_URL=rediss://${REDIS_HOST}:6379"
  [ -n "${CACHE_REDIS_HOST:-}" ] && echo "REDIS_CACHE_URL=rediss://${CACHE_REDIS_HOST}:6379"
  [ -n "${ARCHIVE_BUCKET:-}" ] && echo "ARCHIVE_S3_BUCKET=${ARCHIVE_BUCKET}"
  true
} >> "$ENV_FILE"
chmod 600 "$ENV_FILE"
MIGRATE_URL="postgresql://${DB_USER}:${DB_PASS}@${DB_HOST}:5432/pathmitra?schema=public&sslmode=require&connect_timeout=5"

cd "$DIR"
echo "[deploy] installing dependencies"
# Dev deps included so the pinned Prisma CLI (a devDependency) is used, not a fresh npx download
npm ci --include=dev --no-audit --no-fund
npx prisma generate
# Prisma takes a Postgres advisory lock — safe when several instances deploy at once.
# Run against the instance directly (session-level lock; a pooler/proxy would break it).
DATABASE_URL="$MIGRATE_URL" NODE_ENV=production node scripts/with-env.js npx prisma migrate deploy

chown -R pathmitra:pathmitra "$DIR"
ln -sfn "$DIR" "$APP_ROOT/current"

echo "[deploy] reloading PM2 (role ${APP_ROLE})"
# The ecosystem file reads APP_ROLE to pick cluster size (workers run a single process)
PM2="sudo -u pathmitra env APP_ROLE=${APP_ROLE} PM2_CWD=${APP_ROOT}/current pm2"
if $PM2 describe pathmitra-api >/dev/null 2>&1; then
  $PM2 reload "$APP_ROOT/current/ecosystem.config.js" --update-env
else
  $PM2 start "$APP_ROOT/current/ecosystem.config.js"
fi
sudo -u pathmitra pm2 save

for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4000/health/ready >/dev/null; then
    echo "[deploy] healthy"
    break
  fi
  [ "$i" -eq 30 ] && { echo "[deploy] health check failed"; exit 1; }
  sleep 2
done

# Keep the 5 newest releases
ls -1dt "$APP_ROOT"/releases/*/ | tail -n +6 | xargs -r rm -rf
echo "[deploy] done ${RELEASE}"
