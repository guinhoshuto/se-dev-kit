import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// A session on one issue that changes a file a mutation plan names hands that change to the vault's `implementador`
// subagent: on 2026-12-13 a session that changed `se-editor-transaction.mjs`, its tests and its plans in the main
// conversation reached about 304k tokens of context on a small issue. The session writes the spec, reviews the
// result and runs the gate (#82). The checks read step 1 of «A session on one issue», so the sentence moved
// elsewhere fails.
const agents = readFileSync(resolve(import.meta.dirname, "../../AGENTS.md"), "utf8");
const section = agents.split(/^## A session on one issue$/m)[1].split(/^## |^<!--/m)[0];
const step = section.split("\n").find((line) => line.startsWith("1. ")) ?? "";

test("AGENTS.md step 1 hands a change to a mutated file to the implementador subagent", () => {
  assert.ok(
    step.includes("When the change touches a file that a `tests/**/*.mutations.json` names, the session writes the spec"),
    "step 1 does not tie the hand-off to a change that touches a file a mutation plan names"
  );
  assert.ok(
    step.includes("in the live checkout's `.cache/issue-<N>/SPEC.md`"),
    "step 1 does not put the spec in the live checkout's .cache/issue-<N>/SPEC.md"
  );
  assert.ok(
    step.includes("hands the change, its tests and its mutations to the `implementador` subagent"),
    "step 1 does not hand the change, its tests and its mutations to the implementador subagent"
  );
  assert.ok(
    step.includes("the session itself reviews the result and runs the gate"),
    "step 1 does not keep the review and the gate with the session"
  );
});

test("AGENTS.md step 1 names the hand-off before the commit", () => {
  const handOff = step.indexOf("`implementador` subagent");
  const commit = step.indexOf("The commit on that branch, with no question, says `Closes #N`.");
  assert.ok(handOff >= 0 && commit > handOff, "the implementador hand-off does not come before the commit in step 1");
});
