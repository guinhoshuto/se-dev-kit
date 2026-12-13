import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import test from "node:test";
import {EXIT, UsageError, changedPlans, dryRun, dryRunLine, gateBase, gitState, notCoveredSuites, parseArgs, runGate, shellQuote} from "../../scripts/gate.mjs";
import {SUITES} from "../../scripts/run-tests.mjs";

// npm run gate is the gate of a session on one issue (AGENTS.md step 2). Sessions wrote their own zsh chains, which
// waited on `maquina_livre.py --esperar` before npm run build while the render-slot queue moved (86 min before each
// build, #38); the gate puts the build in that queue and runs the steps in their order, stopping at the first failure.
const SLOT = "dist/shared/render-slot.js";
const GIT = ["-c", "user.name=Gate Test", "-c", "user.email=gate@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), `sws-gate-${process.pid}-`));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

const git = (root, ...args) => execFileSync("git", [...GIT, ...args], {cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();

async function put(root, files) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), {recursive: true});
    await writeFile(join(root, path), text);
  }
}

const plan = test => JSON.stringify({mutations: [{file: "x.mjs", from: "a", to: "b", test}]});

/** A checkout on wip/x whose branch adds a unit plan (a) and a plan with a Chrome test (b), and ignores .cache/. */
async function checkout(t) {
  const root = await folder(t);
  git(root, "init", "-q", "-b", "main");
  await put(root, {".gitignore": ".cache/\n", "x.mjs": "a\n"});
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "wip/x");
  await put(root, {"tests/unit/a.mutations.json": plan("tests/unit/a.test.mjs"), "tests/unit/b.mutations.json": plan("tests/integration/b.test.mjs")});
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "plans");
  return {root, commit: git(root, "rev-parse", "--short", "HEAD")};
}

/** A step runner that records each step, writes `outputs[name]` to its log, and exits with `codes[name]` (default 0). */
function fake({outputs = {}, codes = {}, during = {}} = {}) {
  const seen = [];
  const run = async (step, {logPath}) => {
    seen.push({name: step.name, command: step.command, args: step.args, logPath});
    await writeFile(logPath, outputs[step.name] ?? "");
    await during[step.name]?.();
    return {code: codes[step.name] ?? 0, output: outputs[step.name] ?? ""};
  };
  return {run, seen};
}

// A test that reaches the low-disk branch through this helper must not run the real machine check or write to the
// vault through the real fechar/linhas.py: it injects its own fakes (kids below).
const NO_CHILD = {
  machineCheck: () => assert.fail("this test reached the machine check; inject a fake"),
  fechar: {script: "/nonexistent/linhas.py", exec: () => assert.fail("this test reached fechar/linhas.py; inject a fake")}
};

async function gate(root, runner) {
  const lines = []; const errors = [];
  const code = await runGate({root, run: runner.run, log: line => lines.push(line), error: line => errors.push(line), stopped: () => undefined, ...NO_CHILD});
  return {code, lines, errors, last: lines.at(-1)};
}

const STEPS = ["typecheck", "npm test", "build", "verify:bundle", "mutate tests/unit/a.mutations.json", "mutate tests/unit/b.mutations.json"];

test("the gate runs typecheck, npm test, the build in the render-slot queue, verify:bundle, then each changed plan", async t => {
  const {root, commit} = await checkout(t);
  const runner = fake({outputs: {
    "npm test": "Test logs: .cache/test-logs/run-1/\nLogs: .cache/test-logs/run-1/\n",
    "mutate tests/unit/a.mutations.json": "KILLED x.mjs\n1 of 1 mutation(s) killed.\n"
  }});
  const {code, lines, last} = await gate(root, runner);
  assert.equal(code, EXIT.passed);
  assert.deepEqual(runner.seen.map(step => step.name), STEPS);
  const [typecheck, npmTest, build, verify, unitPlan, chromePlan] = runner.seen;
  assert.deepEqual([typecheck.command, ...typecheck.args], ["npm", "run", "typecheck"]);
  assert.deepEqual([npmTest.command, ...npmTest.args], ["npm", "test"]);
  assert.deepEqual([build.command, ...build.args], ["node", SLOT, "run", "--repo", root, "--", "npm", "run", "build"]);
  assert.deepEqual([verify.command, ...verify.args], ["npm", "run", "verify:bundle"]);
  assert.deepEqual([unitPlan.command, ...unitPlan.args], ["node", "scripts/mutate.mjs", "--plan", "tests/unit/a.mutations.json"], "a unit plan runs without the render slot");
  assert.deepEqual([chromePlan.command, ...chromePlan.args], ["node", SLOT, "run", "--", "node", "scripts/mutate.mjs", "--plan", "tests/unit/b.mutations.json"], "a plan whose test starts Chrome waits in the render-slot queue");
  const directory = join(root, ".cache", "gate", commit);
  for (const step of runner.seen) assert.equal(dirname(step.logPath), directory, `${step.name} logs outside .cache/gate/<commit>/`);
  assert.equal(last, `gate ${commit} passed: 6 step(s).`);
  assert.match(lines[0], new RegExp(`^\\d\\d:\\d\\d:\\d\\d gate ${commit} · typecheck …$`), "no progress line at the step's start");
  assert.match(lines.find(line => line.startsWith("npm test ")), /passed .* \.cache\/gate\/\w+\/npm-test\.log Logs: \.cache\/test-logs\/run-1\/$/);
  assert.match(lines.find(line => line.startsWith("mutate tests/unit/a.mutations.json ")), / 1 of 1 mutation\(s\) killed\.$/);
  const summary = await readFile(join(directory, "summary.txt"), "utf8");
  assert.ok(summary.endsWith(`${last}\n`), "summary.txt does not hold the summary");
});

