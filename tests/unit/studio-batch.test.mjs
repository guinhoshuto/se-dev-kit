import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {googleFontWidget} from '../fixtures/google-font-widget.mjs';
import {eventually, underLoad, withinLoad} from './load.mjs';
import {prepareBatch} from '../../skills/se-widget-studio/scripts/studio-batch.mjs';
import {readStudioBuild} from '../../skills/se-widget-studio/scripts/studio-build.mjs';

const fixture = resolve('tests/fixtures/private-studio-fault.mjs');
const batch = new URL('../../skills/se-widget-studio/scripts/studio-batch.mjs', import.meta.url).href;

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sws-batch-test-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const temporary = join(root, 'tmp');
  const widget = join(root, 'widget');
  await mkdir(temporary);
  await mkdir(widget);
  const catalog = await googleFontWidget(widget);
  const plan = join(root, 'plan.json');
  const output = [{kind: 'test', selection: 'all', outputDir: 'out/a'}, {kind: 'render', selection: 'scene:hero', outputDir: 'out/b'}];
  const write = (jobs = output, source = {widgetRoot: 'widget', catalog: 'widget/catalog.json'}) => writeFile(plan, JSON.stringify({import: source, jobs}));
  const slot = join(root, 'slot');
  const events = join(root, 'events');
  await write();
  return {root, temporary, widget, catalog, plan, output, slot, events, write};
}

function start(t, paths, mode, {script, machineCheck} = {}) {
  const {temporary, slot, events, plan} = paths;
  const env = {...process.env, TMPDIR: temporary, RENDER_SLOT_DIR: slot, RENDER_SLOT_CHECK: '/usr/bin/true',
    MACHINE_CHECK: machineCheck ?? join(temporary, 'no-machine-check'), SE_WIDGET_STUDIO_MACHINE_POLL_MS: '20000',
    SWS_BATCH_TEST_EVENTS: events, SWS_BATCH_TEST_MODE: mode};
  for (const name of ['RENDER_SLOT_HELD', 'RENDER_SLOT_SINCE', 'RENDER_SLOT_CEDE']) delete env[name];
  const args = script ? [script, '--plan', plan] : ['--input-type=module', '-e', `import {runStudioBatch} from ${JSON.stringify(batch)};
    process.exitCode = await runStudioBatch(process.argv[1], {serverScript: process.argv[2]});`, plan, fixture];
  const child = spawn(process.execPath, args, {env, stdio: ['ignore', 'pipe', 'pipe']});
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {stdout += chunk;});
  child.stderr.setEncoding('utf8').on('data', chunk => {stderr += chunk;});
  const ended = new Promise(done => child.once('close', (code, signal) => done({code, signal, stdout, stderr})));
  t.after(async () => {child.kill('SIGTERM'); await ended;});
  return {child, ended, stderr: () => stderr};
}

async function history(slot) {
  const directory = `${slot}.historico`;
  const files = await readdir(directory);
  const lines = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).join('\n');
  return lines.trim().split('\n').map(line => JSON.parse(line)).map(item => item.evento);
}

function gone(pid) {
  assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
}

async function noSlot(paths) {
  for (const name of [paths.slot, `${paths.slot}.queue`, `${paths.slot}.historico`, paths.events]) {
    await assert.rejects(lstat(name), {code: 'ENOENT'});
  }
}

