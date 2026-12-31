#!/usr/bin/env bash
# Starts this checkout's local Amplify stack, waits for every migration, then runs every *.integration.test.ts
# against it. Fails if any of those tests is skipped, or none run. CI's `database` job runs it on a clean machine.
#
#   scripts/db-tests.sh [flags for `aws amplifygen3 local run`, such as --port 3901]
#
# Needs Docker, Node and AWS CLI 2.43.5 or later, and no AWS account: it hides any credentials from the CLI.
# It refuses to run if this checkout's stack is already up. At the end it stops the stack it started and keeps its data.
set -euo pipefail
cd "$(dirname "$0")/.."

unset AWS_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
export AWS_AMPLIFY_TELEMETRY=0

# Stopping it at the end would take it away from whoever is using it. Before a first run there is no status to read.
state=$(aws amplifygen3 local status --output text --query data.local 2>/dev/null || true)
case "$state" in
  running | restarting | paused)
    echo "This checkout's local stack is already $state. Stop it first (aws amplifygen3 local stop), or test against it: see .ai/testing.md." >&2
    exit 1
    ;;
esac

out=$(mktemp -d)
log="$out/stack.log"
secret=.secrets/client_secrets.env
stack="" made_secret="" waiting=""

# Ends `local run` and everything it started, also when the leader has already gone.
end_stack() {
  if [ -z "$stack" ]; then return; fi
  kill -TERM -- "-$stack" 2>/dev/null || true
  for _ in $(seq 20); do kill -0 -- "-$stack" 2>/dev/null || break; sleep 0.5; done
  kill -KILL -- "-$stack" 2>/dev/null || true
}

cleanup() {
  trap '' INT TERM
  if [ -n "$waiting" ]; then kill "$waiting" 2>/dev/null || true; fi
  if [ -n "$stack" ]; then
    # End `local run` before stopping the stack, or it could still start the backend afterwards.
    end_stack
    aws amplifygen3 local stop > /dev/null 2>&1 || true
  fi
  if [ -n "$made_secret" ]; then rm -f "$secret"; fi
  rm -rf "$out"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The stack won't start without a value for this name. The tests sign in by email, so it is never used.
if [ ! -f "$secret" ]; then
  mkdir -p .secrets
  made_secret=1
  echo "GITHUB_CLIENT_SECRET=unused-by-the-database-tests" > "$secret"
fi

# `local run` applies the migrations, then stays in the foreground as the app's dev server.
# Job control gives it a process group of its own, so that cleanup ends everything it started.
start() {
  : > "$log"
  set -m
  aws amplifygen3 local run "$@" > "$log" 2>&1 < /dev/null &
  stack=$!
  set +m
}
start "$@"

pending() { aws amplifygen3 local migration list --output text --query 'length(data.pending)' 2>/dev/null || echo unknown; }
limit=480
pulls=1
# Asked in this order, so a stack that ends while the migrations are read never counts as ready.
until [ "$(pending)" = 0 ] && kill -0 "$stack" 2>/dev/null; do
  # The public image registry sometimes refuses a shared address, such as a CI runner's (HTTP 429), before any test
  # has run. Only that failure is tried again, and only inside the time limit; anything else fails at once.
  delay=$((pulls * 30))
  if ! kill -0 "$stack" 2>/dev/null && [ "$pulls" -lt 4 ] && [ $((SECONDS + delay)) -lt "$limit" ] &&
    grep -Eq '^\{"ok": *false, *"error": *\{"kind": *"pull_failed"' "$log"; then
    cat "$log" >&2
    end_stack
    echo "Couldn't pull the local backend image (try $pulls of 4). Trying again in $delay seconds." >&2
    # In the background, so that an interrupt ends the wait and cleans up at once.
    sleep "$delay" &
    waiting=$!
    wait "$waiting"
    waiting=""
    pulls=$((pulls + 1))
    start "$@"
    continue
  fi
  if ! kill -0 "$stack" 2>/dev/null || [ "$SECONDS" -gt "$limit" ]; then
    cat "$log" >&2
    echo "The local stack didn't start with every migration applied." >&2
    exit 1
  fi
  sleep 2
done
cat "$log"

LIMPID_BACKEND_URL=$(aws amplifygen3 local status --output text --query data.endpoint)
export LIMPID_BACKEND_URL LIMPID_DB_TESTS=1
npx vitest run .integration.test.ts --reporter=default --reporter=json --outputFile.json="$out/results.json"

# Vitest exits 0 when every test is skipped, so count what really ran, file by file.
node - "$out/results.json" <<'JS'
const { readFileSync, globSync } = require("node:fs");
const results = JSON.parse(readFileSync(process.argv[2], "utf8"));
const files = globSync("src/**/*.integration.test.ts");
const tests = results.testResults.flatMap((f) => f.assertionResults);
const passed = tests.filter((t) => t.status === "passed").length;
const idle = files.filter((f) => !results.testResults.some((r) => r.name.endsWith(f) && r.assertionResults.some((t) => t.status === "passed")));
console.log(`Database tests: ${passed} of ${tests.length} ran and passed, in ${files.length} files.`);
if (passed === 0 || passed !== tests.length || idle.length > 0) {
  console.error(`Every database test must run.${idle.length ? ` No test ran in: ${idle.join(", ")}` : ""}`);
  process.exit(1);
}
JS
