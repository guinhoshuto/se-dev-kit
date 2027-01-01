#!/usr/bin/env node
/**
 * The whole gate of a session on one issue (AGENTS.md, "A session on one issue", step 2), on the branch's last commit:
 * typecheck, npm test, the build in the render-slot queue, verify:bundle, then each mutation plan the branch adds or
 * changes against origin/main as of the last fetch (the local main without that ref). Each step is a child of its own,
 * with its output in .cache/gate/<commit>/<step>.log; the run stops at the first step that fails.
 *
 *   npm run gate [-- [--resume] [--dry-run] | --help]
 *
 * Every run records each step's result, and npm test's per suite, in .cache/gate/<commit>/state.json, written after
 * each step. With --resume, on the same commit (full sha) and with the same mutation plans, the gate reuses every step
 * and suite recorded passed, runs the rest (npm test only the suites left, through npm run test:suites), and prints a
 * Resume line naming what it reused, from which run, and what it ran now; another commit or other plans run every step.
 *
 * The gate runs no machine check (maquina_livre.py) of its own before a step, and no step has a timeout: npm test's
 * runner waits for that check before each browser suite, and again after a Chrome launch that ran out of its time
 * twice (#46), so nothing goes in front of the gate. The browser suites of npm test, the build and a plan whose tests may
 * start Chrome, render or call ffmpeg wait in the render-slot queue, which moves in the order the waiters came, between two
 * steps of a chain of the harness too; they cede their turn to a product render for up to 120 min, then keep their place
 * (HAR-817). Any other plan waits only for the other light mutations of the machine (mutate.mjs). A hand-written chain that waited on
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
import {mkdir, readdir, rename, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {markdownScope} from './lib/gate-markdown.mjs';
import {isEntryPoint} from './lib/entry-point.mjs';
import {machineCheckScript} from './lib/machine.mjs';
import {cedeEnv} from './lib/slot-turns.mjs';
import {isLight} from './mutate.mjs';
import {SUITES} from './run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const EXIT = {passed: 0, failed: 1, usage: 2, notCovered: 3};
const SLOT = 'dist/shared/render-slot.js';

export class UsageError extends Error {}

const HELP = `Usage: npm run gate [-- [--resume] [--dry-run] | --help]

Markdown alone or with its unit readers and their plans runs only the readers and their mutations.
The comparison can start at a previous successful gate on this branch's first-parent history.
Otherwise the full gate follows.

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
--resume, after a gate that failed on a cause outside the change: on the same commit and with the same mutation plans,
reuses each step and each npm test suite recorded passed in .cache/gate/<commit>/state.json (every run writes it,
after each step), keeps their logs, and runs the rest; npm test runs only the suites left (npm run test:suites -- …).
A Resume line before the last one names what it reused, from which run, and what it ran now. Another commit, other
plans, or no state.json run every step, and the line says why. With --dry-run, it prints the line it would give.
Exit codes: 0 all passed, 1 a step failed, 2 usage or refusal, 3 all passed but npm test left suites or tests NOT COVERED.
When the suites were left NOT COVERED for low disk, the last line says so with the free space and the floor npm test
printed, adds the disk-sweep dry run line of the machine check (asked once, right after npm test), and records the
follow-up for the vault's /fechar (fechar/linhas.py --nova), or prints that command when the script is missing.`;

export function parseArgs(args) {
  const options = {dryRun: false, help: false, resume: false};
  for (const arg of args) {
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--resume') options.resume = true;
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

/**
 * Whether a test of the plan may start Chrome, render or call ffmpeg (isLight in mutate.mjs); a plan that does not parse, or
 * that names a test that is not there, is left to mutate to refuse.
 */
export function planIsHeavy(root, plan) {
  try {
    const value = JSON.parse(readFileSync(resolve(root, plan), 'utf8'));
    const list = Array.isArray(value) ? value : value?.mutations;
    return Array.isArray(list) && list.length > 0 && !isLight(list.map(mutation => mutation.test), root);
  } catch {
    return false;
  }
}

const logName = name => `${name.replace(/^mutate tests\//, 'mutate-').replace(/\.mutations\.json$/, '').replace(/[^\w.-]+/g, '-')}.log`;