test('a stale Next build is rejected before asking for the slot even if the engine metadata agrees', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const checkout = join(paths.root, 'checkout');
  const entryDir = join(checkout, 'skills/se-widget-studio/scripts');
  const dist = join(checkout, 'dist');
  const nextId = join(checkout, '.next/BUILD_ID');
  const nextCli = join(checkout, 'node_modules/next/dist/bin/next');
  const buildScript = join(checkout, 'scripts/build-studio.mjs');
  await mkdir(entryDir, {recursive: true});
  await mkdir(join(dist, 'shared'), {recursive: true});
  await mkdir(join(checkout, '.next'));
  await mkdir(join(checkout, 'scripts'));
  await mkdir(join(nextCli, '..'), {recursive: true});
  await writeFile(join(checkout, 'package.json'), '{"type":"module"}');
  await cp(resolve('scripts/build-studio.mjs'), buildScript);
  for (const path of ['studio-batch.mjs', 'studio-build.mjs', 'studio-client.mjs']) {
    await cp(resolve('skills/se-widget-studio/scripts', path), join(entryDir, path));
  }
  for (const path of ['shared/node-support.js', 'shared/errors.js', 'build-info.json']) {
    await cp(resolve('dist', path), join(dist, path));
  }
  const script = join(entryDir, 'studio-batch.mjs');
  const engine = join(dist, 'engine.js');
  await writeFile(nextCli, `
    const fs = require('node:fs');
    const [command, bundler, mode] = process.argv.slice(2);
    if (command !== 'build' || bundler !== '--webpack') process.exit(2);
    if (mode === '--help') process.exit(0);
    fs.writeFileSync('.next/BUILD_ID', mode);
    if (mode === 'failed-build') process.exit(5);
    if (mode === 'concurrent-engine') fs.writeFileSync('dist/engine.js', 'export const generation = 3;');
  `);
  const build = mode => spawnSync(process.execPath, [buildScript, mode], {encoding: 'utf8'});
  await writeFile(nextId, 'pre-batch-next-id');
  await writeFile(engine, 'export const generation = 1;');
  const rejected = async () => {
    const result = await start(t, paths, undefined, {script}).ended;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /same complete build.*npm run build/);
    await noSlot(paths);
  };
  await rejected(); // A pre-batch app has a BUILD_ID and no complete-build marker.
  const completed = build('--profile');
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal((await readStudioBuild(checkout)).nextBuildId, '--profile');
  await writeFile(engine, 'export const generation = 1;');
  await readStudioBuild(checkout); // Rebuilding the same files leaves the marker valid.
  await writeFile(engine, 'export const generation = 2;');
  await rejected(); // A newer engine can have identical version, commit and dirty metadata.
  assert.equal(build('--help').status, 0);
  await rejected(); // A successful invocation without a Next build cannot bless newer engine bytes.
  await writeFile(engine, 'export const generation = 1;');
  assert.equal(build('failed-build').status, 5);
  await rejected(); // Next left a new BUILD_ID but reported a failed build.
  const concurrent = build('concurrent-engine');
  assert.equal(concurrent.status, 1, concurrent.stderr);
  assert.match(concurrent.stderr, /engine changed while Next\.js was building/);
  await rejected();
});

test('invalid import snapshots fail before asking for the slot', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const source = {widgetRoot: 'widget', catalog: 'widget/catalog.json'};
  const catalogFile = join(paths.widget, 'catalog.json');
  for (const [name, catalog, problem] of [
    ['x'.repeat(101), paths.catalog, /name:.*at most 100/],
    ['Widget', {...paths.catalog, widget: {viewport: {width: 0, height: 64}}}, /widget\.viewport\.width/],
    ['Widget', {...paths.catalog, scenes: [{...paths.catalog.scenes[0], theme: 'missing'}]}, /Unknown theme: missing/]
  ]) {
    await paths.write(paths.output, {...source, name});
    await writeFile(catalogFile, JSON.stringify(catalog));
    const result = await start(t, paths, 'startup').ended;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, problem);
    await noSlot(paths);
  }
});

test('batch rejects unknown and retired sample references before asking for the slot', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  for (const [avatar, problem] of [
    ['sws-sample:mistyped-reference', /Unknown sample media reference.*mistyped-reference/],
    ['sws-sample:gallery/neon-city.jpg', /neon-city\.jpg \(retired on/]
  ]) {
    await writeFile(join(paths.widget, 'catalog.json'), JSON.stringify({...paths.catalog, channel: {username: 'streamer', avatar}}));
    const result = await start(t, paths, 'startup').ended;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, problem);
    await noSlot(paths);
  }
});

test('batch preflights local uploads and the final replacement before asking for the slot', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const file = join(paths.widget, 'local.txt');
  const local = {path: 'media/local.txt', file: 'local.txt'};
  const catalog = assets => writeFile(join(paths.widget, 'catalog.json'), JSON.stringify({...paths.catalog, assets: [...assets, local]}));
  const reject = async problem => {
    const result = await start(t, paths, 'startup').ended;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, problem);
    await noSlot(paths);
  };
  await writeFile(file, Buffer.alloc(4_000_001));
  await catalog([]);
  await reject(/Local upload exceeds/);
  await writeFile(file, 'local');
  const hosted = Array.from({length: 256}, (_, index) => ({path: `media/other-${index}.txt`, content: 'fixture'}));
  await catalog(hosted);
  await reject(/assets:.*256/);
  await catalog(hosted.slice(1));
  await prepareBatch(paths.plan);

  // The initial POST fits in both cases. Only the UUID-backed PUT crosses the byte limit.
  const large = {path: 'media/large.txt', content: 'é'};
  await catalog([large]);
  const {prepared: {snapshot}} = await prepareBatch(paths.plan);
  snapshot.assets.push({path: local.path, contentType: 'text/plain', uploadId: '00000000-0000-0000-0000-000000000000'});
  large.content += 'x'.repeat(4_000_000 - Buffer.byteLength(JSON.stringify(snapshot)));
  await catalog([large]);
  await prepareBatch(paths.plan);
  large.content += 'x';
  await catalog([large]);
  await reject(/Project snapshot exceeds/);
});

