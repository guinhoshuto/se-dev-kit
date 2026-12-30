// The turns of tests and mutations against a product render (HAR-817): scripts/lib/slot-turns.mjs and who uses it. Every
// slot here is a temporary folder. The names of the tools that make a test heavy are put together from parts, since this
// file is itself read by isLight: written whole, they would send its own plan to the render slot's queue.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {existsSync, readFileSync, readdirSync} from "node:fs";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import * as slotModule from "../../dist/shared/render-slot.js";
import {gateSteps, runStep} from "../../scripts/gate.mjs";
import {TurnError, cedeOptions, inLightTurn, lightSlotDir} from "../../scripts/lib/slot-turns.mjs";
import {isLight} from "../../scripts/mutate.mjs";
import {gate, takeBrowserSlot} from "../../scripts/run-tests.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const SLOT = "dist/shared/render-slot.js";
const ENCODER = ["ff", "mpeg"].join("");
for (const name of ["RENDER_SLOT_HELD", "RENDER_SLOT_CEDE", "LIGHT_MUTATIONS_HELD"]) delete process.env[name];

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), "sws-slot-turns-"));
  t.after(() => rm(path, {recursive: true, force: true}));
  return path;
}

async function put(root, files) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), {recursive: true});
    await writeFile(join(root, path), text);
  }
}

/** Holds `dir` as another live process would, until the test lets go. */
async function holdSlot(t, dir) {
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio: "ignore"});
  t.after(() => other.kill("SIGKILL"));
  await put(dir, {"owner.json": JSON.stringify({pid: other.pid, repo: "background-creator", command: "npm run stills", startedAt: new Date().toISOString()})});
  return () => rm(dir, {recursive: true, force: true});
}

const until = async (what, check) => {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(25)) if (check()) return;
  assert.fail(`not within 15 s: ${what}`);
};
const tickets = dir => (existsSync(`${dir}.queue`) ? readdirSync(`${dir}.queue`).filter(name => /^\d+-\d+/.test(name)).sort() : []);

test("a browser suite waiting for the render slot lets a product render that came later go first, and says until when it cedes", {timeout: 60_000}, async t => {
  const root = await folder(t);
  const dir = join(root, "render-slot");
  const release = await holdSlot(t, dir);
  const came = Date.now();
  const suite = takeBrowserSlot({dir, pollMs: 50, cedeGapMs: 200, log: () => {}});
  await until("the suite's ticket", () => tickets(dir).length === 1);
  const ticket = JSON.parse(readFileSync(join(`${dir}.queue`, tickets(dir)[0]), "utf8"));
  assert.equal(ticket.cede, true);
  assert.ok(Math.abs(ticket.cedeUntil - came - 120 * 60_000) < 10_000, `it cedes for 120 min from when it came, not until ${ticket.cedeUntil}`);
  const render = spawn(process.execPath, [join(REPO, SLOT), "run", "--", process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(join(root, "rendered"))}, '')`], {env: {...process.env, RENDER_SLOT_DIR: dir, RENDER_SLOT_CHECK: "off"}, stdio: "ignore"});
  t.after(() => render.kill("SIGKILL"));
  await until("the render's ticket", () => tickets(dir).length === 2);
  await release();
  const taken = await suite;
  assert.equal(taken.ok, true, taken.reason);
  assert.equal(existsSync(join(root, "rendered")), true, "the render ran before the suite took the slot");
  taken.release();
});

test("without waiting, a browser run takes the free slot that wait-free left for it, instead of ceding it", async t => {
  const dir = join(await folder(t), "render-slot");
  await put(`${dir}.queue`, {"baton.json": JSON.stringify({pid: 1, label: "wait-free", at: Date.now()})});
  const taken = await takeBrowserSlot({dir, wait: false, log: () => {}});
  assert.equal(taken.ok, true, taken.reason);
  taken.release();
});

test("a suite that gives the slot back to a busy machine says only once that it ceded until its limit", async t => {
  const dir = join(await folder(t), "render-slot");
  const said = [];
  let checks = 0;
  const allowed = await gate({
    take: options => takeBrowserSlot({...options, dir, cedeLimitMs: 0, pollMs: 50, log: message => said.push(message)}),
    check: async () => (++checks <= 6 ? {ok: false, wait: true, reason: "the game is open"} : {ok: true}), pauseMs: 0, backoffMs: 10, log: () => {}
  });
  assert.equal(allowed.ok, true, allowed.reason);
  allowed.release();
  assert.equal(said.filter(message => message.startsWith("Ceded its turn to product jobs")).length, 1, said.join("\n"));
});

test("a render-slot module from before the limit does not make a suite cede, which would have no end", () => {
  assert.deepEqual(cedeOptions({}), {});
  assert.deepEqual(cedeOptions(slotModule), {cede: true, cedeLimitMs: 120 * 60_000});
});

test("the gate's build and heavy plans run with the mark that cedes, a light plan without it, and none with a dist/ from before the limit", async t => {
  const root = await folder(t);
  const plan = (...tests) => JSON.stringify(tests.map(test => ({file: "x.mjs", from: "a", to: "b", test})));
  const print = "console.log(`mark=${process.env.RENDER_SLOT_CEDE}`);\n";
  await put(root, {
    "tests/unit/clean.test.mjs": "", "tests/unit/encodes.test.mjs": `spawn('${ENCODER}')`,
    "tests/unit/light.mutations.json": plan("tests/unit/clean.test.mjs"),
    "tests/unit/encodes.mutations.json": plan("tests/unit/clean.test.mjs", "tests/unit/encodes.test.mjs"),
    "tests/unit/browser.mutations.json": plan("tests/integration/any.test.mjs"),
    "scripts/mutate.mjs": print, [SLOT]: `const CEDE_LIMIT_MS = 1;\n${print}`, "package.json": "{\"type\": \"module\"}"
  });
  const plans = ["light", "encodes", "browser"].map(name => `tests/unit/${name}.mutations.json`);
  const steps = gateSteps({root, plans}).filter(step => step.name === "build" || step.plan);
  const marks = async () => {
    const seen = [];
    for (const step of steps) seen.push((await runStep(step, {root, logPath: join(root, "step.log")})).output.trim());
    return seen;
  };
  assert.deepEqual(steps.map(step => step.args[0]), [SLOT, "scripts/mutate.mjs", SLOT, SLOT], "only the light plan stays out of the render slot's queue");
  assert.deepEqual(await marks(), ["mark=1", "mark=undefined", "mark=1", "mark=1"]);
  await writeFile(join(root, SLOT), print);
  assert.deepEqual(await marks(), Array(4).fill("mark=undefined"));
});

test("a test that may start Chrome or call the encoder is heavy, and one such test makes the whole run heavy", () => {
  const light = "tests/unit/placeholders.test.mjs";
  assert.equal(isLight([light], REPO), true);
  for (const heavy of ["tests/integration/capture.test.mjs", "tests/unit/browser-lifecycle.test.mjs", "tests/unit/cut-loop.test.mjs"]) {
    assert.equal(isLight([heavy], REPO), false, heavy);
    assert.equal(isLight([light, heavy], REPO), false, `${light} with ${heavy}`);
  }
  assert.equal(isLight([], REPO), false);
});

const FREE = "import sys\nsys.exit(0)\n";
/**
 * A process that takes a light turn, notes when its task starts and ends and the render slot it would hand a child, and
 * starts a process that asks for a turn of its own, as a test that runs mutate does.
 */
function lightRun(t, {root, name, env}) {
  const head = `
    import {execFileSync} from 'node:child_process';
    import {appendFileSync} from 'node:fs';
    import {inLightTurn} from ${JSON.stringify(new URL("../../scripts/lib/slot-turns.mjs", import.meta.url).href)};
    const note = text => appendFileSync(${JSON.stringify(join(root, "notes"))}, text + '\\n');`;
  const nested = `${head}
    await inLightTurn(async () => note('nested ${name}'), {command: 'nested', pollMs: 50, waitLimitMs: 500, log: () => {}});`;
  const script = `${head}
    await inLightTurn(async () => {
      note('start ${name} held=' + process.env.RENDER_SLOT_HELD);
      execFileSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(nested)}], {stdio: 'inherit'});
      note('end ${name}');
    }, {command: '${name}', pollMs: 50, log: () => {}});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {env, stdio: ["ignore", "inherit", "inherit"]});
  t.after(() => child.kill("SIGKILL"));
  return once(child, "close").then(([code]) => code);
}

