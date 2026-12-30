// Runs the test suites the way this machine needs them:
// - every suite also writes its output to .cache/test-logs/<run>/<suite>.log, so a failure keeps its name;
// - the suites that start Chrome (integration, web:browser) run one file at a time behind the machine
//   gate, holding the machine-wide render slot (~/.cache/render-slot, shared with background-creator):
//   they wait for it in the queue, and for a free machine, up to four hours, and are skipped with the
//   reason when the disk is low, this checkout left an orphan, or that wait runs out, NOT COVERED with
//   the step that runs them; a product render that comes meanwhile goes first, for up to 120 minutes (HAR-817);
// - the run stops at the first suite that fails, and names each suite after it NOT COVERED, with the command
//   that runs them;
// - each suite gets a temporary folder of its own (TMPDIR), which must be empty when the suite ends,
//   and a render slot inside it, so a CLI render a test starts never waits for the machine's slot;
// - a suite's summary says when a test had to start Chrome twice, and why (#33); when that second launch ran out of
//   time too, the runner asks the machine check again and, if it says to wait, gives the slot back, waits as for the
//   suite's start, and runs that file again, at most LAUNCH_RERUNS times, the summary naming the wait (#46);
// - a test skipped with a reason that starts NOT COVERED: gets a summary line of its own, `NOT COVERED in <suite>:
//   <test> # <the rest of the reason>`, each once across the runs of its file, a suite that failed too; it fails no run (#48);
// - every finished suite adds a line to the live checkout's .cache/test-history.jsonl, which --history counts.
//
//   node scripts/run-tests.mjs <suite>...        suites: unit, integration, web, web:browser
//   node scripts/run-tests.mjs --repeat <file> <count>   exits 0 when every run passed, 1 when one failed, 2 on wrong
//     usage, 3 when the machine gate refused a run and none before it failed: its last line is then
//     `NOT COVERED: <file>: <done> of <count> run(s) done: <reason>`, which a refusal after a failed run prints too (#110)
//   node scripts/run-tests.mjs --history
import {execFileSync, spawn} from 'node:child_process';
import {createWriteStream} from 'node:fs';
import {mkdir, mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {loadavg, tmpdir} from 'node:os';
import {basename, dirname, join, relative, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isEntryPoint} from './lib/entry-point.mjs';
import {TEST_FLOOR, browserGate, diskFloor} from './lib/machine.mjs';
import {cedeOptions} from './lib/slot-turns.mjs';
import {appendHistory, failedTests, historyFile, historyReport, launchRetries, launchTimeoutFiles, notCoveredTests, readHistory} from './lib/test-history.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOGS = join(ROOT, '.cache', 'test-logs');
const KEEP_RUNS = 10;
/** How long a browser suite waits for the render slot and a free machine before it is not covered, as a local render does. */
export const SLOT_WAIT_MS = 4 * 60 * 60 * 1000;
/** How long a browser suite leaves the slot to the next in the queue when the machine is busy outside it. */
const BUSY_BACKOFF_MS = 20_000;

// A test without its own timeout fails after two minutes instead of holding the run, and a file ends
// once its tests end even if a hung browser keeps its event loop alive (Playwright then kills Chrome).
const BOUNDED = ['--test-reporter=spec', '--test-timeout=120000', '--test-force-exit'];
// Web tests that start Chrome are named "[browser] ...".
const BROWSER_TEST = /\btest\(\s*['"`]\[browser\] /;

export const SUITES = {
  unit: {dir: 'tests/unit', suffix: '.test.mjs', flags: []},
  integration: {dir: 'tests/integration', suffix: '.test.mjs', browser: true, flags: []},
  web: {dir: 'tests/web', suffix: '.test.ts', tsx: true, flags: ['--test-skip-pattern=^\\[browser\\] ']},
  'web:browser': {dir: 'tests/web', suffix: '.test.ts', tsx: true, browser: true, tagged: true, flags: ['--test-name-pattern=^\\[browser\\] ']}
};

export function nodeArgs(suite, files) {
  return [
    ...(suite.tsx ? ['--import', 'tsx'] : []),
    '--test', ...BOUNDED,
    ...(suite.browser ? ['--test-concurrency=1'] : []),
    ...suite.flags,
    ...files
  ];
}

async function suiteFiles(suite) {
  const names = (await readdir(join(ROOT, suite.dir))).filter(name => name.endsWith(suite.suffix)).sort();
  const files = names.map(name => `${suite.dir}/${name}`);
  if (!suite.tagged) return files;
  const tagged = [];
  for (const file of files) if (BROWSER_TEST.test(await readFile(join(ROOT, file), 'utf8'))) tagged.push(file);
  return tagged;
}

export function suiteForFile(file) {
  const path = relative(ROOT, resolve(ROOT, file)).split('\\').join('/');
  const name = Object.keys(SUITES).find(key => !SUITES[key].tagged && path.startsWith(`${SUITES[key].dir}/`) && path.endsWith(SUITES[key].suffix));
  if (!name) throw new Error(`Not a test file of a known suite: ${file}`);
  return {path, suite: SUITES[name]};
}

/** The render slot a suite's tests take (suiteEnvironment), inside its temporary folder. */
const SUITE_SLOT = 'render-slot';
/**
 * Entries a suite left in its temporary folder. Exempt: tsx's compile cache, and the history of the suite's own render
 * slot, which src/shared/render-slot.ts writes beside the slot and never removes (#23): a CLI render a test starts
 * takes that slot, and the runner removes the folder. The slot itself or its queue left behind still counts.
 */
export const leftovers = entries => entries.filter(entry => !/^tsx-\d+$/.test(entry) && entry !== `${SUITE_SLOT}.historico`).sort();

/**
 * The machine-wide render slot for one browser suite. It waits its turn in the queue, up to SLOT_WAIT_MS from
 * `since`, the moment it first came, which keeps its place after it gave the slot back; `wait: false` answers at once,
 * and a refusal that waiting can end (the slot held, or others ahead in the queue) says `wait`, as the machine gate does.
 * In the queue it cedes its turn to a product render for up to 120 min from `since`, then keeps its place (HAR-817); with
 * `wait: false` it does not cede, or it would refuse the free slot that npm run wait-free left for it.
 */
export async function takeBrowserSlot(options = {}) {
  const slotModule = await import('../dist/shared/render-slot.js');
  try {
    const slot = await slotModule.acquireRenderSlot({...(options.wait === false ? {} : cedeOptions(slotModule)), command: `node scripts/run-tests.mjs ${process.argv.slice(2).join(' ')}`.trim(), repo: 'se-dev-kit', waitLimitMs: SLOT_WAIT_MS, ...options});
    return {ok: true, release: slot.release};
  } catch (error) {
    return {ok: false, reason: error instanceof Error ? error.message : String(error), ...(error?.code === 'RENDER_SLOT_BUSY' ? {wait: true} : {})};
  }
}

/** A wait in the unit a person reads: seconds under a minute, else minutes. */
export const duration = ms => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);

/**
 * The step that covers a browser suite the gate skipped, by its refusal's `cause`: a low disk, an orphan of this
 * checkout and a test's disk floor set outside a test end only by hand; any other refusal is a wait that ran out, and
 * npm run test:browser waits its turn in the queue again. npm run wait-free first adds nothing: test:browser waits in the
 * queue itself, up to 4 hours against the 30 minutes of wait-free, and a chain of the harness that cedes (hold --ceder)
 * lets it in between two of its rounds (#16).
 */
const COVER = {
  disk: ': the disk is low; free some space, then run npm run test:browser',
  orphan: ': this checkout left an orphan; run npm run kill-stale, then npm run test:browser',
  floor: `: unset ${TEST_FLOOR}, which only a test may set, then run npm run test:browser`
};
export const cover = cause => COVER[cause] ?? '; run npm run test:browser, which waits its turn in the render slot queue';

/**
 * Whether a browser suite may run now: it waits for the render slot, then asks the machine gate. A refusal
 * that waiting can end (`wait` in it: the machine check says to wait, another session renders) gives the
 * slot back and asks again after `backoffMs`, in the place it first came, until `waitLimitMs` from then;
 * any other (low disk, an orphan) ends at once, and so does every refusal with `wait` false. `waitedMs`
 * says how long it waited. Before the slot, `floor` gives the floor `check` holds the disk to; when it throws (a test's
 * floor set outside a test), the gate refuses at once. `take`, `floor`, `check` and `log` are replaceable for tests.
 * No environment variable opens it: SE_WIDGET_STUDIO_TEST_GATE=off once did, for any npm test or npm run mutate a
 * session started, and no test needed it (#51); a test replaces `take` and `check` instead.
 * `afterLaunchTimeout` asks after a suite's Chrome launch ran out of its time twice: it lets the suite in again only after
 * a wait, so a machine the check finds free at once refuses (`cause: 'free'`), and an allowed answer says in `busy` what
 * it waited out.
 */
export async function gate({
  take = takeBrowserSlot,
  floor = diskFloor,
  check = minFreeBytes => browserGate({root: ROOT, paths: [ROOT, tmpdir()], ownRoots: [process.pid], minFreeBytes}),
  pauseMs = 1000,
  wait = true,
  waitLimitMs = SLOT_WAIT_MS,
  backoffMs = BUSY_BACKOFF_MS,
  log = message => console.log(message),
  afterLaunchTimeout = false
} = {}) {
  // No wait mends a floor set where it may not be, so it refuses before the slot is taken (#47).
  let minFreeBytes;
  try {minFreeBytes = floor();} catch (error) {return {ok: false, cause: 'floor', reason: error instanceof Error ? error.message : String(error)};}
  const since = Date.now();
  // One for every take, as render-slot.js run keeps it: a suite says once that it ceded until its limit.
  const cession = {from: since, ms: 0, to: new Set(), ahead: new Set()};
  let said = '';
  for (let gaveBack = 0; ; gaveBack += 1) {
    const slot = await take({since, wait, cession, waitLimitMs: Math.max(0, waitLimitMs - (Date.now() - since))});
    if (!slot.ok) return gaveBack ? {...slot, reason: `${slot.reason} It had given the slot back ${gaveBack}× since ${new Date(since).toISOString()}, the machine busy: ${said}.`} : slot;
    let result;
    // A Chrome the previous suite's exit just killed can still be listed for a moment.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await sleep(pauseMs);
      result = await check(minFreeBytes);
      if (result.ok && afterLaunchTimeout && !said) {
        slot.release();
        return {ok: false, cause: 'free', reason: 'the machine check says the machine is free, so waiting would not mend the launch'};
      }
      if (result.ok) return {...result, release: slot.release, waitedMs: Date.now() - since, ...(said ? {busy: said} : {})};
    }
    slot.release();
    const waited = Date.now() - since;
    if (!result.wait || !wait) return result;
    if (waited >= waitLimitMs) return {...result, reason: `${result.reason}; gave up after ${duration(waited)}, giving the slot back ${gaveBack + 1}×`};
    if (result.reason !== said) log(`The machine is busy: ${result.reason}. Gave the slot back; asking again in ${backoffMs / 1000} s, in the place it first came.`);
    said = result.reason;
    await sleep(Math.min(backoffMs, waitLimitMs - waited));
  }
}

/**
 * A suite's environment: its own TMPDIR, and a render slot inside it, so a CLI render a test starts
 * neither waits for nor holds the machine-wide slot (the runner holds that one for browser suites).
 * MACHINE_CHECK names a file that does not exist, so that render does not ask the machine check
 * either: the runner asked it before a browser suite, the other suites start no Chrome, and a test
 * that runs the check passes its own. TEST_HISTORY_FILE keeps a runner a test starts out of the history.
 */
export function suiteEnvironment(environment, temporary) {
  // NODE_TEST_CONTEXT would make a runner started from inside a test file act as that file's child.
  const {NODE_TEST_CONTEXT: _context, ...rest} = environment;
  return {...rest, TMPDIR: temporary, RENDER_SLOT_DIR: join(temporary, SUITE_SLOT), MACHINE_CHECK: join(temporary, 'no-machine-check'), TEST_HISTORY_FILE: 'off'};
}

/** Runs a suite's files into its log; `environment` is the one the suite's own is made from (suiteEnvironment). */
export async function execute(label, suite, files, logPath, {echo = true, environment = process.env} = {}) {
  const args = nodeArgs(suite, files);
  // Chrome keeps a Unix socket under TMPDIR; macOS caps that path at 104 bytes, so browser suites use /tmp.
  const temporary = await mkdtemp(join(suite.browser && process.platform === 'darwin' ? '/tmp' : tmpdir(), 'sws-'));
  const log = createWriteStream(logPath, {flags: 'a'});
  const started = Date.now();
  log.write(`$ node ${args.join(' ')}\n# ${label}: node ${process.version}, TMPDIR=${temporary}, ${new Date(started).toISOString()}\n`);
  const child = spawn(process.execPath, args, {cwd: ROOT, env: suiteEnvironment(environment, temporary), stdio: ['ignore', 'pipe', 'pipe']});
  child.stdout.on('data', chunk => { if (echo) process.stdout.write(chunk); log.write(chunk); });
  child.stderr.on('data', chunk => { if (echo) process.stderr.write(chunk); log.write(chunk); });
  let code = await new Promise(done => child.once('close', (exit, signal) => done(exit ?? (signal ? 1 : 0))));
  const left = leftovers(await readdir(temporary));
  await rm(temporary, {recursive: true, force: true});
  if (left.length) {
    const message = `\n${label} left ${left.length} entr${left.length === 1 ? 'y' : 'ies'} in its temporary folder: ${left.slice(0, 8).join(', ')}${left.length > 8 ? ', ...' : ''}\nA test must remove what it creates (see tests/web/temporary.ts).\n`;
    if (echo) process.stderr.write(message);
    log.write(message);
    code ||= 1;
  }
  const seconds = (Date.now() - started) / 1000;
  log.write(`# ${label}: exit ${code} after ${seconds.toFixed(1)} s\n`);
  await new Promise(done => log.end(done));
  const text = await readFile(logPath, 'utf8');
  return {code, seconds, failures: failedTests(text), launchRetries: launchRetries(text), launchTimeouts: launchTimeoutFiles(text), notCovered: notCoveredTests(text), left};
}

/**
 * How many times a browser suite runs again the files whose Chrome launch ran out of its time twice while the machine
 * check said to wait. A count, not a budget: each of those waits already has gate's own SLOT_WAIT_MS, and a file whose
 * launch still times out after two waits for a free machine is not timed out by the load alone.
 */
export const LAUNCH_RERUNS = 2;
/**
 * The files to run again after the machine waited: every failing test of the outcome ended in a launch that timed out
 * after its retry, and the suite left nothing in its temporary folder. The profile of a Chrome a launch killed is a
 * leftover like any other: src/capture/browser.ts removes it itself (#52), so one that stays is a failure.
 */
export const timedOutFiles = ({code, launchRetries: retries = [], launchTimeouts = [], left = []}) =>
  (code !== 0 && retries.length && left.length === 0 ? launchTimeouts : []);

/** Adds a finished suite to the test history. A history that cannot be written fails no run. */
async function recordSuite(entry) {
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    await appendHistory({at: new Date().toISOString(), checkout: basename(ROOT), commit, node: process.version, load: Number(loadavg()[0].toFixed(1)), ...entry}, historyFile(ROOT));
  } catch (error) {
    console.log(`Warning: the test history did not get this suite: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const retrying = retries => (retries.length ? `, retrying a Chrome launch ${retries.length}×` : '');

async function newRunDirectory() {
  await mkdir(LOGS, {recursive: true});
  const directory = join(LOGS, `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
  await mkdir(directory);
  const runs = (await readdir(LOGS, {withFileTypes: true})).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  for (const old of runs.slice(0, Math.max(0, runs.length - KEEP_RUNS))) await rm(join(LOGS, old), {recursive: true, force: true});
  return directory;
}

// Integration tests render in-process, where the CLI's Node.js refusal does not reach.
async function warnOnUnsupportedNode() {
  try {
    const {SUPPORTED_NODE, satisfiesNodeRange} = await import('../dist/shared/node-support.js');
    if (!satisfiesNodeRange(process.versions.node)) console.log(`Warning: Node.js ${process.versions.node} is outside package.json engines (${SUPPORTED_NODE}); Chrome has hung on Node 26. Use Node 24 (.node-version).`);
  } catch {
    // Without a built engine there is nothing to render with yet.
  }
}

/** Runs the named suites in order and prints a summary; `suites`, `files`, `gateFor`, `run`, `newDirectory` and `log` are replaceable for tests. */
export async function runSuites(names, {suites = SUITES, files = suiteFiles, gateFor = gate, run = execute, newDirectory = newRunDirectory, log = console.log} = {}) {

  for (const name of names) if (!suites[name]) throw new Error(`Unknown suite ${name}. Suites: ${Object.keys(suites).join(', ')}.`);
  await warnOnUnsupportedNode();
  const directory = await newDirectory();
  log(`Test logs: ${relative(ROOT, directory)}/`);
  const results = [];
  for (const [index, name] of names.entries()) {
    const suite = suites[name];
    const list = await files(suite);
    if (!list.length) { results.push({name, status: 'passed', detail: 'no files'}); continue; }
    const allowed = suite.browser ? await gateFor() : {ok: true, release: () => {}};
    for (const warning of allowed.warnings ?? []) log(`\nWarning: ${warning}`);
    if (!allowed.ok) {
      log(`\nSkipped ${name}: ${allowed.reason}`);
      results.push({name, status: 'skipped', detail: allowed.reason, cause: allowed.cause});
      await recordSuite({suite: name, status: 'skipped', detail: allowed.reason});
      continue;
    }
    // A wait under a second is no wait worth naming.
    const waited = allowed.waitedMs >= 1000 ? `, after ${duration(allowed.waitedMs)} waiting for the render slot` : '';
    const logPath = join(directory, `${name.replace(':', '-')}.log`);
    let outcome;
    try {
      log(`\n== ${name}: ${list.length} file(s)${suite.browser ? ', one at a time' : ''}${waited}`);
      outcome = await run(name, suite, list, logPath);
    } finally {
      allowed.release();
    }
    let seconds = outcome.seconds;
    const retries = [...(outcome.launchRetries ?? [])];
    // A test skipped NOT COVERED, in the first run or in a run again of its file, is named once.
    const skips = new Map();
    const keepSkips = result => { for (const skip of result.notCovered ?? []) skips.set(`${skip.test} # ${skip.reason}`, skip); };
    keepSkips(outcome);
    // A launch that timed out twice while the load rose: the machine check is asked again, and its wait runs the file again (#46).
    const waits = [];
    const notes = [];
    for (let again = timedOutFiles(outcome); suite.browser && again.length; again = timedOutFiles(outcome)) {
      const files = again.join(', ');
      if (waits.length >= LAUNCH_RERUNS) { notes.push(`Chrome's launch timed out twice in ${files} again; not run again after ${LAUNCH_RERUNS} waits for the machine`); break; }
      const allowedAgain = await gateFor({afterLaunchTimeout: true});
      for (const warning of allowedAgain.warnings ?? []) log(`\nWarning: ${warning}`);
      if (!allowedAgain.ok) { notes.push(`Chrome's launch timed out twice in ${files}; not run again: ${allowedAgain.reason}`); break; }
      const againLog = join(directory, `${name.replace(':', '-')}-again-${waits.length + 1}.log`);
      try {
        log(`\n== ${name}: Chrome's launch timed out twice in ${files}; the machine check said to wait (${allowedAgain.busy}), and after ${duration(allowedAgain.waitedMs)} it runs again`);
        outcome = await run(name, suite, again, againLog);
      } finally {
        allowedAgain.release();
      }
      seconds += outcome.seconds;
      retries.push(...(outcome.launchRetries ?? []));
      keepSkips(outcome);
      waits.push({files: again, waitedMs: allowedAgain.waitedMs, why: allowedAgain.busy, log: relative(ROOT, againLog), status: outcome.code === 0 ? 'passed' : 'failed'});
      notes.push(`Chrome's launch timed out twice in ${files}; the machine check said to wait (${allowedAgain.busy}), so it waited ${duration(allowedAgain.waitedMs)} and ran ${again.length === 1 ? 'it' : 'them'} again: ${waits.at(-1).status}`);
    }
    const {code, failures = []} = outcome;
    const status = code === 0 ? 'passed' : 'failed';
    const rerun = waits.length ? `, running a file again after a Chrome launch timed out ${waits.length}×` : '';
    results.push({name, status, detail: `${seconds.toFixed(1)} s${waited}${retrying(retries)}${rerun}`, retries, notes, notCovered: [...skips.values()]});
    await recordSuite({suite: name, status, seconds: Number(seconds.toFixed(1)), waitedMs: allowed.waitedMs ?? 0, log: relative(ROOT, logPath), failures, launchRetries: retries.length, ...(waits.length ? {launchWaits: waits} : {})});
    if (code !== 0) {
      // The run stops at its first failed suite; the ones after it stay in the summary, so it does not read as one failure.
      for (const later of names.slice(index + 1)) results.push({name: later, status: 'not run', detail: `after ${name} failed`});
      break;
    }
  }
  log('');
  for (const result of results) log(`${result.name.padEnd(12)} ${result.status.padEnd(8)} ${result.detail}`);
  for (const result of results) for (const line of result.retries ?? []) log(`${result.name}: ${line}`);
  for (const result of results) for (const line of result.notes ?? []) log(`${result.name}: ${line.replace(/\.$/, '')}.`);
  // Never `NOT COVERED: …`, which names suites (gate.mjs reads those): a skipped test fails no run, but no run tested it.
  for (const result of results) for (const {test, reason} of result.notCovered ?? []) log(`NOT COVERED in ${result.name}: ${test} # ${reason}`);
  const skipped = results.filter(result => result.status === 'skipped');
  // A line per cause, in the order its first suite came.
  for (const cause of new Set(skipped.map(result => result.cause))) log(`NOT COVERED: ${skipped.filter(result => result.cause === cause).map(result => result.name).join(', ')}. This run did not test them${cover(cause)}.`);
  const unrun = results.filter(result => result.status === 'not run').map(result => result.name);
  if (unrun.length) log(`NOT COVERED: ${unrun.join(', ')}. This run did not test them: ${results.find(result => result.status === 'failed').name} failed and the run stopped there; run them with node scripts/run-tests.mjs ${unrun.join(' ')}.`);
  log(`Logs: ${relative(ROOT, directory)}/`);
  return results.some(result => result.status === 'failed') ? 1 : 0;
}

async function printHistory() {
  const file = historyFile(ROOT);
  console.log(historyReport(await readHistory(file), file));
  return 0;
}

/**
 * Runs one test file `countText` times. A run the gate refuses ends the runs: it tested nothing, so it is NOT COVERED
 * (code 3), not a failure, unless an earlier run failed. The options are runSuites' own, replaceable for tests.
 */
export async function repeat(file, countText, {gateFor = gate, run: runFile = execute, newDirectory = newRunDirectory, log = console.log} = {}) {
  const count = Number(countText ?? 5);
  if (!file || !Number.isInteger(count) || count < 1 || count > 100) throw new Error('Usage: npm run test:repeat -- <test file> [count 1-100, default 5]');
  const {path, suite: base} = suiteForFile(file);
  await warnOnUnsupportedNode();
  const browser = base.browser || BROWSER_TEST.test(await readFile(join(ROOT, path), 'utf8'));
  const suite = {...base, browser, flags: []};
  const directory = await newDirectory();
  log(`Repeating ${path} ${count} time(s)${browser ? ', behind the machine gate' : ''}. Logs: ${relative(ROOT, directory)}/`);
  const failed = [];
  for (let run = 1; run <= count; run += 1) {
    const allowed = browser ? await gateFor() : {ok: true, release: () => {}};
    for (const warning of allowed.warnings ?? []) log(`Warning: ${warning}`);
    if (!allowed.ok) {
      log(`NOT COVERED: ${path}: ${run - 1} of ${count} run(s) done: ${allowed.reason}`);
      // 3 is EXIT.notCovered of gate.mjs, which imports this file; the unit test compares the two.
      return {failed, ran: run - 1, code: failed.length ? 1 : 3};
    }
    let outcome;
    try {
      outcome = await runFile(`run ${run}`, suite, [path], join(directory, `run-${run}.log`));
    } finally {
      allowed.release();
    }
    const {code, seconds, failures, launchRetries: retries} = outcome;
    log(`run ${run}: ${code === 0 ? 'passed' : 'FAILED'} in ${seconds.toFixed(1)} s${retrying(retries)}`);
    for (const line of retries) log(line);
    await recordSuite({suite: path, status: code === 0 ? 'passed' : 'failed', seconds: Number(seconds.toFixed(1)), log: relative(ROOT, join(directory, `run-${run}.log`)), failures, launchRetries: retries.length});
    if (code !== 0) failed.push(run);
  }
  log(`${path}: ${count - failed.length}/${count} passed${failed.length ? `; failed runs: ${failed.join(', ')} (run-<n>.log)` : ''}.`);
  return {failed, ran: count, code: failed.length ? 1 : 0};
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--history') process.exitCode = await printHistory();
    else process.exitCode = args[0] === '--repeat' ? (await repeat(args[1], args[2])).code : await runSuites(args.length ? args : Object.keys(SUITES));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
