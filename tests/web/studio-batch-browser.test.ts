import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {watch} from 'node:fs';
import {createServer} from 'node:http';
import {lstat, mkdir, readFile, readdir, realpath, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import test from 'node:test';
import {FontMemory, resolveGoogleFont} from '../../lib/fonts';
import {LocalStore} from '../../lib/storage';
import type {PublicTransport} from '../../lib/importer';
import {runStudioBatch} from '../../skills/se-widget-studio/scripts/studio-batch.mjs';
import {FREDOKA, FONT_CSS, FONT_FILE, googleFontWidget} from '../fixtures/google-font-widget.mjs';
import {chromeTimeout} from '../unit/load.mjs';
import {temporaryDirectory} from './temporary';

const exec = promisify(execFile);
const cli = resolve('dist/cli/index.js');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const root = await realpath(await temporaryDirectory('sws-batch-browser-'));
const slot = join(root, 'slot');
Object.assign(process.env, {RENDER_SLOT_DIR: slot, MACHINE_CHECK: join(root, 'no-machine-check')});

async function seedFonts(directory: string) {
  const bytes = await readFile('tests/fixtures/fonts/Unbounded-400.woff2');
  const css = Buffer.from(`@font-face{font-family:Fredoka;font-style:normal;font-weight:400;src:url(${FONT_FILE}) format('woff2')}`);
  const transport: PublicTransport = async ({url}) => {
    assert.ok([FONT_CSS, FONT_FILE].includes(url.href));
    const body = url.href === FONT_CSS ? css : bytes;
    return {status: 200, headers: {'content-type': url.href === FONT_CSS ? 'text/css' : 'font/woff2'}, body: (async function* () {yield body;})(), close() {}};
  };
  const result = await resolveGoogleFont(FONT_CSS, {store: new LocalStore(directory), bucket: 'render', lookup: async () => [{address: '8.8.8.8', family: 4}], transport, memory: new FontMemory()});
  assert.equal(result.status, 'ok');
}

async function checkOutput(directory: string, name: string) {
  const job = JSON.parse(await readFile(join(directory, 'job.json'), 'utf8'));
  assert.equal(job.status, 'completed');
  const artifact = job.artifacts.find((item: {name: string}) => item.name.endsWith(name));
  assert.ok(artifact, name);
  for (const item of job.artifacts) {
    const bytes = await readFile(join(directory, item.file));
    assert.equal(bytes.length, item.bytes);
    assert.equal(sha256(bytes), item.sha256);
  }
  const report = JSON.parse(await readFile(join(directory, artifact.file), 'utf8'));
  assert.deepEqual(report.fonts.served.map((entry: {url: string; status: number}) => [entry.url, entry.status]), [[FONT_CSS, 200], [FONT_FILE, 200]]);
  return job;
}

test('[browser] a private Studio batch serves cached fonts in two verified jobs in one render slot turn', {timeout: chromeTimeout(90_000)}, async t => {
  const original = {...process.env};
  process.env.RENDER_SLOT_CHECK = '/usr/bin/true';
  process.env.SE_WIDGET_STUDIO_JOB_POLL_MS = '100';
  process.env.TMPDIR = root;
  for (const name of ['RENDER_SLOT_HELD', 'RENDER_SLOT_SINCE', 'RENDER_SLOT_CEDE']) delete process.env[name];
  t.after(() => {
    for (const name of ['RENDER_SLOT_DIR', 'RENDER_SLOT_CHECK', 'MACHINE_CHECK', 'TMPDIR', 'SE_WIDGET_STUDIO_JOB_POLL_MS', 'RENDER_SLOT_HELD', 'RENDER_SLOT_SINCE', 'RENDER_SLOT_CEDE']) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });
  const widget = join(root, 'font');
  await mkdir(widget);
  await googleFontWidget(widget, {fields: FREDOKA, html: `<link rel="stylesheet" href="${FONT_CSS}"><main id="ready">Testing fonts</main>`, css: '#ready{font-family:Fredoka,sans-serif}'});
  const plan = join(root, 'plan.json');
  await writeFile(plan, JSON.stringify({import: {widgetRoot: 'font', catalog: 'font/catalog.json'}, jobs: [
    {kind: 'test', selection: 'ready', outputDir: 'test'}, {kind: 'render', selection: 'still', outputDir: 'render'}
  ]}));
  // A different loopback origin should stay responsive throughout the batch.
  const unrelated = createServer((_request, response) => response.end('unrelated'));
  await new Promise<void>(resolve => unrelated.listen(0, '127.0.0.1', resolve));
  t.after(() => {unrelated.closeAllConnections(); return new Promise<void>(resolve => unrelated.close(() => resolve()));});
  const address = unrelated.address();
  assert.ok(address && typeof address === 'object');
  const other = `http://127.0.0.1:${address.port}`;
  process.env.SE_WIDGET_STUDIO_URL = other;
  t.after(() => {
    if (original.SE_WIDGET_STUDIO_URL === undefined) delete process.env.SE_WIDGET_STUDIO_URL;
    else process.env.SE_WIDGET_STUDIO_URL = original.SE_WIDGET_STUDIO_URL;
  });
  const serverScript = process.env.SWS_BATCH_TEST_PRODUCTION === '1' ? undefined : resolve('tests/fixtures/private-studio-routes.mjs');
  const queue = `${slot}.queue`;
  await mkdir(queue);
  const tickets: string[] = [];
  const observer = watch(queue, (_event, name) => {
    if (typeof name === 'string' && /^\d{15}-\d{7}\.json$/.test(name)) tickets.push(name);
  });
  const fontStore = join(root, 'shared');
  await seedFonts(fontStore);
  // Seeding also writes the font request budget under usage/. Batch projects stay private.
  const seeded = await readdir(fontStore);
  assert.ok(seeded.includes('fonts'));
  try {assert.equal(await runStudioBatch(plan, {serverScript, fontStore}), 0);}
  finally {observer.close();}
  assert.deepEqual(await readdir(fontStore), seeded);
  const tested = await checkOutput(join(root, 'test'), 'test-report.json');
  const rendered = await checkOutput(join(root, 'render'), '/manifest.json');
  assert.equal(tested.projectId, rendered.projectId);
  assert.equal(tested.revisionId, rendered.revisionId);
  assert.notEqual(tested.jobId, rendered.jobId);
  assert.equal(tested.origin, rendered.origin);
  assert.match(tested.origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  assert.notEqual(tested.origin, other);
  assert.notEqual(tested.origin, 'http://127.0.0.1:4310');
  await assert.rejects(fetch(`${tested.origin}/api/v1/version`, {signal: AbortSignal.timeout(2000)}));
  assert.equal(await (await fetch(other)).text(), 'unrelated');
  await assert.rejects(lstat(slot), {code: 'ENOENT'});
  assert.deepEqual(tickets, [], 'the client and workers inherit the same turn without adding tickets');
  assert.deepEqual(await readdir(queue), []);
  const history = `${slot}.historico`;
  const files = await readdir(history);
  const entries = (await Promise.all(files.map(file => readFile(join(history, file), 'utf8')))).join('\n').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(entries.map(entry => entry.evento), ['toma', 'solta']);
  assert.equal(entries[0].rotulo, entries[1].rotulo);
  assert.match(entries[0].rotulo, /studio-batch\.mjs/);
  assert.doesNotMatch(JSON.stringify(entries), /#key=|access\.json/);

  // The normal standalone CLI still executes browser tests and renders without Google Fonts.
  const plain = join(root, 'plain');
  await mkdir(plain);
  await googleFontWidget(plain);
  const env = {...process.env, RENDER_SLOT_DIR: join(root, 'control-slot'), MACHINE_CHECK: join(root, 'no-machine-check')};
  const scenario = await exec(process.execPath, [cli, 'test', plain, '--json'], {env});
  assert.equal(JSON.parse(scenario.stdout).results[0].status, 'passed');
  const render = await exec(process.execPath, [cli, 'render', plain, '--recipe', 'still', '--json', '--output', join(root, 'control')], {env});
  assert.equal(JSON.parse(render.stdout).status, 'final');
});
