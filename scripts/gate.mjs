#!/usr/bin/env node
/**
 * The whole gate of a session on one issue (AGENTS.md, "A session on one issue", step 2), on the branch's last commit:
 * typecheck, npm test, the build in the render-slot queue, verify:bundle, then each mutation plan the branch adds or
 * changes against origin/main as of the last fetch (the local main without that ref). Each step is a child of its own,
 * with its output in .cache/gate/<commit>/<step>.log; the run stops at the first step that fails.
 *
 *   npm run gate [-- --dry-run | --help]
 *
 * The gate runs no machine check (maquina_livre.py) of its own before a step, and no step has a timeout: npm test's
 * runner waits for that check before each browser suite, and again after a Chrome launch that ran out of its time
 * twice (#46), so nothing goes in front of the gate. The browser suites of npm test, the build and a plan that starts
 * Chrome wait in the render-slot queue, which moves in the order the waiters came and lets them in between two steps
 * of a chain that cedes. A hand-written chain that waited on
 * `maquina_livre.py --esperar` before the build stood still while that queue moved (86 min before each build, #38).
 * Only when npm test left browser suites NOT COVERED for low disk, and every step passed, does the gate ask that check
 * once, right after npm test and in text mode, for its disk-sweep dry run line of that drop, which the last line quotes
 * (asked after the build, the drop may be gone); at the end it records
 * the follow-up for the vault's /fechar (fechar/linhas.py --nova), once per run, or prints that command (#66).
 *
 * Exit codes: 0 every step passed; 1 a step failed (or the tree changed during the gate); 2 usage, or a refusal before
 * any step (outside a git checkout, a dirty tree, no main, a base with no merge base with HEAD); 3 every step passed but
 * npm test left suites or tests NOT COVERED; for low disk, the last line names the free space and the floor, the machine
 * check's disk-sweep dry run, and the /fechar follow-up.
 */
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {createWriteStream, existsSync, readFileSync} from 'node:fs';
import {mkdir, readdir, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isEntryPoint} from './lib/entry-point.mjs';
import {machineCheckScript} from './lib/machine.mjs';
import {opensChrome} from './mutate.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT = {passed: 0, failed: 1, usage: 2, notCovered: 3};
const SLOT = 'dist/shared/render-slot.js';

export class UsageError extends Error {}

const HELP = `Usage: npm run gate [-- --dry-run | --help]

Runs the issue gate on the branch's last commit, one step after the other, and stops at the first that fails:
  1. typecheck      npm run typecheck
  2. npm test       npm test (its browser suites take the render slot themselves)
  3. build          node ${SLOT} run --repo <root> -- npm run build (in the render-slot queue)
  4. verify:bundle  npm run verify:bundle
  5. one step per tests/**/*.mutations.json the branch adds or changes against the base (git diff <base sha>...HEAD):
                    node scripts/mutate.mjs --plan <plan>, in the render-slot queue when a test of it starts Chrome
The base is refs/remotes/origin/main as of the last fetch, else refs/heads/main. The gate does not fetch: git fetch first.
Nothing goes in front of the gate: npm test waits for the machine check before each browser suite, and again after
a Chrome launch that ran out of its time twice. Each step's log goes to .cache/gate/<commit>/, with summary.txt.
A dirty tree is refused: the gate runs on the branch's last commit, so commit first. So are no main and a base
with no merge base with HEAD.
--dry-run prints the commit, the steps and the plans, and runs and writes nothing.
Exit codes: 0 all passed, 1 a step failed, 2 usage or refusal, 3 all passed but npm test left suites or tests NOT COVERED.
When the suites were left NOT COVERED for low disk, the last line says so with the free space and the floor npm test
printed, adds the disk-sweep dry run line of the machine check (asked once, right after npm test), and records the
follow-up for the vault's /fechar (fechar/linhas.py --nova), or prints that command when the script is missing.`;

export function parseArgs(args) {
  const options = {dryRun: false, help: false};
  for (const arg of args) {
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new UsageError(`Unknown argument ${arg}. Run with --help.`);
  }
  return options;
}

const git = (root, args) => execFileSync('git', ['-C', root, ...args], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});

