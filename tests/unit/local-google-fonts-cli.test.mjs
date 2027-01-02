import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync, watch} from 'node:fs';
import {mkdir, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import test, {after} from 'node:test';
import {FREDOKA, FONT_CSS, googleFontWidget} from '../fixtures/google-font-widget.mjs';
import {busyLoad, chromeTimeout, underLoad, watchTimers, withinLoad} from './load.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'sws-local-fonts-'));
const SLOT = join(ROOT, 'slot');
const QUEUE = `${SLOT}.queue`;
const cli = resolve('dist/cli/index.js');
Object.assign(process.env, {RENDER_SLOT_DIR: SLOT, MACHINE_CHECK: join(ROOT, 'no-machine-check')});
after(() => rm(ROOT, {recursive: true, force: true}));

/** The limit of one command, which ends by itself: it only ends one that hangs. */
const commandLimit = () => chromeTimeout(20_000);

/**
 * Starts a command. Past its limit it is killed, and its `code` says so: on 2026-12-31 a command that `execFile` ended after
 * 8.7 s, in a stall of the machine, failed a gate as `'SIGTERM' !== 2` (#133).
 */
function start(args) {
  let child;
  const began = performance.now();
  const result = new Promise(done => {
    const env = {...process.env};
    delete env.RENDER_SLOT_HELD;
    delete env.RENDER_SLOT_SINCE;
    const limitMs = commandLimit();
    let expired = false;
    const limit = setTimeout(() => {expired = true; child.kill('SIGKILL');}, limitMs);
    child = execFile(process.execPath, [cli, ...args], {env}, (error, stdout, stderr) => {
      clearTimeout(limit);
      done({code: expired ? `killed at this test's limit of ${limitMs} ms` : error?.code ?? (error ? error.signal : 0), stdout, stderr, elapsed: performance.now() - began});
    });
  });
  return {child, result};
}

const cliResult = args => start(args).result;
const withFontWarning = result => JSON.parse(result.stdout).diagnostics.find(item => item.code === 'FONT_UNAVAILABLE');

/**
 * The fastest of up to `runs` results of `run`, and no more of them than it takes to find one under `limitMs`: a stall of
 * the machine makes one run slow, and a command that is slow makes them all slow.
 */
async function fastest(run, limitMs, runs = 4) {
  let best;
  for (let turn = 0; turn < runs && !(best?.elapsed < limitMs); turn += 1) {
    const result = await run();
    if (!best || result.elapsed < best.elapsed) best = result;
  }
  return best;
}

/** How long a prompt command may take: 6 s, or 4x what `controlMs` says that a command takes on this machine right now. */
const promptMs = controlMs => Math.max(underLoad(6_000), 4 * controlMs);

test('a command counts as prompt when one of its runs is, and not when every run is slow', async () => {
  const runs = times => {
    const left = [...times];
    return async () => ({elapsed: left.shift()});
  };
  assert.equal((await fastest(runs([8_700, 7_000, 300, 200]), 6_000)).elapsed, 300, 'two runs in a stall, then a prompt one');
  assert.ok(promptMs(20_000) >= 80_000, 'on a machine where every command is slow, against what one takes there');
  assert.equal((await fastest(runs([6_500, 6_100, 6_400, 6_900, 200]), 6_000)).elapsed, 6_100, 'four slow runs are a slow command');
});

test('a command that runs past its limit is killed, and its code says so', async t => {
  watchTimers(t, {stallMs: 10 * commandLimit()});
  const {code} = await cliResult(['validate', ROOT, '--json']);
  assert.match(code, /^killed at this test's limit of \d+ ms$/);
});

async function widget(name, options) {
  const directory = join(ROOT, name);
  await mkdir(directory);
  await googleFontWidget(directory, options);
  return directory;
}

test('static validation warns for the normalized field and for either Google Fonts host in canonical files', {timeout: chromeTimeout(60_000)}, async t => {
  watchTimers(t, {stallMs: underLoad(8_000)});
  const cases = [
    ['field', {fields: FREDOKA}],
    ['html', {html: `<link href="${FONT_CSS}" rel="stylesheet"><main id="ready">Ready</main>`}],
    ['css', {css: '@font-face{src:url(//fonts.gstatic.com/s/fixture.woff2)}'}],
    ['js', {js: 'const href = "http://FONTS.GOOGLEAPIS.COM/css?family=Fredoka&example=private-value";'}],
    ['fields-url', {fields: {url: {type: 'text', label: 'URL', value: FONT_CSS}}}]
  ];
  for (const [name, options] of cases) {
    const root = await widget(name, options);
    const result = await cliResult(['validate', root, '--json']);
    assert.equal(result.code, 0, `${name}: ${result.stderr}`);
    assert.equal(withFontWarning(result)?.status, 'warning', name);
    assert.match(withFontWarning(result).hint, /local Studio.*studio-client\.mjs import --config/);
    assert.doesNotMatch(result.stdout, /private-value/);
    const refusal = await cliResult(['test', root, '--json', '--browser-path', '/no-chrome']);
    assert.equal(refusal.code, 2, name);
    assert.equal(JSON.parse(refusal.stderr).code, 'FONT_UNAVAILABLE', name);
    assert.doesNotMatch(refusal.stderr, /private-value/);
  }
});

test('Google Fonts refusal is prompt in text and JSON, with no ticket even under an occupied slot', {timeout: chromeTimeout(60_000)}, async t => {
  watchTimers(t, {stallMs: underLoad(8_000)});
  const root = await widget('queue-font', {fields: FREDOKA});
  await mkdir(SLOT);
  await mkdir(QUEUE);
  await writeFile(join(SLOT, 'owner.json'), JSON.stringify({protocol: 2, pid: process.pid, command: 'foreign hold', repo: 'fixture', startedAt: new Date().toISOString()}));
  const changes = [];
  let ticketAppeared;
  const ticket = new Promise(resolve => {ticketAppeared = resolve;});
  const observation = watch(QUEUE, (_event, name) => {
    if (typeof name === 'string' && /^\d{15}-\d{7}\.json$/.test(name)) {
      changes.push(name);
      ticketAppeared();
    }
  });
  const children = [];
  // A refusal that waits in the queue takes a ticket and would end only at its limit.
  const refused = args => fastest(() => {
    const {child, result} = start(args);
    children.push(child);
    return Promise.race([result, ticket.then(() => assert.fail(`${args[0]} took a ticket in the render slot queue`))]);
  }, promptMs(controlMs));
  let controlMs = 0;
  let control;
  try {
    const validate = await cliResult(['validate', root]);
    assert.equal(validate.code, 0, validate.stderr);
    controlMs = validate.elapsed;
    assert.match(validate.stdout, /WARNING +FONT_UNAVAILABLE/);
    const scenarios = await refused(['test', root, '--browser-path', '/no-chrome']);
    assert.equal(scenarios.code, 2, scenarios.stderr || String(scenarios.code));
    assert.match(scenarios.stderr, /ERROR FONT_UNAVAILABLE.*\nHint: .*studio-client\.mjs import --config/);
    assert.ok(scenarios.elapsed < promptMs(controlMs), `refusal took ${scenarios.elapsed} ms`);
    t.diagnostic(`CLI test refused in ${Math.round(scenarios.elapsed)} ms with the render slot occupied.`);
    for (const mode of [[], ['--sheet-at', '0'], ['--plan-only']]) {
      const render = await refused(['render', root, '--recipe', 'tutorial', '--browser-path', '/no-chrome', '--json', ...mode]);
      assert.equal(render.code, 2, render.stderr || String(render.code));
      assert.equal(JSON.parse(render.stderr).code, 'FONT_UNAVAILABLE');
      assert.ok(render.elapsed < promptMs(controlMs), `refusal took ${render.elapsed} ms`);
      t.diagnostic(`CLI render ${mode[0] ?? '(standard)'} refused in ${Math.round(render.elapsed)} ms with the render slot occupied.`);
    }
    const dryRun = await cliResult(['render', root, '--recipe', 'still', '--dry-run', '--json']);
    assert.equal(dryRun.code, 0, dryRun.stderr);
    assert.equal(JSON.parse(dryRun.stdout).status, 'dry-run');
    await sleep(50);
    assert.deepEqual(changes, [], 'refusal must not create even a short-lived queue entry');
    assert.deepEqual(await readdir(QUEUE), []);
    const plain = await widget('queue-control');
    control = start(['render', plain, '--recipe', 'still', '--browser-path', '/no-chrome', '--json']);
    await withinLoad(ticket, 'plain control queue ticket', 20_000, {read: busyLoad});
    assert.ok(changes.length > 0, 'the observer sees real tickets in the normal render path');
    assert.ok((await readdir(QUEUE)).some(name => name.includes(String(control.child.pid))));
  } finally {
    observation.close();
    for (const child of children) child.kill('SIGKILL');
    if (control) {control.child.kill('SIGTERM'); await control.result;}
    await rm(SLOT, {recursive: true, force: true});
    await rm(QUEUE, {recursive: true, force: true});
  }
});

test('similar hosts, userinfo, local fonts, and selection errors keep their normal behavior', {timeout: chromeTimeout(60_000)}, async t => {
  watchTimers(t, {stallMs: underLoad(8_000)});
  const root = await widget('neighbors', {css: `body{font-family:Arial} /* https://fonts.googleapis.com.evil/css
    https://evil/?ref=https://fonts.googleapis.com/css https://fonts.googleapis.com@evil/css
    https://user:pass@fonts.gstatic.com/s/f.woff2 https://@fonts.googleapis.com/css ftp://fonts.googleapis.com/css */`,
    js: 'const href = "https://fonts.googleapis.com(p)@other.example/css";',
    fields: {googleFont: {type: 'text', label: 'Local', value: 'Arial'}}});
  const validate = await cliResult(['validate', root, '--json']);
  assert.equal(validate.code, 0, validate.stderr);
  assert.equal(withFontWarning(validate), undefined);
  const noChrome = await cliResult(['test', root, '--browser-path', '/no-chrome', '--json']);
  assert.equal(JSON.parse(noChrome.stderr).code, 'BROWSER_NOT_FOUND');
  const withFont = await widget('selection-font', {fields: FREDOKA});
  const unknown = await cliResult(['test', withFont, '--scenario', 'missing', '--json']);
  assert.equal(JSON.parse(unknown.stderr).code, 'SCENARIO_NOT_FOUND');
  const invalid = await cliResult(['render', withFont, '--recipe', 'still', '--sheet-at', '0', '--json']);
  assert.equal(JSON.parse(invalid.stderr).code, 'SHEET_AT_NEEDS_VIDEO');
});
