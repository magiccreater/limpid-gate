#!/usr/bin/env node
// Makes the demo repo's default branch require `limpid/gate` from the Limpid App only,
// and require branches to be up to date. No bypass actors, so admins are blocked too.
// Idempotent: updates the ruleset if it already exists.
//
//   node scripts/t004/apply-ruleset.mjs
import { DEMO, GATE, api, must, ourAppId } from "./gh.mjs";

const NAME = "Limpid Gate required";
const appId = ourAppId();
const ruleset = {
  name: NAME,
  target: "branch",
  enforcement: "active",
  bypass_actors: [],
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: true,
        do_not_enforce_on_create: false,
        // Pinned to our App: a same-named check from any other app or a workflow doesn't satisfy it.
        required_status_checks: [{ context: GATE, integration_id: appId }],
      },
    },
  ],
};

const existing = (api("GET", `repos/${DEMO}/rulesets`).json ?? []).find((r) => r.name === NAME);
const result = existing
  ? must("PUT", `repos/${DEMO}/rulesets/${existing.id}`, ruleset)
  : must("POST", `repos/${DEMO}/rulesets`, ruleset);
console.log(`${existing ? "Updated" : "Created"} ruleset "${result.name}" (id ${result.id}) on ${DEMO}: requires ${GATE} from App ${appId}.`);
