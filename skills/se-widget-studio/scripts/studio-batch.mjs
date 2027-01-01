#!/usr/bin/env node
import {execFile, fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {constants, tmpdir} from 'node:os';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {deserialize, serialize} from 'node:v8';
import {checkLocalSamples, importPreparedWidget, prepareWidgetImport, runJob, studioFetch, validateJobSelection, withUploads} from './studio-client.mjs';
import {readStudioBuild} from './studio-build.mjs';

const CHECKOUT = resolve(import.meta.dirname, '../../..');
const ENTRY = import.meta.filename;
const SERVER = join(CHECKOUT, 'scripts/studio-batch-server.mjs');
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const exec = promisify(execFile);
const STARTUP_MS = 30_000;
const MISSING_BUILD = 'The Studio build is missing. Run npm run build on Node 24 in this checkout first.';
const STALE_BUILD = 'The Studio app and engine must come from the same complete build. Run npm run build on Node 24 in this checkout first.';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function objectWithKeys(value, keys, label) {
  check(value && typeof value === 'object' && !Array.isArray(value), `${label} must be an object.`);
  check(Object.keys(value).every(key => keys.includes(key)), `${label} contains an unknown key.`);
}

function nonempty(value) {return typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');}

async function newDestination(path, label) {
  let info;
  try {info = await lstat(path);} catch (error) {if (error.code !== 'ENOENT') throw error;}
  check(!info, `${label} already exists. Select a new output directory.`);
  const suffix = [basename(path)];
  let parent = dirname(path);
  for (;;) {
    let ancestor;
    try {
      ancestor = await lstat(parent);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (ancestor) {
      const canonical = await realpath(parent);
      check((await lstat(canonical)).isDirectory(), `${label} must have a directory as its parent.`);
      return join(canonical, ...suffix);
    }
    suffix.unshift(basename(parent));
    parent = dirname(parent);
  }
}

function within(parent, child) {
  const path = relative(parent, child);
  return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function selections(snapshot, job) {
  if (job.kind === 'test') return job.selection === 'all' || snapshot.scenarios?.some(item => item?.id === job.selection);
  const scene = job.selection.replace(/^(?:scene:|video:)/u, '');
  return snapshot.recipes?.some(item => item?.id === job.selection) || snapshot.scenes?.some(item => item?.id === scene);
}

/** Local reads and all plan validation run before the render slot queue is touched. */
export async function prepareBatch(planPath) {
  const path = resolve(planPath);
  const info = await lstat(path);
  check(info.isFile() && info.size <= 1_000_000, 'Batch plan must be a regular JSON file of at most 1 MB.');
  let plan;
  try {plan = JSON.parse(await readFile(path, 'utf8'));} catch {throw new Error('Batch plan is not valid JSON.');}
  objectWithKeys(plan, ['import', 'jobs'], 'Batch plan');
  objectWithKeys(plan.import, ['widgetRoot', 'config', 'catalog', 'name', 'recipes'], 'Import');
  const source = plan.import;
  for (const name of ['widgetRoot', 'config', 'catalog', 'name']) {
    check(source[name] === undefined || nonempty(source[name]), `Import ${name} must be a nonempty string.`);
  }
  check(Boolean(source.widgetRoot) !== Boolean(source.config), 'Import needs exactly one of widgetRoot or config.');
  if (source.recipes !== undefined) check(Array.isArray(source.recipes) && source.recipes.length > 0 && source.recipes.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id)), 'Import recipes must be a list of catalog IDs.');
  check(Array.isArray(plan.jobs) && plan.jobs.length > 0, 'Batch plan needs at least one job.');
  const jobs = [];
  for (const [index, job] of plan.jobs.entries()) {
    const label = `Job ${index + 1}`;
    objectWithKeys(job, ['kind', 'selection', 'outputDir'], label);
    try {validateJobSelection(job.kind, job.selection);} catch (error) {throw new Error(`${label}: ${error.message}`);}
    check(nonempty(job.outputDir), `${label} needs an outputDir.`);
    const output = await newDestination(resolve(dirname(path), job.outputDir), `${label} output`);
    // macOS volumes are usually case-insensitive, and may use decomposed Unicode file names.
    const comparable = value => process.platform === 'darwin' ? value.normalize('NFD').toLowerCase() : value;
    check(jobs.every(previous => !within(comparable(previous.outputDir), comparable(output)) && !within(comparable(output), comparable(previous.outputDir))), 'Job output directories must be distinct and cannot contain one another.');
    jobs.push({...job, outputDir: output});
  }
  const flags = {};
  for (const [key, flag] of [['widgetRoot', '--widget-root'], ['config', '--config'], ['catalog', '--catalog']]) {
    if (source[key]) flags[flag] = resolve(dirname(path), source[key]);
  }
  if (source.name) flags['--name'] = source.name;
  if (source.recipes) flags['--recipes'] = source.recipes.join(',');
  const prepared = await prepareWidgetImport(flags);
  const {parseSnapshot, MAX_REQUEST_BYTES} = await import('../../../dist/studio-schema.js').catch(() => {throw new Error(MISSING_BUILD);});
  // Validate the same JSON shape the API receives, with the private server's local limits.
  function validateRequest(snapshot) {
    const json = JSON.stringify(snapshot);
    check(Buffer.byteLength(json) <= MAX_REQUEST_BYTES, 'Project snapshot exceeds the Studio request size limit.');
    parseSnapshot(JSON.parse(json), {hosted: false});
  }
  validateRequest(prepared.snapshot);
  await checkLocalSamples(prepared.snapshot);
  if (prepared.localAssets.length) {
    // The local upload route reserves one UUID per file. Include its exact wire size in the final PUT.
    const uploads = prepared.localAssets.map(({path, contentType, bytes}) => {
      check(bytes.length <= MAX_REQUEST_BYTES, `Local upload exceeds the Studio request size limit: ${path}`);
      return {path, contentType, uploadId: '00000000-0000-0000-0000-000000000000'};
    });
    validateRequest(withUploads(prepared.snapshot, uploads));
  }
  for (const [index, job] of jobs.entries()) check(selections(prepared.snapshot, job), `Job ${index + 1} selects an item missing from the import catalog.`);
  return {prepared, jobs};
}

async function buildForBatch(serverScript) {
  let info;
  try {
    info = JSON.parse(await readFile(join(CHECKOUT, 'dist/build-info.json'), 'utf8'));
  } catch {throw new Error(MISSING_BUILD);}
  const identity = serverScript === SERVER
    ? await readStudioBuild(CHECKOUT).catch(() => {throw new Error(STALE_BUILD);})
    : undefined;
  return {...info, identity};
}

/** Runs the same entry under the shared slot runtime and passes the validated import privately. */
export async function runStudioBatch(planPath, {serverScript = SERVER, fontStore = join(CHECKOUT, '.studio-data')} = {}) {
  const {assertSupportedNode} = await import('../../../dist/shared/node-support.js').catch(() => {throw new Error(MISSING_BUILD);});
  assertSupportedNode(false);
  const build = await buildForBatch(serverScript);
  const batch = await prepareBatch(planPath);
  const {runCommand} = await import('../../../dist/shared/render-slot.js');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sws-batch-')));
  const launch = join(directory, 'launch.bin');
  const data = join(directory, 'data');
  const workers = join(directory, 'workers');
  let status;
  try {
    await mkdir(data, {mode: 0o700});
    await mkdir(workers, {mode: 0o700});
    await writeFile(launch, serialize({...batch, build, serverScript, fontStore}), {flag: 'wx', mode: 0o600});
    status = await runCommand([process.execPath, ENTRY, '--execute-private', launch]);
    return status;
  } finally {
    await rm(launch, {force: true});
    if (status === 0 || !(await lstat(join(directory, 'batch.json')).catch(() => undefined))) {
      await rm(directory, {recursive: true, force: true});
    } else {
      process.stderr.write(`Private batch records were kept at ${directory}. Inspect the recorded project and job before submitting anything again.\n`);
    }
  }
}

function ownServer(script, env) {
  // The slot wrapper forwards signals to the coordinator's process group. Keep the server out of
  // that group so the coordinator can drain it over IPC instead of killing its detached workers.
  const child = fork(script, [], {cwd: CHECKOUT, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true});
  let closed = false;
  const ended = new Promise(resolve => {
    child.once('close', (code, signal) => {closed = true; resolve({code, signal});});
  });
  let timeout;
  const ready = new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Private Studio startup timed out.')), STARTUP_MS);
    child.once('error', () => reject(new Error('Private Studio could not start.')));
    child.on('message', message => {
      if (message?.type === 'startup-error') reject(new Error('Private Studio could not load its app build.'));
      if (message?.type === 'ready' && Number.isInteger(message.port) && message.port > 0 && message.port <= 65535 && message.port !== 4310) {
        resolve(`http://127.0.0.1:${message.port}`);
      }
    });
    ended.then(() => reject(new Error('Private Studio stopped before it was ready.')));
  });
  return {
    child,
    ready: ready.finally(() => clearTimeout(timeout)),
    async stop({used}) {
      if (child.connected) child.send({type: 'drain'}, () => {});
      if (!used) {
        // No import or job request could have reached this child. A stuck startup can be killed.
        const timeout = setTimeout(() => {if (!closed) child.kill('SIGKILL');}, 5_000);
        try {return await ended;} finally {clearTimeout(timeout);}
      }
      return ended;
    }
  };
}