/** The steps in their order, each with its command, its arguments and its log file name. */
export function gateSteps({root = ROOT, plans = [], heavy = plan => planIsHeavy(root, plan)} = {}) {
  const steps = [
    {name: 'typecheck', command: 'npm', args: ['run', 'typecheck']},
    {name: 'npm test', command: 'npm', args: ['test']},
    {name: 'build', command: 'node', args: [SLOT, 'run', '--repo', root, '--', 'npm', 'run', 'build']},
    {name: 'verify:bundle', command: 'npm', args: ['run', 'verify:bundle']},
    ...plans.map(plan => {
      const mutate = ['scripts/mutate.mjs', '--plan', plan];
      return {name: `mutate ${plan}`, plan, command: 'node', args: heavy(plan) ? [SLOT, 'run', '--', 'node', ...mutate] : mutate};
    })
  ];
  return steps.map(step => ({...step, log: logName(step.name)}));
}

// Only a completed, covered gate qualifies. The final line distinguishes exit 0 from
// NOT COVERED, and the full SHA protects against stale short-SHA directories.
function greenAncestor(root, base) {
  const history = git(root, ['log', '--first-parent', '--format=%H %h', base.sha + '..HEAD']);
  for (const row of history.trim().split('\n').slice(1)) {
    const [sha, short] = row.split(' ');
    const directory = join(root, '.cache/gate', short);
    if (!existsSync(join(directory, 'summary.txt'))) continue;
    try {
      const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
      const last = readFileSync(join(directory, 'summary.txt'), 'utf8').trimEnd().split('\n').at(-1);
      const steps = Object.values(state.steps);
      if (state.version === STATE_VERSION && state.commit === sha && steps.every(step => step.status === 'passed') &&
          last === `gate ${short} passed: ${steps.length} step(s).`) return {from: sha, label: 'green gate ' + short};
    } catch {continue;}
  }
}

function selectGate(root, base, commit) {
  const plans = changedPlans({root, base});
  const previous = greenAncestor(root, base);
  const comparison = previous ?? {from: git(root, ['merge-base', base.sha, 'HEAD']).trim(), label: base.name};
  const scope = markdownScope({root, git, ...comparison});
  if (!scope) return {plans, steps: gateSteps({root, plans})};
  const {readers, matches, reason} = scope;
  const steps = [];
  if (readers.length) {
    const args = [...(readers.some(path => path.endsWith('.ts')) ? ['--import', 'tsx'] : []),
      '--test', '--test-timeout=120000', '--test-skip-pattern=^\\[browser\\] ', ...readers];
    steps.push({name: 'Markdown readers', command: 'node', args, log: 'readers.log'});
  }
  for (const {plan, selected, total} of matches) {
    const partial = selected.length !== total;
    const name = 'mutate ' + plan + (partial ? ` (${selected.length} of ${total} entries)` : '');
    const log = logName('mutate ' + plan);
    const path = partial ? join('.cache/gate', commit, log.slice(0, -4) + '.json') : plan;
    steps.push({name, plan, command: 'node', args: ['scripts/mutate.mjs', '--plan', path], log,
      ...(partial ? {subset: selected} : {})});
  }
  return {plans: matches.map(match => match.plan), steps, reason, readers, scope: comparison.from};
}

export const STATE_VERSION = 1;
const SUITE_NAMES = Object.keys(SUITES);
// The names are letters and a colon: no character of a regular expression to escape.
const SUITE_ROW = new RegExp(`^(${SUITE_NAMES.join('|')}) +(passed|failed|skipped|not run)(?= |$)`, 'gm');
const stamp = date => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
const listed = plans => (plans.length ? plans.join(', ') : 'none');
const headSha = root => git(root, ['rev-parse', 'HEAD']).trim();

/**
 * Each suite's status in npm test's summary table (the last row of each name), a passed suite with a test skipped NOT
 * COVERED (`NOT COVERED in <suite>: …`) as `partial`, which a resume runs again.
 */
export function suiteResults(output) {
  const found = {};
  for (const [, suite, status] of output.matchAll(SUITE_ROW)) found[suite] = status;
  for (const line of notCoveredTestLines(notCoveredLines(output))) {
    const suite = line.match(/^NOT COVERED in ([a-z][a-z:]*): /)[1];
    if (found[suite] === 'passed') found[suite] = 'partial';
  }
  return found;
}