test("the gate stops at the first failed step, names it with its log, and leaves the rest not run", async t => {
  const {root, commit} = await checkout(t);
  const runner = fake({codes: {build: 2}});
  const {code, lines, last} = await gate(root, runner);
  assert.equal(code, EXIT.failed);
  assert.deepEqual(runner.seen.map(step => step.name), ["typecheck", "npm test", "build"]);
  assert.equal(last, `gate ${commit} FAILED at build: .cache/gate/${commit}/build.log`);
  assert.match(lines.find(line => line.startsWith("verify:bundle ")), /^verify:bundle +not run$/);
});

test("a NOT COVERED left by npm test is copied under its line, the other steps still run, and the gate exits 3", async t => {
  const {root, commit} = await checkout(t);
  const notCovered = "NOT COVERED: integration, web:browser. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.";
  const runner = fake({outputs: {"npm test": `Skipped integration: busy\n${notCovered}\nLogs: .cache/test-logs/run-2/\n`}});
  const {code, lines, last} = await gate(root, runner);
  assert.equal(code, EXIT.notCovered);
  assert.deepEqual(runner.seen.map(step => step.name), STEPS);
  assert.equal(lines[lines.findIndex(line => line.startsWith("npm test ")) + 1], `  ${notCovered}`);
  assert.equal(last, `gate ${commit} passed, but npm test left NOT COVERED: integration, web:browser. Run npm run test:browser again, or name them in the question.`);
});

// 2026-11-21 (#48): a test skipped NOT COVERED reached neither the runner's summary nor the gate.
test("a test npm test skipped NOT COVERED is copied under npm test once, apart from the suites, and the gate exits 3 with a sentence of its own", async t => {
  const {root, commit} = await checkout(t);
  const suiteLine = "NOT COVERED: integration. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.";
  const testLine = "NOT COVERED in web:browser: the copy test # the source changed; run sync --write";
  // npm test echoes the reporter's stream, whose skip line also holds NOT COVERED, before its summary.
  const echoed = "  ﹣ the copy test (0.4ms) # NOT COVERED: the source changed; run sync --write";
  const both = await gate(root, fake({outputs: {"npm test": `${echoed}\nweb:browser  passed   1.0 s\n${suiteLine}\n${testLine}\nLogs: .cache/test-logs/run-3/\n`}}));
  assert.equal(both.code, EXIT.notCovered);
  const under = both.lines.findIndex(line => line.startsWith("npm test "));
  assert.deepEqual(both.lines.slice(under + 1, under + 3), [`  ${suiteLine}`, `  ${testLine}`]);
  assert.equal(both.lines.filter(line => line.includes("NOT COVERED")).length, 3, both.lines.join("\n"));
  assert.deepEqual(notCoveredSuites([suiteLine, testLine]), ["integration"]);
  assert.equal(both.last, `gate ${commit} passed, but npm test left NOT COVERED: integration. Run npm run test:browser again, or name them in the question. npm test also skipped 1 test(s) NOT COVERED, listed under it with what to run: do what each says, or name it in the question.`);

  const {root: other, commit: otherCommit} = await checkout(t);
  const tests = await gate(other, fake({outputs: {"npm test": `${echoed}\n${testLine}\nNOT COVERED in unit: another # run x\nLogs: .cache/test-logs/run-4/\n`}}));
  assert.equal(tests.code, EXIT.notCovered);
  assert.equal(tests.last, `gate ${otherCommit} passed, but npm test skipped 2 test(s) NOT COVERED, listed under it with what to run: do what each says, or name it in the question.`);
  assert.doesNotMatch(tests.last, /test:browser/, "npm run test:browser runs suites, not a skipped test's step");
});

test("without origin/main, the plans against main are the tests/ plans the branch adds or changes since the merge base, without deleted ones", async t => {
  const root = await folder(t);
  git(root, "init", "-q", "-b", "main");
  // Each plan has text of its own: git would read a deleted plan and an added one with the same text as a rename.
  await put(root, {"tests/unit/b.mutations.json": "[\"b\"]", "tests/unit/c.mutations.json": "[\"c\"]", "tests/unit/m.mutations.json": "[\"m\"]"});
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "wip/x");
  await put(root, {"tests/unit/a.mutations.json": "[\"a, new on the branch\"]", "tests/unit/b.mutations.json": "[\"b, changed on the branch\"]", "scripts/y.mutations.json": "[\"y\"]", "tests/unit/x.test.mjs": "// x\n"});
  await rm(join(root, "tests/unit/c.mutations.json"));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "branch");
  git(root, "checkout", "-q", "main");
  // main moves ahead: a plan it changes, and one it adds, are not the branch's.
  await put(root, {"tests/unit/m.mutations.json": "[\"m, changed on main\"]", "tests/unit/n.mutations.json": "[\"n, new on main\"]"});
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "ahead");
  git(root, "checkout", "-q", "wip/x");
  assert.deepEqual(changedPlans({root}), ["tests/unit/a.mutations.json", "tests/unit/b.mutations.json"]);
});

// #49: the base was the short name main, the local main every worktree shares with the live checkout. With that main
// behind origin/main, the gate also ran the plans of commits already on origin (etsy-thumb-generator#18: two plans of
// 2 and 9 min for a one-line docs commit). The base is now origin/main by its whole ref name, else the local main.
const ORIGIN_MAIN = "refs/remotes/origin/main";
const LOCAL_MAIN = "refs/heads/main";
const commitAll = (root, message) => {git(root, "add", "-A"); git(root, "commit", "-q", "-m", message);};
const dry = root => {const lines = []; const code = dryRun({root, log: line => lines.push(line)}); return {code, text: lines.join("\n")};};
const BASE_STEPS = ["typecheck", "npm test", "build", "verify:bundle"];

/**
 * A checkout whose origin/main (a remote-tracking ref written by hand, with no remote) is one commit ahead of the local
 * main with a plan of its own (o), and whose branch wip/y, born from origin/main, adds one plan (y).
 */
