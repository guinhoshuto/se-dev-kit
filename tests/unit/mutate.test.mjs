// scripts/mutate.mjs on a throwaway git checkout with tiny node:test files: no Chrome, no network.
import assert from "node:assert/strict";
import {execFileSync, spawn, spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {once} from "node:events";
import {readdirSync, rmSync} from "node:fs";
import {appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";

import {UsageError, applySwap, mutate, opensChrome, parseArgs, spawnBounded} from "../../scripts/mutate.mjs";
import {gate, takeBrowserSlot} from "../../scripts/run-tests.mjs";
import {chainRound, queueHolds} from "../fixtures/runner/ceding-chain.mjs";
import {underLoad} from "./load.mjs";

const FILES = {
  "lib/math.mjs": "export const sum = (a, b) => a + b;\nexport const unused = 1;\n",
  "lib/wait.mjs": "export const ready = () => Promise.resolve(true);\n",
  "src/answer.mjs": "export const answer = 42;\n",
  "skills/tool.mjs": "export const tool = 1;\n",
  "tests/math.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {sum} from '../lib/math.mjs';\ntest('adds', () => assert.equal(sum(2, 3), 5));\n",
  "tests/wait.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {ready} from '../lib/wait.mjs';\ntest('is ready', async () => assert.equal(await ready(), true));\n",
  "tests/answer.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {answer} from '../dist/answer.mjs';\ntest('answers', () => assert.equal(answer, 42));\n",
  "tests/red.test.mjs": "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('always fails', () => assert.fail('red'));\n"
};
// Uncommitted work under test, like the code a new test is written for: git diff must come back as it was.
const WORK_IN_PROGRESS = "// work in progress\n";
const quiet = () => {};

// A folder's name carries its owner's pid, so a run killed before its t.after (an outer mutate's watchdog kills
// it with SIGKILL) leaves a folder that the next run sweeps.
const alive = pid => {try {process.kill(pid, 0); return true;} catch (error) {return error.code === "EPERM";}};
function sweep(dir = tmpdir()) {
  for (const name of readdirSync(dir)) {
    const owner = /^sws-mutate-[a-z]+-(\d+)-/.exec(name)?.[1];
    if (owner && !alive(Number(owner))) rmSync(join(dir, name), {recursive: true, force: true});
  }
}

async function folder(t, prefix) {
  sweep();
  const path = await mkdtemp(join(tmpdir(), `${prefix}${process.pid}-`));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

async function checkout(t) {
  const root = await folder(t, "sws-mutate-checkout-");
  for (const [path, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, path)), {recursive: true});
    await writeFile(join(root, path), text);
  }
  await mkdir(join(root, "dist"));
  await copyFile(join(root, "src/answer.mjs"), join(root, "dist/answer.mjs"));
  execFileSync("git", ["init", "-q"], {cwd: root, stdio: "ignore"});
  execFileSync("git", ["add", "lib", "src", "skills", "tests"], {cwd: root, stdio: "ignore"});
  await writeFile(join(root, "lib/math.mjs"), FILES["lib/math.mjs"] + WORK_IN_PROGRESS);
  const diff = () => createHash("sha256").update(execFileSync("git", ["diff", "--binary"], {cwd: root})).digest("hex");
  const build = async () => copyFile(join(root, "src/answer.mjs"), join(root, "dist/answer.mjs"));
  return {root, diff, build, read: path => readFile(join(root, path), "utf8")};
}

test("a swap is literal, so $ patterns in the new text survive, and it must match the expected count", () => {
  assert.equal(applySwap("label = 'A'", "'A'", "'$$'"), "label = '$$'");
  assert.equal(applySwap("a-b", "a", "$&$1$`"), "$&$1$`-b");
  assert.equal(applySwap("aa", "a", "b", 2), "bb");
  assert.throws(() => applySwap("x", "y", "z"), /occurs 0 time\(s\), expected 1/);
  assert.throws(() => applySwap("aa", "a", "b"), /occurs 2 time\(s\), expected 1/);
});

test("the CLI takes values that start with -- as code, and keeps --plan apart from a single mutation", () => {
  assert.deepEqual(parseArgs(["lib/x.ts", "--from", "--test-force-exit", "--to", "", "--test", "tests/x.test.mjs"]).mutations,
    [{file: "lib/x.ts", from: "--test-force-exit", to: "", test: "tests/x.test.mjs", name: undefined, occurrences: undefined}]);
  assert.equal(parseArgs(["--plan", "plan.json", "--timeout", "5000"]).timeoutMs, 5000);
  assert.equal(parseArgs(["--plan", "plan.json"]).timeoutMs, 60000);
  assert.throws(() => parseArgs(["--plan", "plan.json", "lib/x.ts"]), /--plan takes every mutation from the file/);
  assert.throws(() => parseArgs(["lib/x.ts", "--from", "a", "--to", "b"]), /--from, --to and --test are required/);
  assert.throws(() => parseArgs(["lib/x.ts", "--from", "a", "--from", "b"]), /only appear once/);
  assert.throws(() => parseArgs(["--plan", "plan.json", "--timeout", "999"]), /--timeout takes milliseconds/);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown option --bogus/);
});