async function stillRendering(workers) {
  const {stdout} = await exec('ps', ['-ww', '-ax', '-o', 'stat=,command='], {timeout: 15_000, maxBuffer: 16 * 1024 * 1024});
  return stdout.split('\n').some(line => !line.trimStart().startsWith('Z') && line.includes(`${workers}${sep}`));
}

async function waitForDetachedWorkers(workers) {
  let reported = false;
  for (;;) {
    // Workers and their browser profiles use the private TMPDIR. This also covers a server that
    // crashed before it could acknowledge a POST or drain its registered promises.
    if (!(await stillRendering(workers).catch(() => true))) return;
    if (!reported) process.stderr.write('Waiting for private Studio workers to stop before releasing the render slot.\n');
    reported = true;
    await sleep(500);
  }
}

async function executePrivate(launch) {
  const directory = dirname(launch);
  const info = await lstat(launch);
  const {renderSlotHolder} = await import('../../../dist/shared/render-slot.js');
  const owner = renderSlotHolder()?.owner?.pid;
  check(basename(directory).startsWith('sws-batch-') && basename(launch) === 'launch.bin' && info.isFile() && (info.mode & 0o077) === 0
    && owner && Number(process.env.RENDER_SLOT_HELD) === owner, 'Private batch execution needs its prepared file and a live inherited render slot.');
  const {prepared, jobs, build, serverScript, fontStore} = deserialize(await readFile(launch));
  if (serverScript === SERVER) {
    const {identity} = await buildForBatch(serverScript);
    check(identity.nextGeneration === build.identity?.nextGeneration && identity.nextBuildId === build.identity?.nextBuildId && identity.engineDigest === build.identity?.engineDigest, STALE_BUILD);
  }
  const access = join(directory, 'access.json');
  const workers = join(directory, 'workers');
  const journal = join(directory, 'batch.json');
  const createKey = randomBytes(24).toString('hex');
  const env = {...process.env, NODE_ENV: 'production', TMPDIR: workers, TMP: workers, TEMP: workers, STUDIO_STORAGE: 'local',
    STUDIO_EXECUTION: 'local', STUDIO_DATA_DIR: join(directory, 'data'), STUDIO_BATCH_FONT_DIR: fontStore,
    STUDIO_CREATE_KEY: createKey, NEXT_TELEMETRY_DISABLED: '1'};
  check(!env.VERCEL, 'Private Studio batches run only outside Vercel.');
  // Next loads .env files for keys that are absent from the process environment.
  delete env.NODE_OPTIONS;
  const cancellation = new AbortController();
  const {signal} = cancellation;
  let interrupted;
  const handlers = Object.fromEntries(SIGNALS.map(name => [name, () => {
    interrupted ??= name;
    cancellation.abort(new Error(`Batch interrupted by ${interrupted}.`));
  }]));
  for (const name of SIGNALS) process.on(name, handlers[name]);
  const server = ownServer(serverScript, env);
  let used = false;
  let problem;
  let step = 'Startup';
  try {
    const origin = await server.ready;
    const response = await studioFetch(new URL('/api/v1/version', origin), {redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])});
    check(response.status === 200, 'Private Studio did not return its build version.');
    const version = await response.json();
    check(version.schemaVersion === 1 && version.version === build.version && version.commit === build.commit && version.dirty === build.dirty,
      "Private Studio version differs from this checkout's engine build. Run npm run build in this checkout.");
    signal.throwIfAborted();
    step = 'Import';
    const record = {origin, pid: server.child.pid, access, stage: 'import'};
    const writeRecord = async () => writeFile(journal, JSON.stringify(record, null, 2), {mode: 0o600});
    await writeRecord();
    signal.throwIfAborted();
    used = true;
    const imported = await importPreparedWidget(prepared, {origin, accessOut: access, createKey, signal});
    record.projectId = imported.projectId;
    await writeRecord();
    check(imported.status === 'ready', `Imported project ${imported.projectId} is ${imported.status}.`);
    for (const [index, job] of jobs.entries()) {
      signal.throwIfAborted();
      step = `Job ${index + 1} (${job.kind} ${job.selection})`;
      Object.assign(record, {stage: 'job', index: index + 1, ...job});
      await writeRecord();
      await runJob({'--access': access, '--kind': job.kind, '--selection': job.selection, '--output-dir': job.outputDir}, {signal});
    }
    signal.throwIfAborted();
  } catch (error) {
    problem = new Error(`${step}: ${error.message}`);
  } finally {
    const ended = await server.stop({used});
    if (used) await waitForDetachedWorkers(workers);
    if (!problem && ended.code !== 0) problem = new Error(`Private Studio exited with ${ended.signal ?? ended.code}.`);
    for (const name of SIGNALS) process.off(name, handlers[name]);
  }
  if (problem) console.error(problem.message);
  if (interrupted) return 128 + constants.signals[interrupted];
  return problem ? 1 : 0;
}