async function behind(t) {
  const root = await folder(t);
  git(root, "init", "-q", "-b", "main");
  await put(root, {".gitignore": ".cache/\n", "x.mjs": "a\n"});
  commitAll(root, "base");
  git(root, "checkout", "-q", "-b", "wip/y");
  await put(root, {"tests/unit/o.mutations.json": plan("tests/unit/o.test.mjs")});
  commitAll(root, "on origin/main, not on the local main");
  git(root, "update-ref", ORIGIN_MAIN, "HEAD");
  await put(root, {"tests/unit/y.mutations.json": plan("tests/unit/y.test.mjs")});
  commitAll(root, "the branch's plan");
  return root;
}

test("with the local main behind origin/main, the gate runs only the plans the branch changes against origin/main", async t => {
  const root = await behind(t);
  const short = git(root, "rev-parse", "--short", ORIGIN_MAIN);
  assert.deepEqual(gateBase({root}), {name: "origin/main", sha: git(root, "rev-parse", ORIGIN_MAIN), short});
  assert.deepEqual(changedPlans({root}), ["tests/unit/y.mutations.json"]);
  const runner = fake();
  assert.equal((await gate(root, runner)).code, EXIT.passed);
  assert.deepEqual(runner.seen.map(step => step.name), [...BASE_STEPS, "mutate tests/unit/y.mutations.json"], "a plan already on origin/main ran");
  const {code, text} = dry(root);
  assert.equal(code, EXIT.passed);
  assert.ok(text.includes(`Base: origin/main (${short})`), text);
  assert.ok(text.includes("Mutation plans added or changed against origin/main: tests/unit/y.mutations.json"), text);
  // On origin/main itself the branch changes no plan, and the summary names the base it compared with.
  git(root, "checkout", "-q", "--detach", ORIGIN_MAIN);
  const none = await gate(root, fake());
  assert.equal(none.code, EXIT.passed);
  assert.ok(none.lines.some(line => /^mutation plans +none +no tests\/\*\*\/\*\.mutations\.json added or changed against origin\/main \(\w+\)$/.test(line) && line.endsWith(`(${short})`)), none.lines.join("\n"));
});

test("a local branch called origin/main and a tag called main are not taken as the base", async t => {
  // Beside the remote ref, a local branch origin/main (at the local main, behind): `git rev-parse origin/main` takes the branch.
  const both = await behind(t);
  git(both, "branch", "origin/main", LOCAL_MAIN);
  assert.notEqual(git(both, "rev-parse", "refs/heads/origin/main"), git(both, "rev-parse", ORIGIN_MAIN));
  assert.equal(gateBase({root: both}).sha, git(both, "rev-parse", ORIGIN_MAIN));
  assert.deepEqual(changedPlans({root: both}), ["tests/unit/y.mutations.json"]);
  assert.ok(dry(both).text.includes(`Base: origin/main (${git(both, "rev-parse", "--short", ORIGIN_MAIN)})`));
  // Without the remote ref, a local branch called origin/main (at the branch's tip) does not pass for it.
  const {root: alone} = await checkout(t);
  git(alone, "branch", "origin/main", "HEAD");
  assert.deepEqual(gateBase({root: alone}), {name: "main", sha: git(alone, "rev-parse", LOCAL_MAIN), short: git(alone, "rev-parse", "--short", LOCAL_MAIN)});
  assert.deepEqual(changedPlans({root: alone}), ["tests/unit/a.mutations.json", "tests/unit/b.mutations.json"]);
  // A tag called main (at the branch's tip): `git rev-parse main` takes the tag before the branch.
  const {root: tagged} = await checkout(t);
  git(tagged, "tag", "main", "HEAD");
  assert.deepEqual(gateBase({root: tagged}), {name: "main", sha: git(tagged, "rev-parse", LOCAL_MAIN), short: git(tagged, "rev-parse", "--short", LOCAL_MAIN)});
  const runner = fake();
  assert.equal((await gate(tagged, runner)).code, EXIT.passed);
  assert.deepEqual(runner.seen.map(step => step.name), STEPS);
});

test("an origin/main with no merge base with HEAD is refused with exit 2, runs nothing, and never falls back to main", async t => {
  const {root, commit} = await checkout(t);
  git(root, "update-ref", ORIGIN_MAIN, git(root, "commit-tree", "-m", "an unrelated history", "HEAD^{tree}"));
  const runner = fake();
  const {code, errors} = await gate(root, runner);
  assert.equal(code, EXIT.usage);
  assert.deepEqual(runner.seen, []);
  assert.match(errors.join("\n"), new RegExp(`^gate ${commit} refused: Cannot diff against origin/main \\(\\w+\\): .*no merge base.*git fetch`));
  assert.throws(() => changedPlans({root}), UsageError);
  assert.throws(() => dryRun({root, log: () => {}}), UsageError);
  assert.equal(existsSync(join(root, ".cache")), false, "a refused run wrote its log folder");
});

test("with neither origin/main nor main the gate is refused with exit 2 and runs nothing", async t => {
  const {root, commit} = await checkout(t);
  git(root, "branch", "-m", "main", "trunk");
  const runner = fake();
  const {code, errors} = await gate(root, runner);
  assert.equal(code, EXIT.usage);
  assert.deepEqual(runner.seen, []);
  assert.match(errors.join("\n"), new RegExp(`^gate ${commit} refused: There is no main .*neither refs/remotes/origin/main nor refs/heads/main.*git fetch first\\.$`));
  assert.throws(() => gateBase({root}), UsageError);
});

test("a dirty tree is refused before any step, with its entries", async t => {
  const {root, commit} = await checkout(t);
  await writeFile(join(root, "notes.txt"), "draft\n");
  const runner = fake();
  const {code, errors} = await gate(root, runner);
  assert.equal(code, EXIT.usage);
  assert.deepEqual(runner.seen, []);
  assert.match(errors.join("\n"), new RegExp(`gate ${commit} refused: .*commit first\\.\\n  \\?\\? notes\\.txt`));
  assert.equal(existsSync(join(root, ".cache")), false, "a refused run wrote its log folder");
});