/** HEAD's short sha and the entries of `git status --porcelain` (tracked changes and untracked files git does not ignore). */
export function gitState(root = ROOT) {
  let commit;
  try {commit = git(root, ['rev-parse', '--short', 'HEAD']).trim();}
  catch {throw new UsageError(`${root} is not a git checkout with a commit: the gate runs on the branch's last commit.`);}
  const dirty = git(root, ['status', '--porcelain']).split('\n').filter(Boolean);
  return {commit, dirty};
}

/**
 * Where the gate looks for main, in its order, each by its whole ref name: `git rev-parse origin/main` takes a local
 * branch called origin/main first, and `main` a tag called main, with only a warning on the stderr that `git()` drops.
 */
const BASES = [{ref: 'refs/remotes/origin/main', name: 'origin/main'}, {ref: 'refs/heads/main', name: 'main'}];

/**
 * The base the branch is diffed against, resolved once: the remote-tracking origin/main as of the last fetch (the gate
 * does not fetch), else the local main; with its sha and short sha. Neither is refused.
 */
export function gateBase({root = ROOT} = {}) {
  for (const {ref, name} of BASES) {
    let sha;
    try {sha = git(root, ['rev-parse', '--verify', '--quiet', ref]).trim();} catch {continue;}
    return {name, sha, short: git(root, ['rev-parse', '--short', sha]).trim()};
  }
  throw new UsageError(`There is no main in ${root} (neither refs/remotes/origin/main nor refs/heads/main): the gate diffs the branch against origin/main, or against the local main without it; git fetch first.`);
}

/**
 * The mutation plans the branch adds or changes against `base`, from the merge base (three dots), so the base moving
 * ahead does not count; deleted plans are left out. Paths relative to the root, sorted. A base with no merge base with
 * HEAD is refused, never swapped for another.
 */
export function changedPlans({root = ROOT, base = gateBase({root})} = {}) {
  let names;
  try {names = git(root, ['diff', '--name-only', '--diff-filter=d', `${base.sha}...HEAD`]);}
  catch (error) {throw new UsageError(`Cannot diff against ${base.name} (${base.short}): ${String(error?.stderr || error?.message || error).trim()}. The branch needs a commit in common with ${base.name}: git fetch, or in a shallow clone git fetch --unshallow.`);}
  return names.split('\n').filter(path => /^tests\/.+\.mutations\.json$/.test(path)).sort();
}

/** Whether a mutation of the plan runs a test that starts Chrome; a plan that does not parse is left to mutate to refuse. */
export function planOpensChrome(root, plan) {
  try {
    const value = JSON.parse(readFileSync(resolve(root, plan), 'utf8'));
    const list = Array.isArray(value) ? value : value?.mutations;
    return Array.isArray(list) && list.some(mutation => typeof mutation?.test === 'string' && opensChrome(mutation.test));
  } catch {
    return false;
  }
}

const logName = name => `${name.replace(/^mutate tests\//, 'mutate-').replace(/\.mutations\.json$/, '').replace(/[^\w.-]+/g, '-')}.log`;

/** The steps in their order, each with its command, its arguments and its log file name. */
export function gateSteps({root = ROOT, plans = [], chrome = plan => planOpensChrome(root, plan)} = {}) {
  const steps = [
    {name: 'typecheck', command: 'npm', args: ['run', 'typecheck']},
    {name: 'npm test', command: 'npm', args: ['test']},
    {name: 'build', command: 'node', args: [SLOT, 'run', '--repo', root, '--', 'npm', 'run', 'build']},
    {name: 'verify:bundle', command: 'npm', args: ['run', 'verify:bundle']},
    ...plans.map(plan => {
      const mutate = ['scripts/mutate.mjs', '--plan', plan];
      return {name: `mutate ${plan}`, plan, command: 'node', args: chrome(plan) ? [SLOT, 'run', '--', 'node', ...mutate] : mutate};
    })
  ];
  return steps.map(step => ({...step, log: logName(step.name)}));
}

let current;
let stopSignal;

/** Runs one step as a child (no shell), its stdout and stderr to its log; resolves with its exit code and its output's tail. */
export function runStep(step, {root, logPath}) {
  return new Promise(done => {
    const out = createWriteStream(logPath);
    let output = '';
    const child = spawn(step.command === 'node' ? process.execPath : step.command, step.args, {cwd: root, stdio: ['ignore', 'pipe', 'pipe']});
    current = child;
    const collect = chunk => {out.write(chunk); output = (output + chunk).slice(-1_000_000);};
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const finish = code => {current = undefined; out.end(() => done({code, output}));};
    child.on('error', error => {collect(`${error.message}\n`); finish(127);});
    child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));
  });
}

