import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// Step 1 of a session on one issue asked for the topic's tests and its plan's mutations, but not for the check of
// every plan against the code. On 2026-12-01 #66's session ran only gate.test.mjs and its own plan and reported green;
// the first gate stopped at `unit` in mutation-plans.test.mjs, because the `from` of not-covered-tests.mutations.json
// now occurred twice in gate.mjs (#69). The README pitfall already said so; the step now says it too.
const ROOT = resolve(import.meta.dirname, "../..");
const agents = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
const readme = readFileSync(resolve(ROOT, "README.md"), "utf8");
const step = agents.split("\n").find((line) => line.startsWith("1. The work in its worktree"));
const pitfalls = readme.split(/^## Known pitfalls$/m)[1].split(/^## /m)[0];
const pitfall = pitfalls.split(/^- /m).find((bullet) => bullet.includes("After a change to a file that a plan mutates"));
const COMMAND = /`node --test (tests\/unit\/[\w.-]+\.test\.mjs)`/;

test("AGENTS.md step 1 checks every mutation plan before the commit when the diff touches a mutated file", () => {
  assert.ok(step, "AGENTS.md has no step starting with `1. The work in its worktree`");
  const run = step.match(COMMAND);
  assert.ok(run, "step 1 names no `node --test tests/unit/<file>.test.mjs`");
  const source = readFileSync(resolve(ROOT, run[1]), "utf8");
  assert.match(source, /checkPlans\(ROOT\)/, `${run[1]}, named by step 1, does not check every plan of the repository`);
  assert.ok(
    step.includes("when the diff touches a file that a `tests/**/*.mutations.json` names"),
    "step 1 does not say when to run the plan check: a diff that touches a file a plan names"
  );
  const commit = step.indexOf("says `Closes #N`");
  assert.ok(commit >= 0, "step 1 does not commit with `Closes #N`");
  assert.ok(run.index < commit, "step 1 runs the plan check after the commit");
});

test("AGENTS.md step 1 and the README pitfall name the same plan check", () => {
  assert.ok(pitfall, "README «Known pitfalls» has no bullet saying «After a change to a file that a plan mutates»");
  const fromReadme = pitfall.match(COMMAND);
  assert.ok(fromReadme, "the README pitfall names no `node --test tests/unit/<file>.test.mjs`");
  assert.equal(step?.match(COMMAND)?.[1], fromReadme[1], "step 1 and the README pitfall name different commands");
});