test("a step after which the tree changed fails the gate there", async t => {
  const {root, commit} = await checkout(t);
  const runner = fake({during: {typecheck: () => writeFile(join(root, "x.mjs"), "changed\n")}});
  const {code, lines, last} = await gate(root, runner);
  assert.equal(code, EXIT.failed);
  assert.deepEqual(runner.seen.map(step => step.name), ["typecheck"]);
  assert.match(lines.find(line => line.startsWith("typecheck ")), /the tree changed during the gate$/);
  assert.equal(last, `gate ${commit} FAILED at typecheck: .cache/gate/${commit}/typecheck.log`);
});

test("a run removes only the *.log files and summary.txt an earlier run of the commit left, never recursively", async t => {
  const {root, commit} = await checkout(t);
  const directory = join(root, ".cache", "gate", commit);
  await put(root, {[`.cache/gate/${commit}/old.log`]: "old", [`.cache/gate/${commit}/keep.txt`]: "keep", [`.cache/gate/${commit}/nested.log/inner.log`]: "inner"});
  assert.equal((await gate(root, fake())).code, EXIT.passed);
  assert.equal(existsSync(join(directory, "old.log")), false);
  assert.equal(await readFile(join(directory, "keep.txt"), "utf8"), "keep");
  assert.equal(await readFile(join(directory, "nested.log", "inner.log"), "utf8"), "inner");
});

test("--dry-run prints the steps and plans, says a dirty tree would be refused, and writes nothing", async t => {
  const {root, commit} = await checkout(t);
  await writeFile(join(root, "notes.txt"), "draft\n");
  const lines = [];
  assert.equal(dryRun({root, log: line => lines.push(line)}), EXIT.passed);
  const text = lines.join("\n");
  assert.match(text, new RegExp(`^gate ${commit} \\(dry run`));
  assert.ok(text.includes(`node ${SLOT} run --repo ${root} -- npm run build`), "the build's command is missing");
  assert.ok(text.includes("tests/unit/a.mutations.json, tests/unit/b.mutations.json"), "the plans are missing");
  assert.match(text, /the real run would refuse \(exit 2\).*\n  \?\? notes\.txt/);
  assert.equal(existsSync(join(root, ".cache")), false);
  assert.throws(() => parseArgs(["--force"]), UsageError);
  assert.deepEqual(parseArgs(["--dry-run"]), {dryRun: true, help: false, resume: false});
  assert.deepEqual(parseArgs(["--resume", "--dry-run"]), {dryRun: true, help: false, resume: true});
});

test("outside a git checkout the gate refuses", async t => {
  const root = await folder(t);
  assert.throws(() => gitState(root), UsageError);
});

