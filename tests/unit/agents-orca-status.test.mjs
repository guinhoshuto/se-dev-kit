import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// Step 6 of an Orca session marks its workspace completed. On 2026-11-26 the session of #59 ran the `orca worktree
// set`, read only the last lines of its text reply, which do not carry the status, and told the owner the workspace
// was completed without reading it back (#62). The step now reads the status back and names it. Both commands select
// the worktree by its path, as step 5 of the video-extractor queue README does: `current` names the cwd's worktree,
// the live checkout's after the merge, and two repos with two commands for one step had a session carry one into the
// other (#68).
const agents = readFileSync(resolve(import.meta.dirname, "../../AGENTS.md"), "utf8");
const step = agents.split("\n").find((line) => line.startsWith("6. Started by Orca:"));

// The shape `orca worktree show --worktree path:<worktree> --json` printed on 2026-12-14, trimmed to the keys around
// the status.
const showReply = {
  id: "00000000-0000-0000-0000-000000000000",
  ok: true,
  result: {
    worktree: {
      id: "repo-id::/path/to/worktree",
      path: "/path/to/worktree",
      branch: "refs/heads/wip/task",
      displayName: "Task",
      linkedIssue: 68,
      workspaceStatus: "completed",
    },
  },
};

const SET = /`orca worktree set --worktree (\S+) --workspace-status completed`/;
const SHOW = /`orca worktree show --worktree (\S+) --json \| jq -r (\.[A-Za-z.]+)`/;

test("AGENTS.md reads the Orca workspace status back after marking it completed", () => {
  assert.ok(step, "AGENTS.md has no step starting with `6. Started by Orca:`");
  const set = step.match(SET);
  assert.ok(set, "step 6 does not mark the workspace completed with `orca worktree set --worktree <selector>`");
  const readBack = step.match(SHOW);
  assert.ok(readBack, "step 6 does not read the status back with `orca worktree show --worktree <selector> --json | jq -r <path>`");
  assert.ok(readBack.index > set.index, "step 6 reads the status back before it marks the workspace");
  const value = readBack[2]
    .split(".")
    .slice(1)
    .reduce((node, key) => (node === undefined ? undefined : node[key]), showReply);
  assert.equal(value, "completed", `the jq path ${readBack[2]} does not reach workspaceStatus`);
});

test("AGENTS.md marks and reads back the Orca workspace by the same path: selector, never by current", () => {
  const set = step.match(SET);
  const readBack = step.match(SHOW);
  assert.equal(set?.[1], "path:<worktree>", "step 6 does not mark the workspace by `path:<worktree>`");
  assert.equal(readBack?.[1], "path:<worktree>", "step 6 does not read the status back by `path:<worktree>`");
  assert.ok(!step.includes("--worktree current"), "a step 6 command still selects the worktree with `--worktree current`");
  assert.ok(!step.includes("orca worktree current --json"), "step 6 still reads the status with `orca worktree current --json`");
});

test("AGENTS.md makes the last answer name the status it read back, or say it could not confirm it", () => {
  assert.ok(step.includes("The last answer names the status it read back;"), "the last answer does not name the status");
  assert.ok(
    step.includes(
      "when the command fails or prints anything but `completed`, it says the workspace could not be confirmed completed"
    ),
    "the last answer does not say when the workspace could not be confirmed"
  );
});