test("a caught mutation is killed, an unchecked one survives, a hang counts as cancelled, and files and git diff come back", async t => {
  const {root, diff, read} = await checkout(t);
  const before = {math: await read("lib/math.mjs"), wait: await read("lib/wait.mjs"), diff: diff()};
  const {code, results} = await mutate([
    {file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/math.test.mjs"},
    {file: "lib/math.mjs", from: "unused = 1", to: "unused = 2", test: "tests/math.test.mjs"},
    {file: "lib/wait.mjs", from: "Promise.resolve(true)", to: "new Promise(() => {})", test: "tests/wait.test.mjs"}
  ], {root, timeoutMs: 1000, log: quiet});
  assert.equal(code, 1, "exit code 1: a mutation survived");
  assert.deepEqual(results.map(result => result.killed), [true, false, true]);
  assert.equal(results[0].fail, 1);
  assert.equal(results[1].pass, 1);
  assert.equal(results[2].cancelled, 1, "a test that never settles is cancelled by --test-timeout");
  assert.equal(results[2].timedOut, false, "the test timeout ends the run, not the watchdog");
  assert.equal(await read("lib/math.mjs"), before.math);
  assert.equal(await read("lib/wait.mjs"), before.wait);
  assert.equal(diff(), before.diff, "git diff is as it was");
  assert.deepEqual(await readdir(join(root, ".cache/mutate")), [], "no backup is left behind");
});

test("a tracked file edited or a commit made while a plan runs stops the next mutation, with what changed", async t => {
  const {root, read} = await checkout(t);
  const plan = [
    {file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/math.test.mjs"},
    {file: "lib/wait.mjs", from: "Promise.resolve(true)", to: "new Promise(() => {})", test: "tests/wait.test.mjs"},
    {file: "lib/math.mjs", from: "unused = 1", to: "unused = 2", test: "tests/math.test.mjs"}
  ];
  const ran = [];
  const edit = async () => writeFile(join(root, "src/answer.mjs"), FILES["src/answer.mjs"] + "// edited mid-run\n");
  await assert.rejects(mutate(plan, {root, timeoutMs: 5000, log: line => {ran.push(line); if (ran.length === 1) return edit();}}), error => {
    assert.ok(error instanceof UsageError);
    assert.match(error.message, /checkout changed since the run started/);
    assert.match(error.message, /\+ .*src\/answer\.mjs/, "the message lists the edited file");
    return true;
  });
  assert.equal(ran.length, 1, "the second mutation never ran");
  assert.equal(await read("lib/math.mjs"), FILES["lib/math.mjs"] + WORK_IN_PROGRESS, "the first mutant was restored");
  assert.deepEqual(await readdir(join(root, ".cache/mutate")), [], "no backup is left behind");
  // A commit moves HEAD without adding a status line for the file already dirty.
  await writeFile(join(root, "src/answer.mjs"), FILES["src/answer.mjs"]);
  ran.length = 0;
  const commit = () => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "mid-run", "--allow-empty"], {cwd: root, stdio: "ignore"});
  commit();
  await assert.rejects(mutate(plan, {root, timeoutMs: 5000, log: line => {ran.push(line); if (ran.length === 1) commit();}}), /HEAD [0-9a-f]{12} -> [0-9a-f]{12}/);
  assert.equal(ran.length, 1);
});

test("a src/ mutation rebuilds dist/ before its test and after the restore, and outside a worktree needs --allow-live-checkout", async t => {
  const {root, build, read} = await checkout(t);
  const mutation = {file: "src/answer.mjs", from: "42", to: "41", test: "tests/answer.test.mjs"};
  await assert.rejects(mutate([mutation], {root, build, log: quiet}), /are live for every agent session/);
  await assert.rejects(mutate([{file: "skills/tool.mjs", from: "1", to: "2", test: "tests/math.test.mjs"}], {root, log: quiet}), /are live for every agent session/, "skills/ is live too");
  const {code, results} = await mutate([mutation], {root, build, allowLiveCheckout: true, timeoutMs: 5000, log: quiet});
  assert.equal(code, 0, "exit code 0: every mutation was killed");
  assert.equal(results[0].killed, true, "the test saw the mutant only through the rebuilt dist/");
  assert.equal(await read("src/answer.mjs"), FILES["src/answer.mjs"]);
  assert.equal(await read("dist/answer.mjs"), FILES["src/answer.mjs"], "dist/ is rebuilt from the restored source");
});