test("AGENTS.md step 2 of a session on one issue names npm run gate, and package.json has the gate script", () => {
  const repo = resolve(import.meta.dirname, "../..");
  const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
  const section = agents.split(/^## A session on one issue$/m)[1].split(/^## |^<!--/m)[0];
  const step = section.split("\n").find(line => line.startsWith("2. "));
  // The gate is the step itself, not one of its later mentions ("Nothing goes in front of `npm run gate`", f8a0aeb).
  assert.ok(step?.startsWith("2. The whole gate on the branch's last commit: `npm run gate` ("), "step 2 does not name npm run gate as the gate");
  assert.ok(step.includes("each step's log in `.cache/gate/<commit>/`"), "step 2 does not say where the logs go");
  assert.ok(step.includes("against `origin/main` as of the last fetch, or the local `main` without that ref"), "step 2 does not say the plans' base");
  assert.ok(step.includes("The gate does not fetch: `git fetch` first."), "step 2 does not say to fetch first");
  const {scripts} = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.equal(scripts.gate, "node scripts/gate.mjs");
});

// 2026-12-01 (#66): with the disk low, the gate's last line said only "run npm run test:browser again", which waits for
// nothing the disk needs; it now names the low disk, npm test's free space and floor, the machine check's disk-sweep
// dry run, and records the follow-up for the vault's /fechar (or prints its command).
const DISK_RUN = [
  "Skipped integration: only 2.9 GiB free on the volume of /work; browser suites need 3.0 GiB",
  "Skipped web:browser: only 2.9 GiB free on the volume of /work; browser suites need 3.0 GiB",
  "NOT COVERED: integration, web:browser. This run did not test them: the disk is low; free some space, then run npm run test:browser.",
  "Logs: .cache/test-logs/run-5/"
].join("\n");
const WAIT_LINE = "NOT COVERED: integration, web:browser. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.";
const ENSAIO = "ensaio da varredura desta queda (feito às 10:42, só leitura): 1.2 GiB liberáveis (3 pastas), em /x/ensaio.json; para mover, com o sim: `python3 ~/obsidian/AI/scripts/varredura_disco.py --valer /x/ensaio.json`";
const MACHINE_TEXT = `a máquina está ocupada: disco baixo\n  ${ENSAIO}\n  outra linha\n`;
const RECORDED = "nova Diario/2026-12-01.md: - para o /fechar: x (sessão abc, 10:43).";

/** Fakes of the machine check and of fechar/linhas.py, counting their calls; `present` writes the script into `dir`. */
async function children(dir, {machine = MACHINE_TEXT, answer = {code: 0, stdout: `${RECORDED}\n`, stderr: ""}, present = true} = {}) {
  const script = join(dir, present ? "linhas.py" : join("none", "linhas.py"));
  if (present) await writeFile(script, "# fake\n");
  const calls = {machine: 0, exec: []};
  return {
    calls, script,
    machineCheck: () => {calls.machine += 1; return machine;},
    fechar: {script, exec: (file, args) => {calls.exec.push([file, ...args]); return answer;}}
  };
}

async function gateWith(root, runner, kids) {
  const lines = [];
  const code = await runGate({root, run: runner.run, log: line => lines.push(line), error: () => {}, stopped: () => undefined, machineCheck: kids.machineCheck, fechar: kids.fechar});
  return {code, lines, last: lines.at(-1)};
}

const followText = (commit, root, suites = "integration, web:browser") => `se-dev-kit gate ${commit}: npm test left ${suites} NOT COVERED for low disk (2.9 GiB free, floor 3.0 GiB); free some space, then run npm run test:browser in ${root} (commit ${commit}).`;
const diskHead = commit => `gate ${commit} passed, but npm test left NOT COVERED for low disk: integration, web:browser (2.9 GiB free on the volume of /work; browser suites need 3.0 GiB). Free some space, then run npm run test:browser.`;

test("a NOT COVERED for low disk names the disk, the free space and floor, the dry run, and records the follow-up for /fechar once", async t => {
  const {root, commit} = await checkout(t);
  const kids = await children(await folder(t));
  // The machine check is asked at the drop, right after npm test, not after the build (when the drop may be gone).
  const during = {build: () => assert.equal(kids.calls.machine, 1, "the machine check is asked before the build")};
  const {code, lines, last} = await gateWith(root, fake({outputs: {"npm test": DISK_RUN}, during}), kids);
  assert.equal(code, EXIT.notCovered);
  assert.equal(last, `${diskHead(commit)} Disk sweep dry run: ${ENSAIO}. Recorded for /fechar: nova Diario/2026-12-01.md: - para o /fechar: x (sessão abc, 10:43).`);
  assert.equal(kids.calls.machine, 1);
  assert.deepEqual(kids.calls.exec, [["python3", kids.script, "--nova", followText(commit, root)]]);
  assert.equal(lines.filter(line => line.startsWith("Skipped ")).length, 0, "the Skipped lines stay on the npm test result, out of the summary");
});

test("with the /fechar script missing, the gate runs nothing and prints the command, quoted for the shell", async t => {
  const {root, commit} = await checkout(t);
  const kids = await children(await folder(t), {present: false});
  const {code, last} = await gateWith(root, fake({outputs: {"npm test": DISK_RUN}}), kids);
  assert.equal(code, EXIT.notCovered);
  assert.deepEqual(kids.calls.exec, []);
  assert.equal(last, `${diskHead(commit)} Disk sweep dry run: ${ENSAIO}. For /fechar, run: python3 ${kids.script} --nova '${followText(commit, root)}'`);
});

test("no dry run line leaves the dry run out, and a /fechar that refuses or times out gives the command to run", async t => {
  const {root, commit} = await checkout(t);
  const refused = await children(await folder(t), {machine: "livre\n  ensaio de outra coisa\n", answer: {code: 2, stdout: "", stderr: "\nnão sei o id desta sessão\nmais\n"}});
  const one = await gateWith(root, fake({outputs: {"npm test": DISK_RUN}}), refused);
  assert.equal(one.last, `${diskHead(commit)} Could not record it for /fechar (exit 2: não sei o id desta sessão); run: python3 ${refused.script} --nova '${followText(commit, root)}'`);
  const timedOut = await children(await folder(t), {machine: null, answer: {code: "timeout", stdout: "", stderr: ""}});
  const two = await gateWith(root, fake({outputs: {"npm test": DISK_RUN}}), timedOut);
  assert.equal(two.last, `${diskHead(commit)} Could not record it for /fechar (timeout); run: python3 ${timedOut.script} --nova '${followText(commit, root)}'`);
});

test("a NOT COVERED for another cause keeps today's last line and asks neither the machine check nor /fechar", async t => {
  const {root, commit} = await checkout(t);
  const orphan = "NOT COVERED: web:browser. This run did not test them: this checkout left an orphan; run npm run kill-stale, then npm run test:browser.";
  const unrun = "NOT COVERED: web, web:browser. This run did not test them: unit failed and the run stopped there; run them with node scripts/run-tests.mjs web web:browser.";
  const cases = [
    [WAIT_LINE, `gate ${commit} passed, but npm test left NOT COVERED: integration, web:browser. Run npm run test:browser again, or name them in the question.`],
    [orphan, `gate ${commit} passed, but npm test left NOT COVERED: web:browser. Run npm run test:browser again, or name them in the question.`],
    [unrun, `gate ${commit} passed, but npm test left NOT COVERED: web, web:browser. Run npm run test:browser again, or name them in the question.`],
    // A disk text that is not the runner's cover (the reason echoed elsewhere) is not a disk line.
    ["NOT COVERED: integration. This run did not test them; the disk is low; whatever.", `gate ${commit} passed, but npm test left NOT COVERED: integration. Run npm run test:browser again, or name them in the question.`]
  ];
  for (const [line, expected] of cases) {
    const kids = await children(await folder(t));
    const {code, last} = await gateWith(root, fake({outputs: {"npm test": `${line}\n`}}), kids);
    assert.equal(code, EXIT.notCovered);
    assert.equal(last, expected);
    assert.deepEqual([kids.calls.machine, kids.calls.exec.length], [0, 0], line);
  }
});

test("disk and another cause in one run: the disk part, then today's sentence for the others and the skipped tests, then /fechar", async t => {
  const {root, commit} = await checkout(t);
  const output = [
    "Skipped integration: only 2.9 GiB free on the volume of /work; browser suites need 3.0 GiB",
    "NOT COVERED: integration. This run did not test them: the disk is low; free some space, then run npm run test:browser.",
    "NOT COVERED: web:browser. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.",
    "NOT COVERED in unit: a test # run x"
  ].join("\n");
  const kids = await children(await folder(t), {present: false, machine: ""});
  const {code, last} = await gateWith(root, fake({outputs: {"npm test": output}}), kids);
  assert.equal(code, EXIT.notCovered);
  assert.equal(last, `gate ${commit} passed, but npm test left NOT COVERED for low disk: integration (2.9 GiB free on the volume of /work; browser suites need 3.0 GiB). Free some space, then run npm run test:browser. npm test also left NOT COVERED: web:browser. Run npm run test:browser again, or name them in the question. npm test also skipped 1 test(s) NOT COVERED, listed under it with what to run: do what each says, or name it in the question. For /fechar, run: python3 ${kids.script} --nova '${followText(commit, root, "integration")}'`);
});

test("a failed step keeps the FAILED line and records nothing for /fechar, even after a NOT COVERED for low disk", async t => {
  const {root, commit} = await checkout(t);
  const kids = await children(await folder(t));
  const {code, last} = await gateWith(root, fake({outputs: {"npm test": DISK_RUN}, codes: {build: 1}}), kids);
  assert.equal(code, EXIT.failed);
  assert.equal(last, `gate ${commit} FAILED at build: .cache/gate/${commit}/build.log`);
  assert.deepEqual([kids.calls.machine, kids.calls.exec.length], [1, 0], "asked at the drop, nothing recorded");
  const failing = await children(await folder(t));
  const npmFailed = await gateWith(root, fake({outputs: {"npm test": DISK_RUN}, codes: {"npm test": 1}}), failing);
  assert.equal(npmFailed.code, EXIT.failed);
  assert.deepEqual([failing.calls.machine, failing.calls.exec.length], [0, 0], "a failed npm test asks neither child");
});

// The runner's own disk text, from the code that prints it: rewording it there breaks this test, not the gate silently.
test("contract: the gate reads the low-disk text npm test's runner prints", async t => {
  const {cover} = await import("../../scripts/run-tests.mjs");
  const {browserGate} = await import("../../scripts/lib/machine.mjs");
  const refusal = await browserGate({root: "/nowhere", paths: ["/work"], minFreeBytes: 3 * 1024 ** 3, free: async () => 2.95 * 1024 ** 3});
  assert.equal(refusal.cause, "disk");
  const output = `Skipped integration: ${refusal.reason}\nNOT COVERED: integration. This run did not test them${cover(refusal.cause)}.\n`;
  const {root, commit} = await checkout(t);
  const kids = await children(await folder(t), {machine: ""});
  const {last} = await gateWith(root, fake({outputs: {"npm test": output}}), kids);
  assert.ok(last.startsWith(`gate ${commit} passed, but npm test left NOT COVERED for low disk: integration (2.9 GiB free on the volume of /work; browser suites need 3.0 GiB). `), last);
  assert.equal(kids.calls.exec.length, 1);
});

test("the /fechar command's quoting gives the text back through the shell as is", () => {
  const text = "it's 'quoted' $HOME `x` \\ end";
  const quoted = shellQuote(text);
  assert.equal(quoted, "'it'\\''s '\\''quoted'\\'' $HOME `x` \\ end'");
  assert.equal(execFileSync("/bin/sh", ["-c", `printf %s ${quoted}`], {encoding: "utf8"}), text);
  assert.equal(shellQuote("/plain/path.py"), "/plain/path.py");
  assert.equal(dryRunLine(`x\n   ${ENSAIO}.  \n`), `${ENSAIO}.`);
});

// 2026-12-13 (#77): a gate that failed on a cause outside the change (a Chrome timeout under load) ran again every step
// and suite that had passed on the same commit, 20-30 min per browser suite. --resume reuses them.
const T1 = new Date("2026-12-08T14:02:11.250Z");
const T2 = new Date("2026-12-08T15:10:00.000Z");
const T3 = new Date("2026-12-08T16:20:30.000Z");

/** npm test's summary table, as scripts/run-tests.mjs prints it, then its Logs line. */
const table = (rows, logs = "run-1") => `${rows.map(([name, status]) => `${name.padEnd(12)} ${status.padEnd(8)} 1.0 s`).join("\n")}\nLogs: .cache/test-logs/${logs}/\n`;
const BROWSER_FAILED = table([["unit", "passed"], ["integration", "passed"], ["web", "passed"], ["web:browser", "failed"]]);
const failsAtBrowser = (during = {}) => fake({outputs: {"npm test": BROWSER_FAILED}, codes: {"npm test": 1}, during});
const ALL = ["npm test", "build", "verify:bundle", "mutate tests/unit/a.mutations.json", "mutate tests/unit/b.mutations.json"];

/** The steps a runner saw, npm test with its command (npm test, or npm run test:suites -- <suites>). */
const ran = runner => runner.seen.map(step => (step.name === "npm test" ? ["npm", ...step.args].join(" ") : step.name));

async function gateRun(root, runner, {resume = false, date = T1} = {}) {
  const lines = [];
  const code = await runGate({root, run: runner.run, log: line => lines.push(line), error: line => lines.push(line), stopped: () => undefined, ...NO_CHILD, resume, date: () => date});
  return {code, lines, last: lines.at(-1), resumed: lines.find(line => line.startsWith("Resume "))};
}

const stateOf = async (root, commit) => JSON.parse(await readFile(join(root, ".cache", "gate", commit, "state.json"), "utf8"));

test("--resume on the same commit reuses the steps and suites that passed, keeps their logs, and runs only the rest", async t => {
  const {root, commit} = await checkout(t);
  const first = await gateRun(root, failsAtBrowser());
  assert.equal(first.code, EXIT.failed);
  assert.equal(first.resumed, undefined, "a run without --resume prints a Resume line");
  const runner = fake({outputs: {"npm test": table([["web:browser", "passed"]], "run-2")}});
  const second = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(second.code, EXIT.passed);
  assert.deepEqual(ran(runner), ["npm run test:suites -- web:browser", ...ALL.slice(1)]);
  assert.match(second.lines.find(line => line.startsWith("typecheck ")), new RegExp(`^typecheck +reused +\\S+ s +\\.cache/gate/${commit}/typecheck\\.log from run 1$`));
  assert.match(second.lines.find(line => line.startsWith("npm test ")), /npm-test\.log reused unit \(run 1\), integration \(run 1\), web \(run 1\) Logs: \.cache\/test-logs\/run-2\/$/);
  assert.equal(second.resumed, "Resume (run 2): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test [unit, integration, web]; ran now: npm test [web:browser], build, verify:bundle, mutate tests/unit/a.mutations.json, mutate tests/unit/b.mutations.json.");
  assert.equal(second.last, `gate ${commit} passed: 6 step(s).`);
  assert.equal(second.lines.at(-2), second.resumed, "the Resume line is not right before the last line");
  const directory = join(root, ".cache", "gate", commit);
  assert.ok((await readFile(join(directory, "summary.txt"), "utf8")).endsWith(`${second.resumed}\n${second.last}\n`));
  assert.equal(existsSync(join(directory, "typecheck.log")), true, "the log of a reused step was removed");
  const state = await stateOf(root, commit);
  assert.equal(state.commit, git(root, "rev-parse", "HEAD"));
  assert.deepEqual(state.runs, [{run: 1, started: "2026-12-08T14:02:11Z"}, {run: 2, started: "2026-12-08T15:10:00Z"}]);
  assert.deepEqual(state.steps["npm test"].suites.unit, {status: "passed", run: 1, logs: ".cache/test-logs/run-1/"});
  assert.deepEqual(state.steps["npm test"].suites["web:browser"], {status: "passed", run: 2, logs: ".cache/test-logs/run-2/"});
});

test("--resume after a run of another commit runs every step and says whose run it was", async t => {
  const {root, commit} = await checkout(t);
  await gateRun(root, failsAtBrowser());
  const recorded = await readFile(join(root, ".cache", "gate", commit, "state.json"), "utf8");
  await put(root, {"y.mjs": "y\n"});
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "next");
  const next = git(root, "rev-parse", "--short", "HEAD");
  await put(root, {[`.cache/gate/${next}/state.json`]: recorded});
  const runner = fake();
  const {code, resumed} = await gateRun(root, runner, {resume: true});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ["typecheck", ...ALL]);
  assert.equal(resumed, `Resume (run 1): nothing reused (the recorded run is for commit ${commit}); ran every step.`);
});