/**
 * The earlier runs of this commit that a resume continues ({prior}), or why it runs every step ({reason}): no
 * state.json, one that does not parse, another commit (full sha), or other mutation plans. Reads, never writes.
 */
export function priorRun({directory, sha, commit, plans, scope}) {
  const file = join(directory, 'state.json');
  if (!existsSync(file)) return {reason: `no earlier run recorded for ${commit}`};
  let state;
  try {state = JSON.parse(readFileSync(file, 'utf8'));} catch {return {reason: 'state.json could not be read'};}
  if (state?.version !== STATE_VERSION || !Array.isArray(state.runs) || !state.runs.length || !Array.isArray(state.plans) || typeof state.steps !== 'object' || !state.steps) return {reason: 'state.json could not be read'};
  if (state.commit !== sha) return {reason: `the recorded run is for commit ${String(state.commit).slice(0, commit.length)}`};
  if (JSON.stringify(state.plans) !== JSON.stringify(plans)) return {reason: `the mutation plans changed: ${listed(state.plans)} → ${listed(plans)}`};
  if (state.scope !== scope) return {reason: 'the Markdown comparison changed'};
  return {prior: state};
}

/**
 * Each step with what an earlier run lets this one skip: `reused`, the record of a step that passed (npm test only
 * when every suite it recorded passed and it left nothing NOT COVERED); else, for npm test with some suites passed,
 * `kept` (those suites' records) and a step that runs only the suites left, in their order, through test:suites.
 */
export function resumePlan(steps, recorded = {}) {
  return steps.map(step => {
    const record = recorded[step.name];
    if (step.name !== 'npm test') return record?.status === 'passed' ? {step, reused: record} : {step};
    const suites = record?.suites ?? {};
    if (record?.status === 'passed' && !record.below?.length && Object.values(suites).every(suite => suite.status === 'passed')) return {step, reused: record};
    const passed = SUITE_NAMES.filter(name => suites[name]?.status === 'passed');
    const left = SUITE_NAMES.filter(name => !passed.includes(name));
    if (!passed.length || !left.length) return {step};
    return {step: {...step, args: ['run', 'test:suites', '--', ...left], suites: left}, kept: Object.fromEntries(passed.map(name => [name, suites[name]]))};
  });
}

/** The suites of `suites` grouped by the run each passed in, in SUITES order: Map run → names. */
function suitesByRun(suites) {
  const runs = new Map();
  for (const name of SUITE_NAMES) if (suites[name]) runs.set(suites[name].run, [...(runs.get(suites[name].run) ?? []), name]);
  return runs;
}

/**
 * The Resume line: what this run reused, grouped by the run each item passed in (with that run's start), and what it
 * ran now; or nothing reused, with why, and what ran (every step, or the steps up to the one that failed).
 */
export function resumeLine({number, runs = [], reason, entries}) {
  const groups = new Map();
  const add = (run, text) => groups.set(run, [...(groups.get(run) ?? []), text]);
  const ran = [];
  for (const {step, reused, kept, ranNow} of entries) {
    if (reused) {
      if (step.name === 'npm test' && Object.keys(reused.suites ?? {}).length) for (const [run, names] of suitesByRun(reused.suites)) add(run, `npm test [${names.join(', ')}]`);
      else add(reused.run, step.name);
      continue;
    }
    if (kept) for (const [run, names] of suitesByRun(kept)) add(run, `npm test [${names.join(', ')}]`);
    if (ranNow) ran.push(step.suites ? `${step.name} [${step.suites.join(', ')}]` : step.name);
  }
  if (!groups.size) return `Resume (run ${number}): nothing reused (${reason ?? 'no step or suite passed in an earlier run'}); ${ran.length === entries.length ? 'ran every step' : `ran now: ${ran.length ? ran.join(', ') : 'nothing'}`}.`;
  const started = run => runs.find(entry => entry.run === run)?.started ?? 'start unknown';
  const from = [...groups.keys()].sort((a, b) => a - b).map(run => `from run ${run} (${started(run)}): ${groups.get(run).join(', ')}`);
  return `Resume (run ${number}): reused ${from.join('; ')}; ran now: ${ran.length ? ran.join(', ') : 'nothing'}.`;
}