/** Forwards SIGINT and SIGTERM to the running step; the gate stops after it. */
export function forwardSignals() {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {stopSignal = signal; current?.kill(signal);});
}

const clock = () => new Date().toTimeString().slice(0, 8);
const seconds = ms => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);

/**
 * npm test's summary lines of what it did not test, in their order: a suite's (`NOT COVERED: <suites>. …`) and a
 * skipped test's (`NOT COVERED in <suite>: <test> # …`), never the reporter's own `﹣ <test> (…ms) # NOT COVERED: …`
 * that npm test echoes before its summary.
 */
export const notCoveredLines = output => output.match(/^NOT COVERED(?:: | in [a-z][a-z:]*: ).+$/gm) ?? [];

/** The lines of skipped tests among notCoveredLines. */
export const notCoveredTestLines = lines => lines.filter(line => /^NOT COVERED in [a-z][a-z:]*: /.test(line));

/** The suites of every NOT COVERED line, in their order, each once. */
export const notCoveredSuites = lines => [...new Set(lines.flatMap(line => (line.match(/^NOT COVERED: (.+?)\. /)?.[1] ?? '').split(', ').filter(Boolean)))];

/** Whether a suite line of NOT COVERED is npm test's low-disk one (its cover text). */
export const isDiskLine = line => /^NOT COVERED: .+?\. This run did not test them: the disk is low; /.test(line);

/** npm test's `Skipped <suite>: only <free> free on the volume of <path>; browser suites need <floor>` lines, parsed. */
export const diskSkips = output => [...output.matchAll(/^Skipped ([a-z][a-z:]*): only (.+?) free on the volume of (.+); browser suites need (.+)$/gm)]
  .map(([, suite, free, path, floor]) => ({suite, free, path, floor}));

/** The machine check's disk-sweep dry run line, trimmed, from its text output; undefined without one. */
export const dryRunLine = stdout => String(stdout ?? '').split('\n').map(line => line.trim()).find(line => line.startsWith('ensaio da varredura desta queda'));

