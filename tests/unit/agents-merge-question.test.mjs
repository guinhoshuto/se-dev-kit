import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// Step 4 of a session on one issue asks one question that offers the merge and the comment. On 2026-12-14 the sessions
// of #82 and #83 each put the push in that question as well, and then the push's own permission box asked the owner a
// second time (#84). The question never cites the push: the push runs last, in a command of its own, and its yes is
// that command's permission box.
const agents = readFileSync(resolve(import.meta.dirname, "../../AGENTS.md"), "utf8");
const step = agents.split("\n").find((line) => line.startsWith("4. One question"));
const YES = "With the yes:";

test("AGENTS.md step 4: the question that offers the merge and the comment never cites the push", () => {
  assert.ok(step, "AGENTS.md has no step starting with `4. One question`");
  const yes = step.indexOf(YES);
  assert.ok(yes > 0, "step 4 has no `With the yes:` clause");
  const question = step.slice(0, yes);
  assert.ok(question.includes("offers together the merge into `main` and the comment"), "step 4 does not offer the merge and the comment together");
  assert.ok(question.includes("never cites the push"), "the question part of step 4 does not say the question never cites the push");
  assert.ok(!question.includes("offers the push"), "the question part of step 4 offers the push");
  assert.ok(!question.includes("is an option of that question"), "the question part of step 4 makes the push an option of the question");
  assert.ok(question.includes("a question that also offers it asks twice"), "step 4 does not say why: a question that also offers the push asks twice");
});

test("AGENTS.md step 4: the push comes after the merge and its build, in a command of its own", () => {
  const yes = step.indexOf(YES);
  const answer = step.slice(yes);
  const merge = answer.indexOf("`git merge --no-ff`");
  const build = answer.indexOf("its build as the section above says");
  const push = answer.indexOf("`git push origin <sha>:refs/heads/main`");
  assert.ok(merge >= 0 && build >= 0 && push >= 0, "step 4 lacks the merge, its build or the push command");
  assert.ok(merge < build && build < push, "step 4 does not order the merge, then its build, then the push");
  assert.ok(answer.includes("the push last, in a command of its own, by the merge's sha"), "step 4 does not run the push last in a command of its own");
  assert.ok(answer.includes("its permission box being the owner's yes"), "step 4 does not make the push's permission box the owner's yes");
  assert.ok(!step.slice(0, yes).includes("git push"), "the push command appears in the question part of step 4");
});