test("after src/ mutations, dist/ is rebuilt from the restored source before a mutation outside src/, so a src/ mutant cannot kill it", async t => {
  const {root, read} = await checkout(t);
  let builds = 0;
  const build = async () => {builds += 1; await copyFile(join(root, "src/answer.mjs"), join(root, "dist/answer.mjs"));};
  // The test reads dist/ and never skills/: it kills both src/ mutations and cannot see the skills/ one.
  const {code, results} = await mutate([
    {file: "src/answer.mjs", from: "42", to: "41", test: "tests/answer.test.mjs"},
    {file: "src/answer.mjs", from: "42", to: "43", test: "tests/answer.test.mjs"},
    {file: "skills/tool.mjs", from: "tool = 1", to: "tool = 2", test: "tests/answer.test.mjs"}
  ], {root, build, allowLiveCheckout: true, timeoutMs: 5000, log: quiet});
  assert.deepEqual(results.map(result => result.killed), [true, true, false], "the skills/ mutation survives: its own change was tested, not the last src/ mutant");
  assert.equal(code, 1, "exit code 1: a mutation survived");
  assert.equal(builds, 4, "dist/ was built for the baselines, for each src/ mutant, and from the restored source before the skills/ mutation, and not again at the end");
  assert.equal(await read("dist/answer.mjs"), FILES["src/answer.mjs"]);
  assert.equal(await read("skills/tool.mjs"), FILES["skills/tool.mjs"]);
});

