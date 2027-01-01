#!/usr/bin/env bash
# The recipes of packages/arkveil/README.md as a first user runs them.
#
# Starts PostgreSQL and a standalone runtime in containers of its own, applies a
# small model with the packed CLI, takes the transaction wrapper and the recipes
# out of the README as they stand, compiles them with `strict` against the packed
# SDK and runs them with node-postgres. While a recipe runs, another version of
# the model is applied between its steps. It needs an image of the runtime, so it
# runs by hand before a release and not in CI.
#
# usage: scripts/bulk-recipe.sh <runtime image> <arkveil-*.tgz> <arkveil-cli-*.tgz> [<image of an older runtime>]
#
# An older runtime is one whose answer for a bulk UPDATE has no resultSql, and
# which does not know conditions/write-templates.
set -euo pipefail

IMAGE=$1
SDK=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
CLI=$(cd "$(dirname "$3")" && pwd)/$(basename "$3")
OLDER=${4:-}
HERE=$(cd "$(dirname "$0")/bulk-recipe" && pwd)
README=$(cd "$(dirname "$0")/../packages/arkveil" && pwd)/README.md
WORK=$(mktemp -d)
NAME=bulk-recipe-$$

cleanup() {
  docker rm --force --volumes "$NAME-db" "$NAME-runtime" "$NAME-older" > /dev/null 2>&1 || true
  docker network rm "$NAME" > /dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

export APPLICATION_KEY CHECK_KEY APPLY_KEY
APPLICATION_KEY=$(openssl rand -hex 24)
CHECK_KEY=$(openssl rand -hex 24)
APPLY_KEY=$(openssl rand -hex 24)
APPLY_HASH=$(printf %s "$APPLY_KEY" | openssl dgst -sha256 -r)

port() { docker port "$1" "$2/tcp" | head -1 | sed 's/.*://'; }

runtime() { # <container> <image> <database of its store>
  docker run --detach --name "$1" --network "$NAME" --publish 127.0.0.1::8087 \
    --env PGHOST="$NAME-db" --env PGPORT=5432 --env PGDATABASE="$3" --env PGUSER=postgres --env PGPASSWORD=local \
    --env ARKVEIL_RUNTIME_INBOUND_API_KEYS="$APPLICATION_KEY" \
    --env ARKVEIL_RUNTIME_MANAGEMENT_CHECK_API_KEYS="$CHECK_KEY" \
    --env ARKVEIL_RUNTIME_MANAGEMENT_APPLY_KEY_SHA256="smoke:${APPLY_HASH%% *}" \
    "$2" > /dev/null
  for _ in $(seq 1 120); do
    curl -fs "http://127.0.0.1:$(port "$1" 8087)/actuator/health/readiness" > /dev/null 2>&1 && return
    sleep 1
  done
  docker logs "$1" | tail -50
  echo "The runtime $2 is not ready."
  exit 1
}

echo "== PostgreSQL and the runtime $IMAGE"
docker network create "$NAME" > /dev/null
docker run --detach --name "$NAME-db" --network "$NAME" --publish 127.0.0.1::5432 --env POSTGRES_PASSWORD=local \
  postgres:16 -c log_statement=all > /dev/null
until docker exec "$NAME-db" psql -h 127.0.0.1 -U postgres -c "SELECT 1" > /dev/null 2>&1; do sleep 0.5; done
for database in app store older; do
  docker exec "$NAME-db" psql -q -U postgres -c "CREATE DATABASE $database"
done
runtime "$NAME-runtime" "$IMAGE" store
[ -z "$OLDER" ] || runtime "$NAME-older" "$OLDER" older

echo "== the packed SDK and CLI, the recipes of the README"
cd "$WORK"
echo '{ "name": "first-user", "private": true, "type": "module" }' > package.json
npm install --silent --no-fund --no-audit --omit=optional "$SDK" "$CLI" pg typescript@5.9 @types/pg @types/node@22
mkdir src
node "$HERE/recipes.mjs" "$README" src/recipes.ts
cp "$HERE/run.ts" "$HERE/model.ts" src/
npx tsc --strict --target es2022 --module nodenext --outDir dist src/*.ts

echo "== run"
export RUNTIME_CONTAINER=$NAME-runtime DATABASE_CONTAINER=$NAME-db
export RUNTIME_URL=http://127.0.0.1:$(port "$NAME-runtime" 8087)
export DATABASE_URL=postgres://postgres:local@127.0.0.1:$(port "$NAME-db" 5432)/app
[ -z "$OLDER" ] || export OLDER_URL=http://127.0.0.1:$(port "$NAME-older" 8087)
node dist/run.js
echo "== OK: $IMAGE"