/** The number of the run that follows the recorded ones, 1 without them. */
const nextRun = prior => (prior ? Math.max(...prior.runs.map(entry => entry.run)) + 1 : 1);

/** Writes state.json whole or not at all: a temporary file, then a rename over it. */
async function saveState(directory, state) {
  const file = join(directory, 'state.json');
  await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}

let current;
let stopSignal;

/**
 * Runs one step as a child (no shell), its stdout and stderr to its log; resolves with its exit code and its output's tail.
 * A step that waits in the render slot's queue cedes its turn to a product render, for up to 120 min (HAR-817): asked of dist/
 * as the step starts, since npm test builds it.
 */
export function runStep(step, {root, logPath}) {
  return new Promise(done => {
    const out = createWriteStream(logPath);
    let output = '';
    const env = {...process.env, ...(step.args[0] === SLOT ? cedeEnv(resolve(root, SLOT)) : {})};
    const child = spawn(step.command === 'node' ? process.execPath : step.command, step.args, {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe']});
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

/**
 * Removes, directly in the folder, only the *.log files and summary.txt an earlier run of the same commit left, but the
 * logs in `keep` (those of the steps a resume reuses), and state.json when the run starts afresh.
 */
async function clearEarlierRun(directory, {keep = [], fresh = true} = {}) {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const earlier = entry.isFile() && (entry.name.endsWith('.log') || entry.name === 'summary.txt' || (fresh && entry.name === 'state.json'));
    if (earlier && !keep.includes(entry.name)) await unlink(join(directory, entry.name));
  }
}

/**
 * The gate: refuses a dirty tree, then runs each step in turn through `run`, stopping at the first that fails or after
 * which HEAD or the tree changed. Returns the exit code; prints progress, the summary and the last line through `log`.
 */
export async function runGate({root = ROOT, run = runStep, log = console.log, error = console.error, stopped = () => stopSignal, awake = () => {}, machineCheck = askMachineCheck, fechar = {script: DEFAULT_FECHAR, exec: execChild}, resume = false, date = () => new Date()} = {}) {
  const {commit, dirty} = gitState(root);
  if (dirty.length) {
    error(`gate ${commit} refused: the tree is not clean, and the gate runs on the branch's last commit, so commit first.\n${dirty.map(line => `  ${line}`).join('\n')}`);
    return EXIT.usage;
  }
  let base; let selection;
  try {
    base = gateBase({root});
    selection = selectGate(root, base, commit);
  } catch (caught) {
    if (!(caught instanceof UsageError)) throw caught;
    error(`gate ${commit} refused: ${caught.message}`);
    return EXIT.usage;
  }
  const {plans} = selection;
  awake();
  const directory = join(root, '.cache', 'gate', commit);
  const {prior, reason} = resume ? priorRun({directory, sha: headSha(root), commit, plans, scope: selection.scope}) : {};
  const items = resumePlan(selection.steps, prior?.steps);
  const steps = items.map(item => item.step);
  await mkdir(directory, {recursive: true});
  await clearEarlierRun(directory, {keep: items.filter(item => item.reused).map(item => item.step.log), fresh: !prior});
  const number = nextRun(prior);
  const state = {version: STATE_VERSION, commit: headSha(root), plans, scope: selection.scope, runs: [...(prior?.runs ?? []), {run: number, started: stamp(date())}], steps: {...prior?.steps}};
  await saveState(directory, state);
  const results = [];
  let failed;
  for (const item of items) {
    const {step, reused} = item;
    const logPath = join(directory, step.log);
    const shown = relative(root, logPath);
    // A step that passed on this commit stays passed, also after one that fails now.
    if (reused) {results.push({step, status: 'reused', took: reused.took, shown: reused.log ?? '', extra: [`from run ${reused.run}`, ...(reused.extra ?? [])], below: [], item}); continue;}
    if (failed) {results.push({step, status: 'not run', shown: ''}); continue;}
    log(`${clock()} gate ${commit} · ${step.name} …`);
    if (step.subset) await writeFile(join(root, step.args.at(-1)), JSON.stringify(step.subset));
    const started = Date.now();
    const {code, output} = await run(step, {root, logPath});
    const result = {step, status: code === 0 ? 'passed' : 'failed', took: seconds(Date.now() - started), shown, extra: [], below: [], item};
    if (item.kept) result.extra.push(`reused ${Object.entries(item.kept).map(([name, suite]) => `${name} (run ${suite.run})`).join(', ')}`);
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
    // Checked after npm test also when it failed: its suites are recorded only on the tree the gate started on.
    let held = true;
    if (result.status === 'passed' || step.name === 'npm test') {
      const now = gitState(root);
      if (now.commit !== commit || now.dirty.length) {held = false; result.status = 'failed'; result.extra.push('the tree changed during the gate');}
    }
    const record = {status: result.status, run: number, took: result.took, log: shown, extra: result.extra, below: result.below};
    if (step.name === 'npm test') {
      const logs = output.match(/^Logs: (.+\/)$/gm)?.at(-1)?.slice('Logs: '.length);
      record.suites = {...item.kept};
      if (held) for (const [name, status] of Object.entries(suiteResults(output))) record.suites[name] = {status, run: number, ...(logs ? {logs} : {})};
    }
    state.steps[step.name] = record;
    await saveState(directory, state);
    results.push(result);
    if (result.status === 'failed') failed = result;
  }
  const width = Math.max(...results.map(result => result.step.name.length), 'mutation plans'.length);
  const summary = selection.reason ? [selection.reason, ...selection.readers.map(path => '  ' + path)] : [];
  for (const result of results) {
    summary.push([result.step.name.padEnd(width), result.status.padEnd(8), (result.took ?? '').padEnd(8), result.shown, ...(result.extra ?? [])].join(' ').trimEnd());
    for (const line of result.below ?? []) summary.push(`  ${line}`);
  }
  if (!selection.reason && !plans.length) summary.push(`${'mutation plans'.padEnd(width)} none     no tests/**/*.mutations.json added or changed against ${base.name} (${base.short})`);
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
  if (resume) summary.push(resumeLine({number, runs: state.runs, reason, entries: results.map(result => ({...result.item, step: result.step, ranNow: result.status === 'passed' || result.status === 'failed'}))}));
  summary.push(last);
  await writeFile(join(directory, 'summary.txt'), `${summary.join('\n')}\n`);
  log('');
  for (const line of summary) log(line);
  return code;
}

/** What the gate would do, without running or writing anything. */
export function dryRun({root = ROOT, log = console.log, resume = false} = {}) {
  const {commit, dirty} = gitState(root);
  const base = gateBase({root});
  const selection = selectGate(root, base, commit);
  const {plans} = selection;
  const directory = join(root, '.cache', 'gate', commit);
  const {prior, reason} = resume ? priorRun({directory, sha: headSha(root), commit, plans, scope: selection.scope}) : {};
  const items = resumePlan(selection.steps, prior?.steps);
  const steps = items.map(item => item.step);
  const width = Math.max(...steps.map(step => step.name.length));
  log(`gate ${commit} (dry run: nothing runs, nothing is written)`);
  log(`Logs would go to ${relative(root, join(root, '.cache', 'gate', commit))}/`);
  log(`Base: ${base.name} (${base.short})`);
  if (selection.reason) log(selection.reason);
  items.forEach(({step, reused}, index) => log(`  ${index + 1}. ${step.name.padEnd(width)}  ${reused ? `reused from run ${reused.run}` : [step.command, ...step.args].join(' ')}`));
  if (!selection.reason) log(plans.length ? `Mutation plans added or changed against ${base.name}: ${plans.join(', ')}` : `Mutation plans: none added or changed against ${base.name}.`);
  if (resume) log(`Would print: ${resumeLine({number: nextRun(prior), runs: prior?.runs, reason, entries: items.map(item => ({...item, ranNow: !item.reused}))})}`);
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
    if (options.dryRun) {process.exitCode = dryRun({resume: options.resume}); return;}
    forwardSignals();
    process.exitCode = await runGate({awake: stayAwake, resume: options.resume});
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : error instanceof Error ? error.stack : String(error));
    process.exitCode = EXIT.usage;
  }
}

if (isEntryPoint(import.meta.url)) await main();