test('batch preflights all jobs and distinct fresh paths before asking for the slot', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const {root, plan, output, write, slot} = paths;
  assert.deepEqual((await prepareBatch(plan)).jobs.map(job => job.outputDir), output.map(job => join(root, job.outputDir)));
  await write([output[0], {...output[1], outputDir: './out/a'}]);
  await assert.rejects(prepareBatch(plan), /distinct/);
  const invalid = await start(t, paths, 'startup').ended;
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /distinct/);
  await assert.rejects(lstat(slot), {code: 'ENOENT'});
  await assert.rejects(lstat(paths.events), {code: 'ENOENT'});
  await write([output[0], {...output[1], outputDir: 'out/a/nested'}]);
  await assert.rejects(prepareBatch(plan), /cannot contain/);
  await mkdir(join(root, 'out'));
  await mkdir(join(root, 'out/b'));
  await write();
  await assert.rejects(prepareBatch(plan), /already exists/);
  await symlink(join(root, 'out'), join(root, 'alias'));
  await write([output[0], {...output[1], outputDir: 'alias/a'}]);
  await assert.rejects(prepareBatch(plan), /distinct/);
  await write([{...output[0], selection: 'missing'}]);
  await assert.rejects(prepareBatch(plan), /missing from the import catalog/);
});

test('startup failure stops only the private process and empties its temporary directory', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const result = await start(t, paths, 'startup').ended;
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /Startup: Private Studio could not load its app build/);
  const events = await readFile(paths.events, 'utf8');
  gone(Number(events.trim().split(' ')[1]));
  assert.deepEqual(await history(paths.slot), ['toma', 'solta']);
  assert.deepEqual(await readdir(paths.temporary), []);
});

test('a signal during an ambiguous submission drains the detached worker before releasing the slot', {timeout: underLoad(25_000)}, async t => {
  const paths = await setup(t);
  const controller = start(t, paths, 'post-in-flight');
  await eventually(async () => assert.match(await readFile(paths.events, 'utf8'), /post accepted/), 'accepted POST', 12_000);
  controller.child.kill('SIGTERM');
  assert.deepEqual(await history(paths.slot), ['toma'], 'the slot stays held while the submitted job runs');
  const result = await controller.ended;
  assert.equal(result.code, 143, result.stderr);
  assert.match(result.stderr, /Job 1 \(test all\):/);
  assert.match(result.stderr, /Private batch records were kept/);
  const events = await readFile(paths.events, 'utf8');
  assert.equal(events.match(/post accepted/g)?.length, 1);
  assert.match(events, /post response aborted/);
  assert.match(events, /worker finished/);
  gone(Number(/^server (\d+)/.exec(events)[1]));
  assert.deepEqual(await history(paths.slot), ['toma', 'solta']);
  const [directory] = await readdir(paths.temporary);
  const access = await lstat(join(paths.temporary, directory, 'access.json'));
  assert.equal(access.mode & 0o777, 0o600);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-fixture-key-do-not-print|#key=/);
  await assert.rejects(lstat(join(paths.root, 'out/b')), {code: 'ENOENT'});
});

test('a signal during the active jobs probe aborts the probe without sending a job', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const controller = start(t, paths, 'active-jobs');
  await eventually(async () => assert.match(await readFile(paths.events, 'utf8'), /active-jobs started/), 'active jobs probe', 12_000);
  controller.child.kill('SIGTERM');
  const result = await controller.ended;
  assert.equal(result.code, 143, result.stderr);
  assert.match(result.stderr, /Job 1 \(test all\): Batch interrupted by SIGTERM/);
  const events = await readFile(paths.events, 'utf8');
  assert.match(events, /active-jobs aborted/);
  assert.doesNotMatch(events, /active-jobs answered|post accepted/);
  assert.deepEqual(await history(paths.slot), ['toma', 'solta']);
});

test('a signal ends the client machine wait without sending a job', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const machineCheck = join(paths.root, 'busy.py');
  await writeFile(machineCheck, 'print(\'{"livre":false,"reasons":["synthetic machine busy"]}\')\n');
  const controller = start(t, paths, 'ambiguous', {machineCheck});
  await eventually(() => assert.match(controller.stderr(), /Waiting for the machine before submitting: synthetic machine busy/), 'client machine wait', 12_000);
  controller.child.kill('SIGTERM');
  const result = await withinLoad(controller.ended, 'machine wait aborted', 5_000);
  assert.equal(result.code, 143, result.stderr);
  assert.doesNotMatch(await readFile(paths.events, 'utf8'), /post accepted/);
  assert.deepEqual(await history(paths.slot), ['toma', 'solta']);
});

test('an ambiguous job submission without a signal is never resent', {timeout: underLoad(20_000)}, async t => {
  const paths = await setup(t);
  const result = await start(t, paths, 'ambiguous').ended;
  assert.equal(result.code, 1, result.stderr);
  const events = await readFile(paths.events, 'utf8');
  assert.equal(events.match(/post accepted/g)?.length, 1);
  assert.match(events, /worker finished/);
  assert.deepEqual(await history(paths.slot), ['toma', 'solta']);
});