function help() {
  console.log(`Usage: node studio-batch.mjs --plan <batch.json>

Run npm run build in the Studio checkout on Node 24 first. The batch imports one widget into its own
loopback Studio and runs jobs in the order given under one render slot turn. It stops on the first failure.
Paths are relative to the plan file. Each outputDir must be new and distinct. Example batch.json:

{
  "import": {"widgetRoot": "/project/widget", "catalog": "/project/catalog.json"},
  "jobs": [
    {"kind": "test", "selection": "all", "outputDir": "output/test"},
    {"kind": "render", "selection": "scene:hero", "outputDir": "output/hero"}
  ]
}

Use "config": "/project/se-widget-studio.config.mjs" instead of widgetRoot and catalog to use a trusted
local config. With config, "recipes": ["hero"] limits the imported catalog. A failed batch can retain
private access and job records for diagnosis. Keep these files private.`);
}

async function main([flag, path, ...rest]) {
  if (!flag || flag === '--help' || flag === '-h') {help(); return 0;}
  check(path && rest.length === 0 && ['--plan', '--execute-private'].includes(flag), 'Run with --help for a plan example.');
  return flag === '--plan' ? runStudioBatch(path) : executePrivate(resolve(path));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(ENTRY)) {
  main(process.argv.slice(2)).then(status => {process.exitCode = status;}, error => {
    console.error(error instanceof Error ? error.message : 'Private Studio batch failed.');
    process.exitCode = 1;
  });
}