test("--resume after the mutation plans changed runs every step and names both lists", async t => {
  const {root} = await checkout(t);
  await gateRun(root, failsAtBrowser());
  git(root, "update-ref", "refs/heads/main", "HEAD");
  const runner = fake();
  const {code, resumed} = await gateRun(root, runner, {resume: true});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ["typecheck", "npm test", "build", "verify:bundle"]);
  assert.equal(resumed, "Resume (run 1): nothing reused (the mutation plans changed: tests/unit/a.mutations.json, tests/unit/b.mutations.json → none); ran every step.");
});

test("--resume with a state.json of another version runs every step as unreadable", async t => {
  const {root, commit} = await checkout(t);
  await gateRun(root, failsAtBrowser());
  const file = join(root, ".cache", "gate", commit, "state.json");
  await writeFile(file, JSON.stringify({...(await stateOf(root, commit)), version: 2}));
  const runner = fake();
  const {code, resumed} = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ["typecheck", ...ALL]);
  assert.equal(resumed, "Resume (run 1): nothing reused (state.json could not be read); ran every step.");
});

// The review of #77: "ran every step" was printed also when nothing was reused and the run stopped at a failure.
test("--resume that reuses nothing and stops at a failure says what it ran, not every step", async t => {
  const {root, commit} = await checkout(t);
  const {code, resumed} = await gateRun(root, fake({codes: {typecheck: 2}}), {resume: true});
  assert.equal(code, EXIT.failed);
  assert.equal(resumed, `Resume (run 1): nothing reused (no earlier run recorded for ${commit}); ran now: typecheck.`);
});