/** One argument quoted for zsh or sh, as is: single quotes, each ' as '\''. */
export const shellQuote = text => (/^[\w@%+=:,./~-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

const DEFAULT_FECHAR = join(homedir(), 'obsidian', '.claude', 'skills', 'fechar', 'linhas.py');
/** A path as the owner types it: ~ for the home folder. */
const shownPath = path => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : shellQuote(path));

/** The machine check in text mode (no --json), for its dry run line: its stdout, or undefined when missing or timed out. */
function askMachineCheck() {
  const script = machineCheckScript();
  if (!existsSync(script)) return undefined;
  const answer = spawnSync('python3', [script], {encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  return answer.error ? undefined : answer.stdout;
}

/** Runs a child with no shell and a 30 s timeout: {code, stdout, stderr}; code is 'timeout' when it ran out. */
function execChild(file, args) {
  const answer = spawnSync(file, args, {encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  const code = answer.error ? (answer.error.code === 'ETIMEDOUT' ? 'timeout' : String(answer.error.code ?? answer.error.message)) : answer.status ?? 'signal';
  return {code, stdout: answer.stdout ?? '', stderr: answer.stderr ?? ''};
}

const firstLine = text => String(text ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? '';
const noPeriod = text => text.replace(/\.+$/, '');

/**
 * The part of the last line for suites NOT COVERED for low disk: the space and floor npm test printed, the dry run, and
 * the /fechar follow-up, recorded through `fechar.exec` when its script exists, else printed as the command to run.
 */
function diskPart({commit, root, suites, skips, machine, fechar}) {
  const volumes = [...new Set(skips.map(skip => `${skip.free} free on the volume of ${skip.path}`))];
  const floor = skips[0]?.floor;
  const where = volumes.length ? ` (${volumes.join(', ')}; browser suites need ${floor})` : '';
  let part = `npm test left NOT COVERED for low disk: ${suites.join(', ')}${where}. Free some space, then run npm run test:browser.`;
  const sweep = dryRunLine(machine);
  if (sweep) part += ` Disk sweep dry run: ${noPeriod(sweep)}.`;
  const short = skips.length ? ` (${skips[0].free} free, floor ${floor})` : '';
  const text = `se-dev-kit gate ${commit}: npm test left ${suites.join(', ')} NOT COVERED for low disk${short}; free some space, then run npm run test:browser in ${root} (commit ${commit}).`;
  const command = `python3 ${shownPath(fechar.script)} --nova ${shellQuote(text)}`;
  let follow;
  if (!existsSync(fechar.script)) follow = ` For /fechar, run: ${command}`;
  else {
    const {code, stdout, stderr} = fechar.exec('python3', [fechar.script, '--nova', text]);
    if (code === 0) follow = ` Recorded for /fechar: ${noPeriod(firstLine(stdout))}.`;
    else {
      const why = firstLine(stderr);
      follow = ` Could not record it for /fechar (${code === 'timeout' ? 'timeout' : `exit ${code}`}${why ? `: ${why}` : ''}); run: ${command}`;
    }
  }
  return {part, follow};
}

/** Removes, directly in the folder, only the *.log files and summary.txt an earlier run of the same commit left. */
async function clearEarlierRun(directory) {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    if (entry.isFile() && (entry.name.endsWith('.log') || entry.name === 'summary.txt')) await unlink(join(directory, entry.name));
  }
}

/**
 * The gate: refuses a dirty tree, then runs each step in turn through `run`, stopping at the first that fails or after
 * which HEAD or the tree changed. Returns the exit code; prints progress, the summary and the last line through `log`.
 */
export async function runGate({root = ROOT, run = runStep, log = console.log, error = console.error, stopped = () => stopSignal, awake = () => {}, machineCheck = askMachineCheck, fechar = {script: DEFAULT_FECHAR, exec: execChild}} = {}) {
  const {commit, dirty} = gitState(root);
  if (dirty.length) {
    error(`gate ${commit} refused: the tree is not clean, and the gate runs on the branch's last commit, so commit first.\n${dirty.map(line => `  ${line}`).join('\n')}`);
    return EXIT.usage;
  }
  let base; let plans;
  try {
    base = gateBase({root});
    plans = changedPlans({root, base});
  } catch (caught) {
    if (!(caught instanceof UsageError)) throw caught;
    error(`gate ${commit} refused: ${caught.message}`);
    return EXIT.usage;
  }
  awake();
  const steps = gateSteps({root, plans});
  const directory = join(root, '.cache', 'gate', commit);
  await mkdir(directory, {recursive: true});
  await clearEarlierRun(directory);
  const results = [];
  let failed;
  for (const step of steps) {
    const logPath = join(directory, step.log);
    const shown = relative(root, logPath);
    if (failed) {results.push({step, status: 'not run', shown: ''}); continue;}
    log(`${clock()} gate ${commit} · ${step.name} …`);
    const started = Date.now();
    const {code, output} = await run(step, {root, logPath});
    const result = {step, status: code === 0 ? 'passed' : 'failed', took: seconds(Date.now() - started), shown, extra: [], below: []};
    if (step.name === 'npm test') {
      result.below = notCoveredLines(output);
      result.diskSkips = diskSkips(output);
      // Asked at the drop: on 2026-12-01 the disk was back above the floor after the build, and the check had no dry run.
      if (code === 0 && result.below.some(isDiskLine)) result.machine = machineCheck();
      const logs = [...output.matchAll(/^Logs: (.+\/)$/gm)].at(-1);
      if (logs) result.extra.push(`Logs: ${logs[1]}`);
    }
    if (step.plan) {
      const killed = [...output.matchAll(/^\d+ of \d+ mutation\(s\) killed\.$/gm)].at(-1);
      if (killed) result.extra.push(killed[0]);
    }
    const signal = stopped();
    if (result.status === 'passed' && signal) {result.status = 'failed'; result.extra.push(`stopped by ${signal}`);}
    if (result.status === 'passed') {
      const now = gitState(root);
      if (now.commit !== commit || now.dirty.length) {result.status = 'failed'; result.extra.push('the tree changed during the gate');}
    }
    results.push(result);
    if (result.status === 'failed') failed = result;
  }
  const width = Math.max(...results.map(result => result.step.name.length), 'mutation plans'.length);
  const summary = [];
  for (const result of results) {
    summary.push([result.step.name.padEnd(width), result.status.padEnd(8), (result.took ?? '').padEnd(8), result.shown, ...(result.extra ?? [])].join(' ').trimEnd());
    for (const line of result.below ?? []) summary.push(`  ${line}`);
  }
  if (!plans.length) summary.push(`${'mutation plans'.padEnd(width)} none     no tests/**/*.mutations.json added or changed against ${base.name} (${base.short})`);
  const npmTest = results.find(result => result.step.name === 'npm test');
  const below = npmTest?.below ?? [];
  const disk = notCoveredSuites(below.filter(isDiskLine));
  const uncovered = notCoveredSuites(below.filter(line => !isDiskLine(line))).filter(suite => !disk.includes(suite));
  const tests = notCoveredTestLines(below).length;
  // A skipped test names its own step; npm run test:browser is the suites' step.
  const skippedTests = `skipped ${tests} test(s) NOT COVERED, listed under it with what to run: do what each says, or name it in the question.`;
  const alsoTests = tests ? ` npm test also ${skippedTests}` : '';
  let last; let code;
  const again = `Run npm run test:browser again, or name them in the question.`;
  if (failed) {last = `gate ${commit} FAILED at ${failed.step.name}: ${failed.shown}`; code = EXIT.failed;}
  else if (disk.length) {
    const {part, follow} = diskPart({commit, root, suites: disk, skips: (npmTest?.diskSkips ?? []).filter(skip => disk.includes(skip.suite)), machine: npmTest?.machine, fechar});
    last = `gate ${commit} passed, but ${part}${uncovered.length ? ` npm test also left NOT COVERED: ${uncovered.join(', ')}. ${again}` : ''}${alsoTests}${follow}`;
    code = EXIT.notCovered;
  }
  else if (uncovered.length) {last = `gate ${commit} passed, but npm test left NOT COVERED: ${uncovered.join(', ')}. ${again}${alsoTests}`; code = EXIT.notCovered;}
  else if (tests) {last = `gate ${commit} passed, but npm test ${skippedTests}`; code = EXIT.notCovered;}
  else {last = `gate ${commit} passed: ${steps.length} step(s).`; code = EXIT.passed;}
  summary.push(last);
  await writeFile(join(directory, 'summary.txt'), `${summary.join('\n')}\n`);
  log('');
  for (const line of summary) log(line);
  return code;
}

/** What the gate would do, without running or writing anything. */
export function dryRun({root = ROOT, log = console.log} = {}) {
  const {commit, dirty} = gitState(root);
  const base = gateBase({root});
  const plans = changedPlans({root, base});
  const steps = gateSteps({root, plans});
  const width = Math.max(...steps.map(step => step.name.length));
  log(`gate ${commit} (dry run: nothing runs, nothing is written)`);
  log(`Logs would go to ${relative(root, join(root, '.cache', 'gate', commit))}/`);
  log(`Base: ${base.name} (${base.short})`);
  steps.forEach((step, index) => log(`  ${index + 1}. ${step.name.padEnd(width)}  ${[step.command, ...step.args].join(' ')}`));
  log(plans.length ? `Mutation plans added or changed against ${base.name}: ${plans.join(', ')}` : `Mutation plans: none added or changed against ${base.name}.`);
  if (dirty.length) log(`The tree is not clean, so the real run would refuse (exit 2): commit first.\n${dirty.map(line => `  ${line}`).join('\n')}`);
  return EXIT.passed;
}

/** Keeps a gate left running on battery from sleeping, by PID (caffeinate -w), never wrapping a command. */
function stayAwake() {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/caffeinate')) return;
  try {spawn('/usr/bin/caffeinate', ['-ims', '-w', String(process.pid)], {detached: true, stdio: 'ignore'}).unref();} catch { /* the gate runs anyway */ }
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {console.log(HELP); return;}
    if (options.dryRun) {process.exitCode = dryRun(); return;}
    forwardSignals();
    process.exitCode = await runGate({awake: stayAwake});
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : error instanceof Error ? error.stack : String(error));
    process.exitCode = EXIT.usage;
  }
}

if (isEntryPoint(import.meta.url)) await main();
