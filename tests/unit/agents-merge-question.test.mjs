import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// Step 4 of a session on one issue asks one question that offers the merge and the comment. On 2026-12-14 the sessions
// of #82 and #83 each put the push in that question as well, and then the push's own permission box asked the owner a
// second time (#84). In a terminal the question still leaves the push out. In Orca, since 2026-11-25, the push opens no
// permission box: left out of the question, it goes out with no yes, so there the question carries it. In both, the push
// runs last, in a command of its own.
const agents = readFileSync(resolve(import.meta.dirname, "../../AGENTS.md"), "utf8");
const step = agents.split("\n").find((line) => line.startsWith("4. One question"));
const YES = "With the yes:";

test("AGENTS.md step 4: the question carries the push in Orca, and leaves it out in a terminal", () => {
  assert.ok(step, "AGENTS.md has no step starting with `4. One question`");
  const yes = step.indexOf(YES);
  assert.ok(yes > 0, "step 4 has no `With the yes:` clause");
  const question = step.slice(0, yes);
  assert.ok(question.includes("offers together the merge into `main` and the comment"), "step 4 does not offer the merge and the comment together");
  assert.ok(question.includes("In Orca the `git push` opens no permission box: a push the question left out goes out with no yes at all."), "step 4 does not say that a push from Orca opens no permission box");
  assert.ok(question.includes("There the question carries the push with the merge, in Portuguese and word for word: «Faço o merge da `wip/x` na `main` do `<repo>`, com push?», with the option «Sim»; the issue comment goes in the option's description."), "step 4 does not give the words of the question that carries the push in Orca");
  assert.ok(question.includes("In a terminal the permission box is the yes, and the question leaves the push out: a question that also offers it asks twice"), "step 4 does not leave the push out of the question in a terminal, or does not say why");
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
  assert.ok(!answer.includes("permission box"), "step 4 still promises that the push's permission box is the owner's yes, false in Orca");
  assert.ok(!step.slice(0, yes).includes("git push origin"), "the push command appears in the question part of step 4");
});