test("steps reused after the npm test of a resume fails stay reused in the table and the Resume line", async t => {
  const {root, commit} = await checkout(t);
  const skipped = `${table([["unit", "passed"], ["integration", "passed"], ["web", "passed"], ["web:browser", "skipped"]])}NOT COVERED: web:browser. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.\n`;
  assert.equal((await gateRun(root, fake({outputs: {"npm test": skipped}}))).code, EXIT.notCovered);
  const runner = fake({outputs: {"npm test": table([["web:browser", "failed"]], "run-2")}, codes: {"npm test": 1}});
  const {code, lines, resumed, last} = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(code, EXIT.failed);
  assert.deepEqual(ran(runner), ["npm run test:suites -- web:browser"]);
  for (const name of ALL.slice(1)) assert.match(lines.find(line => line.startsWith(`${name} `)), / reused .* from run 1$/, `${name} is not reused after the failed npm test`);
  assert.equal(resumed, "Resume (run 2): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test [unit, integration, web], build, verify:bundle, mutate tests/unit/a.mutations.json, mutate tests/unit/b.mutations.json; ran now: npm test [web:browser].");
  assert.match(last, new RegExp(`^gate ${commit} FAILED at npm test: `));
});

test("without --resume every step runs again and the record starts over at run 1", async t => {
  const {root, commit} = await checkout(t);
  await gateRun(root, failsAtBrowser());
  const runner = fake();
  const {code, resumed} = await gateRun(root, runner, {date: T2});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ["typecheck", ...ALL]);
  assert.equal(resumed, undefined);
  const state = await stateOf(root, commit);
  assert.deepEqual(state.runs, [{run: 1, started: "2026-12-08T15:10:00Z"}]);
  assert.equal(state.steps.typecheck.run, 1);
  assert.deepEqual(state.steps["npm test"].suites, {});
});

test("a third run reuses each item from the run it passed in and runs what failed since", async t => {
  const {root, commit} = await checkout(t);
  await gateRun(root, failsAtBrowser());
  const second = await gateRun(root, fake({outputs: {"npm test": table([["web:browser", "passed"]], "run-2")}, codes: {build: 2}}), {resume: true, date: T2});
  assert.equal(second.code, EXIT.failed);
  assert.equal(second.resumed, "Resume (run 2): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test [unit, integration, web]; ran now: npm test [web:browser], build.");
  const runner = fake();
  const third = await gateRun(root, runner, {resume: true, date: T3});
  assert.equal(third.code, EXIT.passed);
  assert.deepEqual(ran(runner), ALL.slice(1));
  assert.match(third.lines.find(line => line.startsWith("npm test ")), / reused +\S+ s +\S+npm-test\.log from run 2 reused unit \(run 1\), integration \(run 1\), web \(run 1\) Logs: \.cache\/test-logs\/run-2\/$/);
  assert.equal(third.resumed, "Resume (run 3): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test [unit, integration, web]; from run 2 (2026-12-08T15:10:00Z): npm test [web:browser]; ran now: build, verify:bundle, mutate tests/unit/a.mutations.json, mutate tests/unit/b.mutations.json.");
  assert.equal(third.last, `gate ${commit} passed: 6 step(s).`);
});