test("two light runs go one at a time while a render holds the render slot, and what they start inherits no slot", {timeout: 60_000}, async t => {
  const root = await folder(t);
  const dir = join(root, "render-slot");
  await holdSlot(t, dir);
  await writeFile(join(root, "check.py"), FREE);
  const env = {...process.env, RENDER_SLOT_DIR: dir, MACHINE_CHECK: join(root, "check.py")};
  const codes = await Promise.all(["one", "two"].map(name => lightRun(t, {root, name, env})));
  assert.deepEqual(codes, [0, 0]);
  const notes = (await readFile(join(root, "notes"), "utf8")).trim().split("\n");
  const [first, second] = notes[0].startsWith("start one") ? ["one", "two"] : ["two", "one"];
  assert.deepEqual(notes, [first, second].flatMap(name => [`start ${name} held=undefined`, `nested ${name}`, `end ${name}`]));
  assert.equal(existsSync(lightSlotDir(env)), false, "the turn is free once both end");
});

test("in its turn, a light run the machine check refuses runs nothing and gives the turn back; one the check cannot judge runs", {timeout: 60_000}, async t => {
  assert.equal(lightSlotDir({RENDER_SLOT_DIR: "/tmp/slot"}), "/tmp/slot-light", "never the render slot itself");
  const root = await folder(t);
  const before = {RENDER_SLOT_DIR: process.env.RENDER_SLOT_DIR, MACHINE_CHECK: process.env.MACHINE_CHECK};
  t.after(() => {for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;});
  process.env.RENDER_SLOT_DIR = join(root, "render-slot");
  process.env.MACHINE_CHECK = join(root, "check.py");
  const answer = async code => {
    await writeFile(join(root, "check.py"), `import sys\nopen(${JSON.stringify(join(root, "args"))}, 'w').write(' '.join(sys.argv[1:]))\nsys.exit(${code})\n`);
    return inLightTurn(async () => "ran", {command: "one", log: () => {}});
  };
  await assert.rejects(answer(3), error => error instanceof TurnError && /^No test ran and nothing was mutated: the machine check still says to wait/.test(error.message));
  assert.equal(existsSync(lightSlotDir()), false);
  assert.match(await readFile(join(root, "args"), "utf8"), new RegExp(`--esperar --fora-da-trava .*--familia ${process.pid}$`));
  assert.equal(await answer(4), "ran");
  assert.equal(await answer(0), "ran");
  assert.equal(process.env.LIGHT_MUTATIONS_HELD, undefined);
});