test("setup errors change nothing: a missing literal, a red baseline, a backup left by a crashed run", async t => {
  const {root, read} = await checkout(t);
  const math = await read("lib/math.mjs");
  await assert.rejects(mutate([{file: "lib/math.mjs", from: "a * b", to: "a / b", test: "tests/math.test.mjs"}], {root, log: quiet}), /lib\/math\.mjs: "from" occurs 0 time/);
  await assert.rejects(mutate([{file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/red.test.mjs"}], {root, timeoutMs: 5000, log: quiet}), /is not green before any mutation/);
  await mkdir(join(root, ".cache/mutate"), {recursive: true});
  await writeFile(join(root, ".cache/mutate/lib__math.mjs.orig"), "crashed run");
  await assert.rejects(mutate([{file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/math.test.mjs"}], {root, log: quiet}), /A previous run left/);
  assert.equal(await read("lib/math.mjs"), math);
});

const exists = path => stat(path).then(() => true, () => false);

// A test under tests/integration that would start Chrome; this one only leaves a mark that it ran.
const CHROME_TEST = "import assert from 'node:assert/strict';\nimport {writeFileSync} from 'node:fs';\nimport test from 'node:test';\nimport {value} from '../../lib/value.mjs';\ntest('stands in for a Chrome test', () => {\n  writeFileSync(new URL('../../ran', import.meta.url), 'ran');\n  assert.equal(value, 1);\n});\n";

/** A throwaway checkout holding copies of the scripts the mutate CLI loads, so the CLI's ROOT is that checkout. */
async function cliCheckout(t) {
  const root = await folder(t, "sws-mutate-cli-");
  for (const path of ["scripts/mutate.mjs", "scripts/run-tests.mjs", "scripts/lib/entry-point.mjs", "scripts/lib/machine.mjs", "scripts/lib/slot-turns.mjs", "scripts/lib/test-history.mjs", "src/shared/render-slot.ts", "dist/shared/render-slot.js"]) {
    await mkdir(dirname(join(root, path)), {recursive: true});
    await copyFile(new URL(`../../${path}`, import.meta.url), join(root, path));
  }
  await writeFile(join(root, "package.json"), JSON.stringify({type: "module"}));
  await mkdir(join(root, "lib"));
  await writeFile(join(root, "lib/value.mjs"), "export const value = 1;\n");
  await mkdir(join(root, "tests/integration"), {recursive: true});
  await writeFile(join(root, "tests/integration/opens-chrome.test.mjs"), CHROME_TEST);
  // A machine check that always says free, so only the slot can stop the run; its tests also set the gate's disk floor to
  // 0 bytes (SE_WIDGET_STUDIO_TEST_MIN_FREE_BYTES), since at 0.4 GiB free the real floor refused the run first (#44). They
  // keep NODE_TEST_CONTEXT in the CLI's environment: outside a test, that floor is refused (#47).
  await writeFile(join(root, "free-machine.py"), "import json\nprint(json.dumps({'livre': True, 'reasons': []}))\n");
  execFileSync("git", ["init", "-q"], {cwd: root, stdio: "ignore"});
  execFileSync("git", ["add", "."], {cwd: root, stdio: "ignore"});
  return root;
}

test("with the render slot held by another process, the CLI stops a mutation whose test starts Chrome before anything runs, naming the holder", {timeout: 60_000}, async t => {
  const root = await cliCheckout(t);
  const slot = join(await folder(t, "sws-mutate-slot-"), "render-slot");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  t.after(() => holder.kill("SIGKILL"));
  await mkdir(slot);
  await writeFile(join(slot, "owner.json"), JSON.stringify({pid: holder.pid, repo: "background-creator", command: "npm run stills", startedAt: new Date().toISOString()}));
  const env = {...process.env, RENDER_SLOT_DIR: slot, MACHINE_CHECK: join(root, "free-machine.py"), SE_WIDGET_STUDIO_TEST_MIN_FREE_BYTES: "0"};
  delete env.RENDER_SLOT_HELD;
  const cli = spawn(process.execPath, ["scripts/mutate.mjs", "lib/value.mjs", "--from", "1", "--to", "2", "--test", "tests/integration/opens-chrome.test.mjs"], {cwd: root, env, stdio: ["ignore", "pipe", "pipe"]});
  let output = "";
  cli.stdout.on("data", chunk => {output += chunk;});
  cli.stderr.on("data", chunk => {output += chunk;});
  const [code] = await once(cli, "close");
  assert.equal(code, 2, output);
  assert.match(output, /tests\/integration\/opens-chrome\.test\.mjs starts Chrome, and the machine is not free for it/);
  assert.match(output, new RegExp(`held by pid ${holder.pid} \\(background-creator: npm run stills\\)`));
  assert.equal(await exists(join(root, "ran")), false, "the test that starts Chrome never ran, not even its baseline");
  assert.equal(await readFile(join(root, "lib/value.mjs"), "utf8"), "export const value = 1;\n");
  assert.equal(JSON.parse(await readFile(join(slot, "owner.json"), "utf8")).pid, holder.pid, "the slot stays with its holder");
});

test("held by a chain of the harness that cedes, the slot refuses the CLI, whose printed command waits in the queue, goes in between two of the chain's rounds and runs the mutation under that slot", {timeout: 60_000}, async t => {
  const root = await cliCheckout(t);
  // The stand-in writes `ran` into the checkout while the plan runs; git must not count it as a change.
  await appendFile(join(root, ".git/info/exclude"), "ran\n");
  const slot = join(await folder(t, "sws-mutate-slot-"), "render-slot");
  // The stand-in notes when it ran, the slot's owner then, and the slot it inherited.
  await writeFile(join(root, "tests/integration/under-slot.test.mjs"), [
    "import assert from 'node:assert/strict';",
    "import {readFileSync, writeFileSync} from 'node:fs';",
    "import test from 'node:test';",
    "import {value} from '../../lib/value.mjs';",
    "test('stands in for a Chrome test', () => {",
    `  const owner = JSON.parse(readFileSync(${JSON.stringify(join(slot, "owner.json"))}, 'utf8'));`,
    "  writeFileSync(new URL('../../ran', import.meta.url), JSON.stringify({at: Date.now(), owner, held: process.env.RENDER_SLOT_HELD}));",
    "  assert.equal(value, 1);",
    "});",
    ""
  ].join("\n"));
  // The queued run asks no machine check (RENDER_SLOT_CHECK=off); the mutate it runs asks the free one, on a free disk.
  const env = {...process.env, RENDER_SLOT_DIR: slot, RENDER_SLOT_CHECK: "off", MACHINE_CHECK: join(root, "free-machine.py"), SE_WIDGET_STUDIO_TEST_MIN_FREE_BYTES: "0"};
  for (const name of ["RENDER_SLOT_HELD", "RENDER_SLOT_CEDE"]) delete env[name];
  const script = "dist/shared/render-slot.js";
  const first = chainRound(t, {script, label: "chain.1", env, cwd: root});
  await first.holding;
  // The chain's next round already waits in the queue, ahead of anyone who comes now.
  const second = chainRound(t, {script, label: "chain.2", env, cwd: root});
  await queueHolds(slot, 1);

  const cli = spawn(process.execPath, ["scripts/mutate.mjs", "lib/value.mjs", "--from", "value = 1", "--to", "value = 2", "--test", "tests/integration/under-slot.test.mjs"], {cwd: root, env, stdio: ["ignore", "pipe", "pipe"]});
  let refusal = "";
  cli.stdout.on("data", chunk => {refusal += chunk;});
  cli.stderr.on("data", chunk => {refusal += chunk;});
  const [refused] = await once(cli, "close");
  assert.equal(refused, 2, refusal);
  assert.match(refusal, new RegExp(`held by pid ${first.round.pid} \\(.+: hold: chain\\.1\\)`));
  const command = refusal.trim().split("\n").at(-1).trim();
  assert.equal(command, "RENDER_SLOT_CEDE=1 node dist/shared/render-slot.js run -- node scripts/mutate.mjs lib/value.mjs --from 'value = 1' --to 'value = 2' --test tests/integration/under-slot.test.mjs");

  // A shell reads the printed command as it stands.
  const queued = spawn("/bin/sh", ["-c", `exec env ${command}`], {cwd: root, env, stdio: ["ignore", "pipe", "pipe"]});
  t.after(() => queued.kill("SIGKILL"));
  let output = "";
  queued.stdout.on("data", chunk => {output += chunk;});
  queued.stderr.on("data", chunk => {output += chunk;});
  await queueHolds(slot, 2);
  // The queued run cedes as the chain does (HAR-817), so the two go in the order they came: after the round already
  // waiting, ahead of the one that comes next.
  first.round.kill("SIGTERM");
  await second.holding;
  const third = chainRound(t, {script, label: "chain.3", env, cwd: root});
  await queueHolds(slot, 2);
  const released = Date.now();
  second.round.kill("SIGTERM");
  const [code] = await once(queued, "close");
  assert.equal(code, 0, output);
  assert.match(output, /^1 of 1 mutation\(s\) killed\.$/m);
  const ran = JSON.parse(await readFile(join(root, "ran"), "utf8"));
  assert.ok(ran.at > released, "the mutation ran after the chain's second round let go");
  assert.match(ran.owner.command, /^node scripts\/mutate\.mjs lib\/value\.mjs /, "under the slot of the queued run, named after its command");
  assert.equal(ran.held, String(ran.owner.pid), "which the mutation inherited");
  assert.ok(await third.holding > ran.at, "the chain's next round took the slot only after the mutation ran");
  assert.equal(await readFile(join(root, "lib/value.mjs"), "utf8"), "export const value = 1;\n");
});

test("a refusal that waiting can end prints the command that runs mutate again in the render slot queue; one it cannot end does not", {timeout: 60_000}, async t => {
  const {root} = await checkout(t);
  await mkdir(join(root, "tests/integration"));
  await writeFile(join(root, "tests/integration/sum.test.mjs"), FILES["tests/math.test.mjs"].replace("'../lib/math.mjs'", "'../../lib/math.mjs'"));
  const mutations = [{file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/integration/sum.test.mjs"}];
  const refusal = verdict => mutate(mutations, {root, machine: async () => verdict, timeoutMs: 5000, log: quiet}).then(() => assert.fail("mutate ran"), error => {
    assert.ok(error instanceof UsageError, String(error));
    return error.message;
  });
  const busy = await refusal({ok: false, wait: true, reason: "the machine check says to wait: the game is open"});
  assert.match(busy, /the machine check says to wait: the game is open\nNo test ran and nothing was mutated\.\nTo wait for it in the render slot queue, .+, run:\n {2}RENDER_SLOT_CEDE=1 node dist\/shared\/render-slot\.js run -- node scripts\/mutate\.mjs /);
  const orphan = await refusal({ok: false, reason: "this checkout left 1 orphan process(es) (PID 1); run npm run kill-stale"});
  assert.match(orphan, /run npm run kill-stale\nNo test ran and nothing was mutated\.$/);
});

test("a mutation whose test starts Chrome runs holding the render slot, which its test inherits, and gives the slot back", {timeout: 60_000}, async t => {
  const {root, read} = await checkout(t);
  const slot = join(await folder(t, "sws-mutate-slot-"), "render-slot");
  // Each run notes who owns the slot as it starts, and which owner it inherited.
  await mkdir(join(root, "tests/integration"));
  await writeFile(join(root, "tests/integration/sum.test.mjs"), [
    "import assert from 'node:assert/strict';",
    "import {appendFileSync, readFileSync} from 'node:fs';",
    "import test from 'node:test';",
    "import {sum} from '../../lib/math.mjs';",
    "test('adds', () => {",
    `  const owner = JSON.parse(readFileSync(${JSON.stringify(join(slot, "owner.json"))}, 'utf8')).pid;`,
    "  appendFileSync(new URL('../../seen.txt', import.meta.url), `${owner} ${process.env.RENDER_SLOT_HELD}\\n`);",
    "  assert.equal(sum(2, 3), 5);",
    "});",
    ""
  ].join("\n"));
  // The test writes seen.txt into the checkout while the plan runs; git must not count it as a change.
  await appendFile(join(root, ".git/info/exclude"), "seen.txt\n");
  const machine = () => gate({take: () => takeBrowserSlot({dir: slot}), check: async () => ({ok: true}), pauseMs: 0});
  const {code, results} = await mutate([{file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/integration/sum.test.mjs"}], {root, machine, timeoutMs: 5000, log: quiet});
  assert.equal(code, 0);
  assert.equal(results[0].killed, true);
  assert.equal(results[0].fail, 1, "the mutant failed its assertion, not its slot check");
  const runs = (await read("seen.txt")).trim().split("\n");
  assert.deepEqual(runs, [`${process.pid} ${process.pid}`, `${process.pid} ${process.pid}`], "the baseline and the mutant ran while this process held the slot, which they inherited");
  assert.equal(await exists(slot), false, "the slot is free once the run ends");
});

test("the CLI runs a light mutation in the light queue while a render holds the render slot, and one that names the encoder out of it", {timeout: 60_000}, async t => {
  const root = await cliCheckout(t);
  await appendFile(join(root, ".git/info/exclude"), "ran\n");
  const slot = join(await folder(t, "sws-mutate-slot-"), "render-slot");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  t.after(() => holder.kill("SIGKILL"));
  await mkdir(slot);
  await writeFile(join(slot, "owner.json"), JSON.stringify({pid: holder.pid, repo: "background-creator", command: "npm run stills", startedAt: new Date().toISOString()}));
  // The stand-in notes whether the light turn was taken as it ran.
  const body = [
    "import assert from 'node:assert/strict';",
    "import {appendFileSync, existsSync} from 'node:fs';",
    "import test from 'node:test';",
    "import {value} from '../../lib/value.mjs';",
    "test('value', () => {",
    `  appendFileSync(new URL('../../ran', import.meta.url), existsSync(${JSON.stringify(`${slot}-light/owner.json`)}) + ' ');`,
    "  assert.equal(value, 1);",
    "});",
    ""
  ].join("\n");
  await mkdir(join(root, "tests/unit"));
  await writeFile(join(root, "tests/unit/light.test.mjs"), body);
  // Put together from parts: this file's own plan stays light (isLight reads it).
  await writeFile(join(root, "tests/unit/encodes.test.mjs"), `// ${["ff", "mpeg"].join("")}\n${body}`);
  const env = {...process.env, RENDER_SLOT_DIR: slot, MACHINE_CHECK: join(root, "free-machine.py")};
  for (const name of ["RENDER_SLOT_HELD", "RENDER_SLOT_CEDE", "LIGHT_MUTATIONS_HELD"]) delete env[name];
  const run = name => spawnSync(process.execPath, ["scripts/mutate.mjs", "lib/value.mjs", "--from", "value = 1", "--to", "value = 2", "--test", `tests/unit/${name}.test.mjs`], {cwd: root, env, encoding: "utf8"});
  for (const [name, inTurn] of [["light", "true true "], ["encodes", "false false "]]) {
    await rm(join(root, "ran"), {force: true});
    const {status, stdout, stderr} = run(name);
    assert.equal(status, 0, stdout + stderr);
    assert.equal(await readFile(join(root, "ran"), "utf8"), inTurn, `${name}: the baseline and the mutant`);
  }
});

test("a mutation whose test starts no Chrome runs while the machine is busy, without asking it", {timeout: 60_000}, async t => {
  const {root} = await checkout(t);
  let asked = 0;
  const machine = async () => {asked += 1; return {ok: false, reason: "the game is open"};};
  const {code} = await mutate([{file: "lib/math.mjs", from: "a + b", to: "a - b", test: "tests/math.test.mjs"}], {root, machine, timeoutMs: 5000, log: quiet});
  assert.equal(code, 0);
  assert.equal(asked, 0);
  assert.equal(opensChrome("tests/integration/capture.test.mjs"), true);
  assert.equal(opensChrome("tests/unit/mutate.test.mjs"), false);
  assert.equal(opensChrome("tests/web/jobs.test.ts"), false, "mutate skips the [browser] web tests, so the rest of a web file starts no Chrome");
});

// Nothing a run starts outlives it (THB-21 in etsy-thumb-generator): the processes below name the checkout on their
// command line, and the grandchild runs detached, in a group of its own, as Playwright starts Chrome.
const table = () => execFileSync("ps", ["-axo", "pid=,ppid=,command="], {encoding: "utf8"}).trim().split("\n")
  .map(line => {const [pid, ppid, ...command] = line.trim().split(/\s+/); return {pid: Number(pid), ppid: Number(ppid), command: command.join(" ")};});
const processesOf = root => table().filter(row => row.command.includes(root) && row.pid > 1 && row.pid !== process.pid).map(row => row.pid);
function descendants(pid) {
  const rows = table();
  const tree = [pid];
  for (let i = 0; i < tree.length; i++) tree.push(...rows.filter(row => row.ppid === tree[i]).map(row => row.pid));
  return tree.slice(1);
}
const living = pids => {const all = new Set(table().map(row => row.pid)); return pids.filter(pid => all.has(pid));};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await pause(100)) if (check()) return true;
  return check();
}
function reapAfter(t, pids) {
  t.after(() => {for (const pid of [...pids()]) {try {process.kill(pid, "SIGKILL");} catch { /* gone */ }}});
}
const GRANDCHILD = marker => `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ${JSON.stringify(marker)}], {detached: true, stdio: ['ignore', 'inherit', 'inherit']}).unref();`;
// A grandchild left in the run's group by a parent that exits at once: launchd adopts it before the leash notes it.
// With `delayMs`, the parent waits that long before it starts the grandchild, as a slow start on a loaded machine does.
const ORPHAN = (marker, cp = "require('node:child_process')", delayMs = 0) => {
  const start = `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ${JSON.stringify(marker)}, 'orphan'], {stdio: 'ignore'}); process.exit(0);`;
  return `${cp}.spawn(process.execPath, ['-e', ${JSON.stringify(delayMs ? `setTimeout(() => {${start}}, ${delayMs});` : start)}], {stdio: 'ignore'});`;
};
// A group leader the run leaves in its tree, as Playwright's Chrome or a leash nested in the test, with an orphan in its
// group: once the leader dies, only the kill of its group reaches the orphan.
const LEADER = (marker, delayMs = 0) => `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`${ORPHAN(marker, undefined, delayMs)} setInterval(() => {}, 1000);`)}, ${JSON.stringify(marker)}], {detached: true, stdio: 'ignore'});`;
const orphanOf = root => table().some(row => row.ppid === 1 && row.command.includes(root) && row.command.endsWith(" orphan"));

// Issue #50: a fixed 2.5 s for launchd to adopt the orphan, under a fixed 3 s watchdog, missed on a loaded machine (the
// gate's unit suite at load 100 to 200 on 8 cores, and once at a normal load behind the suite's own parallel files).
// So the hung run's limit grows by observation: an attempt whose watchdog fires before the orphan is adopted ran
// slower than its limit, and the next one gets twice that. The orphan is watched for as long as the run hangs.
const HUNG_LIMITS = [3000, 6000, 12_000, 24_000];
const HUNG_TIMEOUT = HUNG_LIMITS.reduce((sum, limit) => sum + limit, 0) + HUNG_LIMITS.length * (underLoad(5000) + underLoad(7000)) + 30_000;
async function whileRunning(check, running) {
  let ended = false;
  running.then(() => {ended = true;}, () => {ended = true;});
  for (; !ended; await pause(100)) if (check()) return true;
  return false;
}
/** Runs `script(root)` hung under the watchdog until an attempt sees its orphan adopted; returns the attempts it took. */
async function hungRun(t, root, script) {
  reapAfter(t, () => processesOf(root));
  const seen = [];
  for (const limit of HUNG_LIMITS) {
    const started = Date.now();
    const running = spawnBounded(process.execPath, ["-e", script(root), root], {cwd: root, limitMs: limit});
    const orphaned = await whileRunning(() => orphanOf(root), running);
    const run = await running;
    const elapsed = Date.now() - started;
    assert.equal(run.timedOut, true, `the watchdog fired (limit ${limit} ms)`);
    assert.ok(elapsed < limit + underLoad(7000), `the run ended ${elapsed} ms after it started, under a limit of ${limit} ms`);
    assert.ok(await until(() => !processesOf(root).length, underLoad(5000)), `still running after the ${limit} ms attempt: ${processesOf(root)}`);
    seen.push(`${limit} ms: ${orphaned ? "adopted" : "not yet adopted"} after ${elapsed} ms`);
    if (orphaned) return seen.length;
  }
  assert.fail(`the orphan was never adopted by launchd while the run hung: ${seen.join("; ")}`);
}

test("a folder whose owner died is swept when the next is made, and one whose owner lives is kept", async t => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  t.after(() => holder.kill("SIGKILL"));
  const names = {dead: `sws-mutate-checkout-${dead}-x`, living: `sws-mutate-checkout-${holder.pid}-x`, launchd: "sws-mutate-checkout-1-x"};
  for (const name of Object.values(names)) {
    await mkdir(join(tmpdir(), name));
    t.after(() => rm(join(tmpdir(), name), {recursive: true, force: true}));
  }
  assert.equal(alive(dead), false, "the dead owner's pid is free");
  await folder(t, "sws-mutate-checkout-");
  assert.equal(await exists(join(tmpdir(), names.dead)), false, "the dead owner's folder is gone");
  assert.equal(await exists(join(tmpdir(), names.living)), true, "a living owner's folder stays");
  assert.equal(await exists(join(tmpdir(), names.launchd)), true, "an owner this user may not signal (EPERM) counts as alive");
});

test("the watchdog stops a hung run and everything it started, a detached grandchild and an orphan in its group included", {timeout: HUNG_TIMEOUT}, async t => {
  const root = await folder(t, "sws-mutate-hang-");
  await hungRun(t, root, marker => `${GRANDCHILD(marker)} ${ORPHAN(marker)} setInterval(() => {}, 1000);`);
});

test("the watchdog's reap takes the group of a leader in the run's tree, and the orphan adopted there", {timeout: HUNG_TIMEOUT}, async t => {
  const root = await folder(t, "sws-mutate-nested-");
  await hungRun(t, root, marker => `${LEADER(marker)} setInterval(() => {}, 1000);`);
});

test("the watchdog tests grow the hung run's limit when its orphan starts later than the first limit, as on a loaded machine", {timeout: HUNG_TIMEOUT}, async t => {
  const root = await folder(t, "sws-mutate-slow-");
  // The orphan's parent waits 3.5 s, past the first 3 s limit: only a later, longer attempt sees it adopted.
  const attempts = await hungRun(t, root, marker => `${GRANDCHILD(marker)} ${ORPHAN(marker, undefined, 3500)} setInterval(() => {}, 1000);`);
  assert.ok(attempts >= 2, `took ${attempts} attempt(s)`);
});

// Issue #63: the next two tests kept fixed deadlines after #50, and the first gate of #59 stopped on the stray run's
// 15 s at load 12 on 8 cores. Their deadlines come from here, each stretched by the load per core (`at` simulates one,
// as tests/unit/load.test.mjs does): a test reads its waits when it runs, its node:test timeout when this file loads.
const strayDeadlines = at => ({timeout: underLoad(30_000, at), ends: underLoad(15_000, at), watchdog: underLoad(20_000, at), gone: underLoad(5000, at)});
const killDeadlines = at => ({timeout: underLoad(60_000, at), hangs: underLoad(20_000, at), testTimeout: underLoad(60_000, at), gone: underLoad(5000, at)});

test("the stray-child and SIGKILL tests' deadlines grow with the load and keep their order: 3x at 24 on 8 cores, 25x at 200", () => {
  const idle = {stray: strayDeadlines({load: 0, cores: 8}), kill: killDeadlines({load: 0, cores: 8})};
  for (const [load, times] of [[24, 3], [200, 25]]) {
    const at = {load, cores: 8};
    const stray = strayDeadlines(at);
    const kill = killDeadlines(at);
    for (const [name, ms] of Object.entries(idle.stray)) assert.equal(stray[name], ms * times, `stray ${name} at load ${load}`);
    for (const [name, ms] of Object.entries(idle.kill)) assert.equal(kill[name], ms * times, `SIGKILL ${name} at load ${load}`);
    assert.ok(stray.ends < stray.watchdog, "the run has to end before its watchdog fires, so a run that hangs reads as one");
    assert.ok(stray.ends + stray.gone < stray.timeout, "the stray test's timeout covers its waits");
    assert.ok(kill.hangs < kill.testTimeout, "mutate's per-test timeout leaves the mutant hanging past the wait for it");
    assert.ok(kill.hangs + kill.gone < kill.timeout, "the SIGKILL test's timeout covers its waits");
  }
});

test("a run that exits leaving a child on its output pipe ends, and the child is gone", {timeout: strayDeadlines().timeout}, async t => {
  const {ends, watchdog, gone} = strayDeadlines();
  const root = await folder(t, "sws-mutate-stray-");
  reapAfter(t, () => processesOf(root));
  const run = await Promise.race([
    spawnBounded(process.execPath, ["-e", `${GRANDCHILD(root)} setTimeout(() => process.exit(0), 1500);`, root], {cwd: root, limitMs: watchdog}),
    pause(ends).then(() => "hung")
  ]);
  assert.notEqual(run, "hung", `the run ended although its child held the output pipe (waited ${ends} ms)`);
  assert.equal(run.exitCode, 0);
  assert.equal(run.timedOut, false);
  assert.ok(await until(() => !processesOf(root).length, gone), `still running after ${gone} ms: ${processesOf(root)}`);
});

test("mutate killed with SIGKILL mid-hang takes its test run, the detached grandchild and an orphan in its group with it", {timeout: killDeadlines().timeout}, async t => {
  const {hangs, testTimeout, gone} = killDeadlines();
  const {root} = await checkout(t);
  const hang = {file: "lib/wait.mjs", from: "Promise.resolve(true)", to: `(import('node:child_process').then(c => {c.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ${JSON.stringify(root)}], {detached: true, stdio: 'ignore'}); ${ORPHAN(root, "c")}}), new Promise(() => {}))`, test: "tests/wait.test.mjs"};
  const script = `import {mutate} from ${JSON.stringify(new URL("../../scripts/mutate.mjs", import.meta.url).href)}; await mutate([${JSON.stringify(hang)}], {root: ${JSON.stringify(root)}, timeoutMs: ${testTimeout}, log: () => {}});`;
  const driver = spawn(process.execPath, ["--input-type=module", "-e", script], {stdio: "ignore"});
  let tree = [];
  reapAfter(t, () => [driver.pid, ...tree, ...processesOf(root)]);
  const hanging = await until(() => {
    tree = descendants(driver.pid);
    const rows = table();
    return rows.some(row => tree.includes(row.pid) && row.command.includes("setInterval") && row.command.includes(root))
      && rows.some(row => row.ppid === 1 && row.command.includes(root) && row.command.endsWith(" orphan"));
  }, hangs);
  assert.ok(hanging, `the mutant's grandchild and orphan never started within ${hangs} ms: ${JSON.stringify(tree)}`);
  assert.ok(tree.length >= 4, `the leash, the runner, the test file and the grandchild: ${JSON.stringify(tree)}`);
  driver.kill("SIGKILL");
  assert.ok(await until(() => !living(tree).length && !processesOf(root).length, gone), `still running after ${gone} ms: ${living(tree)} ${processesOf(root)}`);
});