test("after npm test left a suite NOT COVERED, --resume runs only that suite and reuses the steps after it", async t => {
  const {root, commit} = await checkout(t);
  const skipped = `${table([["unit", "passed"], ["integration", "passed"], ["web", "passed"], ["web:browser", "skipped"]])}NOT COVERED: web:browser. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.\n`;
  assert.equal((await gateRun(root, fake({outputs: {"npm test": skipped}}))).code, EXIT.notCovered);
  const runner = fake({outputs: {"npm test": table([["web:browser", "passed"]], "run-2")}});
  const {code, resumed, last} = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ["npm run test:suites -- web:browser"]);
  assert.equal(resumed, "Resume (run 2): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test [unit, integration, web], build, verify:bundle, mutate tests/unit/a.mutations.json, mutate tests/unit/b.mutations.json; ran now: npm test [web:browser].");
  assert.equal(last, `gate ${commit} passed: 6 step(s).`);
});

test("an npm test that passed with a NOT COVERED line but no summary table runs whole again on --resume", async t => {
  const {root} = await checkout(t);
  const output = "NOT COVERED: web:browser. This run did not test them; run npm run test:browser, which waits its turn in the render slot queue.\n";
  assert.equal((await gateRun(root, fake({outputs: {"npm test": output}}))).code, EXIT.notCovered);
  const runner = fake();
  assert.equal((await gateRun(root, runner, {resume: true, date: T2})).code, EXIT.passed);
  assert.deepEqual(ran(runner), ["npm test"]);
});

test("a suite that passed with a test skipped NOT COVERED runs again on --resume", async t => {
  const {root} = await checkout(t);
  const output = `${table([["unit", "passed"], ["integration", "passed"], ["web", "passed"], ["web:browser", "passed"]])}NOT COVERED in web: tests/web/x.test.ts > draws # needs a font\n`;
  assert.equal((await gateRun(root, fake({outputs: {"npm test": output}}))).code, EXIT.notCovered);
  const runner = fake({outputs: {"npm test": table([["web", "passed"]], "run-2")}});
  const {code, resumed} = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ["npm run test:suites -- web"]);
  assert.match(resumed, /; ran now: npm test \[web\]\.$/);
});

test("a gate killed during the build keeps what passed, and --resume starts at the build", async t => {
  const {root} = await checkout(t);
  const killed = fake({during: {build: () => {throw new Error("killed");}}});
  await assert.rejects(gateRun(root, killed), /killed/);
  const runner = fake();
  const {code, resumed} = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ALL.slice(1));
  assert.equal(resumed, "Resume (run 2): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test; ran now: build, verify:bundle, mutate tests/unit/a.mutations.json, mutate tests/unit/b.mutations.json.");
});

test("the suites of a failed npm test during which the tree changed are not reused", async t => {
  const {root} = await checkout(t);
  const first = await gateRun(root, failsAtBrowser({"npm test": () => writeFile(join(root, "x.mjs"), "changed\n")}));
  assert.match(first.lines.find(line => line.startsWith("npm test ")), /the tree changed during the gate$/);
  await writeFile(join(root, "x.mjs"), "a\n");
  const runner = fake();
  const {code, resumed} = await gateRun(root, runner, {resume: true, date: T2});
  assert.equal(code, EXIT.passed);
  assert.deepEqual(ran(runner), ALL);
  assert.match(resumed, /: typecheck; ran now: npm test, build, /);
});

test("--dry-run --resume prints the Resume line it would give and writes nothing", async t => {
  const {root, commit} = await checkout(t);
  let lines = [];
  dryRun({root, log: line => lines.push(line), resume: true});
  assert.ok(lines.includes(`Would print: Resume (run 1): nothing reused (no earlier run recorded for ${commit}); ran every step.`), lines.join("\n"));
  assert.equal(existsSync(join(root, ".cache")), false);
  await gateRun(root, failsAtBrowser());
  const directory = join(root, ".cache", "gate", commit);
  const before = await readFile(join(directory, "state.json"), "utf8");
  lines = [];
  assert.equal(dryRun({root, log: line => lines.push(line), resume: true}), EXIT.passed);
  assert.ok(lines.some(line => /^ {2}1\. typecheck +reused from run 1$/.test(line)), lines.join("\n"));
  assert.ok(lines.some(line => line.endsWith("npm run test:suites -- web:browser")), lines.join("\n"));
  assert.equal(lines.at(-1), "Would print: Resume (run 2): reused from run 1 (2026-12-08T14:02:11Z): typecheck, npm test [unit, integration, web]; ran now: npm test [web:browser], build, verify:bundle, mutate tests/unit/a.mutations.json, mutate tests/unit/b.mutations.json.");
  assert.equal(await readFile(join(directory, "state.json"), "utf8"), before);
  await writeFile(join(directory, "state.json"), "{");
  lines = [];
  dryRun({root, log: line => lines.push(line), resume: true});
  assert.equal(lines.at(-1), "Would print: Resume (run 1): nothing reused (state.json could not be read); ran every step.");
});

test("npm test runs the suites of SUITES in their order, so test:suites with the ones left cannot drift from it", () => {
  const {scripts} = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8"));
  assert.equal(scripts.test, `npm run build:engine && node scripts/run-tests.mjs ${Object.keys(SUITES).join(" ")}`);
  assert.equal(scripts["test:suites"], "npm run build:engine && node scripts/run-tests.mjs");
});
