import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {request, runEgo, egoAnswer, answerMark} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {egoEvaluate, egoRuntime} from '../fixtures/se-editor/ego-runtime.mjs';
import {digest, privateJSON, editorURL, validateUploads, openLayer, applyField, checkpointAt, axisNumber, until} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
import {commitWidget} from '../../skills/se-widget-studio/scripts/se-editor-default.mjs';
import {tabHash} from '../../skills/se-widget-studio/scripts/se-editor-plan.mjs';
function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-contract-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {encoding: 'utf8'}).trim();
  git('init', '-q'); writeFileSync(join(folder, 'zip.zip'), 'fixture-zip');
  git('add', '.'); git('commit', '-qm', 'fixture');
  const to = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', to);
  const spec = {mode: 'create', noteBinding: {product: 'Fixture', proposalHash: 'a'.repeat(64)}, product: 'Fixture', name: '[WIDGET] Fixture', repo: folder, to, zip: join(folder, 'zip.zip'),
    defaultPage: 'https://streamelements.com/overlay/0123456789abcdef01234567/editor',
    layers: ['Custom widget'], geometry: {width: 720, height: 600, left: 0, top: 10}, destination: {selector: '#account', text: 'Fixture account'}};
  return {folder, spec, git};
}
test('publication pins release identity, exact zip SHA and explicit geometry', (t) => {
  const {folder, spec, git} = fixture(t);
  const pinned = request(spec);
  assert.equal(pinned.zipHash, createHash('sha256').update('fixture-zip').digest('hex'));
  assert.throws(() => request({...spec, geometry: {width: 0}}), /EXPLICIT_GEOMETRY_REQUIRED/);
  assert.throws(() => request({...spec, name: 'Other'}), /CREATE_IDENTITY_REQUIRED/);
  assert.throws(() => request({...spec, layers: ['same', 'same']}), /INVALID_LAYER_NAMES/);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.throws(() => request(spec), /RELEASE_NOT_ON_FETCHED_ORIGIN/);
  assert.throws(() => editorURL('https://streamelements.com/overlay/0123456789abcdef01234567/secret'), /INVALID_EDITOR_URL/);
  assert.ok(folder);
});
test('a create takes one layer beside its name or a list, and both become the same list', (t) => {
  const {folder, spec, git} = fixture(t);
  const {layers: [name], repo, to, geometry: box, ...common} = spec;
  const layer = {name, repo, to, geometry: box};
  assert.deepEqual(request(spec), request({...common, layers: [layer]}));
  assert.deepEqual(request(spec).layers, [{name, repo: realpathSync(folder), to, geometry: box}]);
  // Two shapes in one request, or two names with one layer's keys, say nothing about which layer is which.
  for (const mixed of [{...spec, layers: [layer]}, {...common, dir: 'widgets', layers: [layer]}, {...common, layers: [layer, 'Another']}]) {
    assert.throws(() => request(mixed), /^Error: CREATE_LAYER_FORMS_MIXED$/);
  }
  const list = (...layers) => () => request({...common, layers});
  assert.throws(() => request({...spec, layers: ['one', 'two']}), /^Error: INVALID_LAYER_NAMES$/);
  assert.throws(list(layer, layer), /^Error: INVALID_LAYER_NAMES$/);
  assert.throws(list({...layer, name: ' '}), /^Error: INVALID_LAYER_NAMES$/);
  assert.throws(list({...layer, date: {}}), /^Error: INVALID_LAYER_REQUEST$/, 'a misspelt key is never dropped in silence');
  assert.throws(list({...layer, dir: '../widgets'}), /^Error: INVALID_LAYER_REQUEST$/);
  // A real layer sits past the left edge; a size is at least 1.
  assert.equal(list({...layer, geometry: {...box, left: -12}})().layers[0].geometry.left, -12);
  for (const wrong of [{width: 0}, {height: -1}, {left: 0.5}, {top: undefined}]) assert.throws(list({...layer, geometry: {...box, ...wrong}}), /^Error: EXPLICIT_GEOMETRY_REQUIRED$/);
  // DATA is checked against the fields file of the layer's folder at its commit, in either layout.
  mkdirSync(join(folder, 'widgets')); writeFileSync(join(folder, 'widgets', 'widget.json'), '{"title": {"type": "text", "value": "Chat"}}');
  git('add', '.'); git('commit', '-qm', 'widgets'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const inside = {...layer, to: 'HEAD', dir: 'widgets'};
  assert.deepEqual(list({...inside, data: {title: 'Hi'}})().layers[0].data, {title: 'Hi'});
  assert.throws(list({...inside, data: {tilte: 'Hi'}}), /^Error: DATA_THEME_KEY_NOT_IN_FIELDS$/);
  assert.throws(list({...inside, data: ['Hi']}), /^Error: DATA_THEME_INVALID$/);
  assert.throws(list({...inside, data: {title: 'x'.repeat(256 * 1024)}}), /^Error: DATA_THEME_INVALID$/);
  assert.throws(list({...layer, data: {}}), /^Error: DATA_FIELDS_INVALID$/, 'no fields file at the root');
});
const DASHBOARD = 'https://streamelements.com/dashboard/overlays';
const CREATE = 'https://streamelements.com/overlay/new/editor?er=1';
/**
 * The task's page on an empty account's dashboard and on the creation page. After Start its address becomes
 * `state.overlay`, which shows one name field and, with `state.listed`, a layer list; without it, it never becomes an
 * overlay's. `state.failure` gives the message with which the page throws on a function's source, if any.
 */
function creationPage(spec, {phase = () => undefined} = {}) {
  const state = {visits: [], starts: [], linkClicks: 0, redirect: false, ambiguous: false, overlay: undefined, listed: false, failure: () => undefined};
  const shown = (textContent) => ({textContent, getClientRects: () => [1], getAttribute: () => null, setAttribute: () => {}});
  const link = {...shown('New overlay'), tagName: 'A', href: CREATE, target: '_blank', rel: 'noopener noreferrer', click: () => { state.linkClicks += 1; }};
  let location;
  const start = {...shown('Start'), click: () => {
    state.starts.push([location.href, phase()]);
    if (state.overlay) location = new URL(state.overlay);
  }};
  const document = {
    body: {innerText: ''}, createTreeWalker: () => ({nextNode: () => false}),
    querySelector: (selector) => selector.includes('.widget-layers-list-item') ? (state.listed ? {} : null) : start,
    querySelectorAll: (selector) => {
      if (selector === 'input[aria-label="Overlay name"]') return location.href === state.overlay ? [shown('')] : [];
      if (selector === '#account') return [shown(spec.destination.text)];
      if (selector.startsWith('[data-') || selector.includes('href*=') || selector.startsWith('input')) return [];
      if (location.href !== DASHBOARD) return [start];
      return selector === 'button' ? [shown('All0')] : state.ambiguous ? [link, link] : [link];
    }
  };
  const page = {
    goto: async (url) => { state.visits.push([url, phase()]); location = new URL(state.redirect && url === CREATE ? spec.defaultPage : url); },
    evaluate: egoEvaluate((fn, arg) => {
      const failure = state.failure(String(fn));
      if (failure) throw new Error(failure);
      return runInNewContext('(' + fn + ')(arg)', {document, location, arg, NodeFilter: {}});
    })
  };
  return {state, link, page};
}
const quick = {intervalMs: 1, accountMs: 20, listMs: 20, controlMs: 20, addressMs: 20, readyMs: 20};
/** A create envelope whose code no browser step of these tests reaches past Start. */
function createEnvelope(folder, spec) {
  const code = {tabs: {}, upload: []};
  for (const tab of ['html', 'css', 'js', 'fields']) {
    const text = tab === 'fields' ? '{}' : tab;
    code.upload.push(join(folder, 'upload-' + tab)); writeFileSync(code.upload.at(-1), text);
    code.tabs[tab] = {file: 'upload-' + tab, new: tabHash(tab, text)};
  }
  const envelope = {version: 2, request: request(spec), codes: {'code-1': code}, layers: [{name: 'Custom widget', code: 'code-1'}]};
  privateJSON(join(folder, 'request.json'), spec); privateJSON(join(folder, 'plan.json'), envelope);
  return {envelope, config: {action: 'apply', input: join(folder, 'request.json'), folder, approve: digest(envelope)}};
}
test('create navigates the unique noopener link in the task page and fences an uncertain Start', async (t) => {
  const {folder, spec} = fixture(t);
  const {config} = createEnvelope(folder, spec);
  const phase = () => checkpointAt(join(folder, 'checkpoint.json')).phase;
  const {state, link, page} = creationPage(spec, {phase});
  // One Ego for every apply: each stop leaves the space open, and the next one resumes it.
  const runtime = egoRuntime(() => ({page: (label) => label === 'p1' ? page : undefined}), {options: quick});
  const apply = () => runEgo(runtime, config);
  link.href = CREATE.replace('.com/', '.com.invalid/');
  assert.equal((await apply()).error, 'INVALID_CREATE_LINK');
  assert.deepEqual(state.visits, [[DASHBOARD, 'planned']]);
  link.href = CREATE;
  state.ambiguous = true;
  assert.equal((await apply()).error, 'INVALID_CREATE_LINK');
  state.ambiguous = false;
  state.redirect = true;
  const changed = await apply();
  assert.deepEqual([changed.stage, changed.error], ['OPEN_CREATE', 'CREATE_TARGET_CHANGED']);
  assert.deepEqual(state.starts, []);
  assert.equal(phase(), 'planned');
  state.redirect = false;
  const lost = await apply();
  assert.deepEqual([lost.stage, lost.error], ['START_CREATE', 'CREATE_ID_UNCERTAIN_RECONCILE']);
  assert.equal(state.linkClicks, 0);
  assert.deepEqual(state.visits.slice(-2), [[DASHBOARD, 'planned'], [CREATE, 'planned']]);
  assert.deepEqual(state.starts, [[CREATE, 'create-intent']], 'the intent is on disk before the one click');
  assert.equal(phase(), 'create-intent');
  const count = state.visits.length;
  assert.equal((await apply()).error, 'CREATE_ID_UNCERTAIN_RECONCILE');
  assert.equal(state.visits.length, count);
  assert.equal(state.starts.length, 1);
});
/** One apply of a fresh create, on a page set up by `arrange`, and the checkpoint it left. */
async function applyCreate(t, arrange) {
  const {folder, spec} = fixture(t);
  const {config} = createEnvelope(folder, spec);
  const {state, page} = creationPage(spec);
  arrange(state);
  const result = await runEgo(egoRuntime(() => ({page: () => page}), {options: quick}), config);
  assert.equal(state.starts.length, 1);
  return {result, checkpoint: checkpointAt(join(folder, 'checkpoint.json'))};
}
const OVERLAY = 'https://streamelements.com/overlay/aaaaaaaaaaaaaaaaaaaaaaaa/editor';
// Ego 2.3.1's own message for an exception in the page (2026-12-30, #126).
const thrown = (text) => `JavaScript evaluation failed at line 2, column 37: Error: ${text}\n    at <anonymous>:2:37\n    at __egoPageEvaluate (<anonymous>:9:3); expression: () => { secret(); }`;
const pageSaid = (text) => `JavaScript evaluation failed at line 2, column 37: Error: ${text}`;
test('create passes its two waits on a page that refuses an argument given as undefined', async (t) => {
  const {result, checkpoint} = await applyCreate(t, (state) => { state.overlay = OVERLAY; state.listed = true; });
  assert.deepEqual([result.stage, result.error], ['CONFIGURE', 'CREATE_OVERLAY_NOT_EMPTY_RECONCILE']);
  assert.equal('pageError' in result, false);
  assert.deepEqual([checkpoint.phase, checkpoint.editor], ['created', OVERLAY]);
});
test('create: a wait that ran out names the last exception of the page, and only when there was one', async (t) => {
  // The first wait reads the name field; the second one, the layer list. target() asks in between and is answered.
  const address = (source) => source.includes('Overlay name') ? thrown('no address') : undefined;
  const layers = (source) => source.includes('Start building your stream') ? thrown('no layers') : undefined;
  const unsure = await applyCreate(t, (state) => { state.overlay = OVERLAY; state.failure = address; });
  assert.deepEqual([unsure.result.stage, unsure.result.error, unsure.result.pageError], ['START_CREATE', 'CREATE_ID_UNCERTAIN_RECONCILE', pageSaid('no address')]);
  assert.equal(unsure.checkpoint.phase, 'create-intent');
  const unready = await applyCreate(t, (state) => { state.overlay = OVERLAY; state.failure = layers; });
  assert.deepEqual([unready.result.stage, unready.result.error, unready.result.pageError], ['CONFIGURE', 'EDITOR_NOT_READY', pageSaid('no layers')]);
  assert.equal(unready.checkpoint.phase, 'created');
  const slow = await applyCreate(t, (state) => { state.overlay = OVERLAY; });
  assert.equal(slow.result.error, 'EDITOR_NOT_READY');
  assert.equal('pageError' in slow.result, false, 'a slow editor is not a page that throws');
});
/**
 * The error of a wait of `until` on a page that throws these messages in turn (undefined: it answers null). The clock
 * stands still until the last one is asked for, so a loaded machine cannot end the wait before it.
 */
async function waitError(t, ...messages) {
  t.mock.timers.enable({apis: ['Date']});
  const evaluate = egoEvaluate(() => {
    const message = messages.shift();
    if (!messages.length) t.mock.timers.tick(20);
    if (message !== undefined) throw new Error(message);
    return null;
  });
  try {
    return await until({evaluate}, () => null, undefined, {ms: 20, intervalMs: 1, error: 'WAIT_OVER'}).then(() => assert.fail('no answer to accept'), (error) => error);
  } finally { t.mock.timers.reset(); }
}
test('until() asks a page that throws again, and passes every argument but undefined', async () => {
  let asked = 0;
  const busy = {evaluate: egoEvaluate(() => { asked += 1; if (asked < 4) throw new Error('between two documents'); return 'ready'; })};
  assert.equal(await until(busy, () => null, undefined, {ms: 10_000, intervalMs: 1, error: 'WAIT_OVER'}), 'ready');
  assert.equal(asked, 4);
  const echo = {evaluate: egoEvaluate((_probe, ...rest) => rest)};
  for (const argument of [null, 0, '', {axis: 'left'}]) {
    assert.deepEqual(await until(echo, () => null, argument, {ms: 20, intervalMs: 1, error: 'WAIT_OVER'}), [argument]);
  }
  assert.deepEqual(await until(echo, () => null, undefined, {ms: 20, intervalMs: 1, error: 'WAIT_OVER'}), []);
});
test('until() stops with its name and the page\'s last exception as one short line', async (t) => {
  const silent = await waitError(t, undefined);
  assert.equal(silent.message, 'WAIT_OVER');
  assert.equal('pageError' in silent, false);
  const last = await waitError(t, thrown('first'), thrown('second'));
  assert.deepEqual([last.message, last.pageError], ['WAIT_OVER', pageSaid('second')]);
  assert.equal((await waitError(t, thrown('early'), undefined)).pageError, pageSaid('early'), 'an exception before the page went quiet still counts');
  // A thrown string has no stack: its message is one line, with the probe's source at the end.
  assert.equal((await waitError(t, 'failed at line 0, column 0: a plain string; expression: () => { secret(); }')).pageError, 'failed at line 0, column 0: a plain string');
  assert.equal((await waitError(t, 'failed: first line\nsecond line')).pageError, 'failed: first line');
  assert.equal((await waitError(t, 'x'.repeat(301))).pageError, 'x'.repeat(300));
});
test('a create plan has one code plan per widget and binds each layer, and a plan of an earlier version opens nothing', async (t) => {
  const {folder, spec, git} = fixture(t);
  const tabs = {html: '<p></p>', css: 'p {}', js: 'onWidgetLoad();', fields: '{"limit": {"type": "number", "value": 5}}'};
  const files = {'index.html': '<b></b>', 'style.css': 'b {}', 'script.js': 'start();', 'fields.json': '{"title": {"type": "text", "label": "Title", "value": "Hi"}}'};
  mkdirSync(join(folder, 'widgets', 'bar'), {recursive: true});
  for (const [file, text] of Object.entries(files)) { writeFileSync(join(folder, file), text); writeFileSync(join(folder, 'widgets', 'bar', file), text + '\n'); }
  git('add', '.'); git('commit', '-qm', 'widgets'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const {repo, layers: _name, to: _to, geometry: box, ...common} = spec;
  const to = git('rev-parse', 'HEAD');
  const layer = (name, extra) => ({name, repo, to, geometry: box, ...extra});
  const input = {...common, layers: [layer('Root'), layer('Bar', {dir: 'widgets/bar', data: {title: 'A'}}), layer('Bar 2', {dir: 'widgets/bar'})]};
  const out = join(folder, 'publication'); mkdirSync(out);
  privateJSON(join(out, 'request.json'), input);
  let finished = 0;
  const {page, state} = creationPage(spec);
  const runtime = egoRuntime(() => ({page: () => page, finish: async () => { finished += 1; }}),
    {options: quick, defaultWidget: async ({out: base}) => ({repo: base, commit: commitWidget(tabs, base, 'fixture')})});
  const result = await runEgo(runtime, {action: 'plan', input: join(out, 'request.json'), folder: out});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(finished, 1);
  assert.deepEqual(state.starts, []);
  const all = ['html', 'css', 'js', 'fields'];
  assert.deepEqual(result.layers, [
    {name: 'Root', commit: to, dir: undefined, geometry: box, data: undefined, changedTabs: all},
    {name: 'Bar', commit: to, dir: 'widgets/bar', geometry: box, data: ['title'], changedTabs: all},
    {name: 'Bar 2', commit: to, dir: 'widgets/bar', geometry: box, data: undefined, changedTabs: all}]);
  const envelope = JSON.parse(readFileSync(result.plan, 'utf8'));
  assert.equal(result.approval, digest(envelope));
  assert.deepEqual(envelope.layers, [{name: 'Root', code: 'code-1'},
    {name: 'Bar', code: 'code-2', dataHash: digest({title: 'A'}), fieldsHash: tabHash('fields', files['fields.json'])}, {name: 'Bar 2', code: 'code-2'}]);
  assert.deepEqual(Object.values(envelope.codes).map((code) => code.tabs.js.old), [tabHash('js', tabs.js), tabHash('js', tabs.js)], 'both start from the default widget');
  assert.deepEqual(Object.values(envelope.codes).map((code) => code.tabs.js.new), [tabHash('js', 'start();'), tabHash('js', 'start();\n')]);

  const unopened = egoRuntime(() => assert.fail('must not open UI'));
  const apply = (changed) => {
    writeFileSync(result.plan, JSON.stringify(changed));
    return runEgo(unopened, {action: 'apply', input: join(out, 'request.json'), folder: out, approve: digest(changed)});
  };
  assert.equal((await apply({...envelope, version: 1})).error, 'CREATE_PLAN_OUTDATED');
  const moved = structuredClone(envelope); moved.layers[1].dataHash = digest({title: 'B'});
  assert.equal((await apply(moved)).error, 'DATA_THEME_CHANGED');
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal((await apply(envelope)).error, 'RELEASE_NOT_ON_FETCHED_ORIGIN', 'each layer\'s commit is checked again');
});
test('create uncertain allocation and altered authorized plan stop before another UI action', async (t) => {
  const {folder, spec} = fixture(t);
  const {config} = createEnvelope(folder, spec);
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'create-intent'});
  const runtime = egoRuntime(() => ({page: () => ({}), spaceId: 42}));
  let result = await runEgo(runtime, config);
  assert.equal(result.error, 'CREATE_ID_UNCERTAIN_RECONCILE');
  const unopened = egoRuntime(() => assert.fail('must not open UI'));
  result = await runEgo(unopened, {...config, approve: 'wrong'});
  assert.equal(result.error, 'PLAN_APPROVAL_HASH_MISMATCH');
  writeFileSync(spec.zip, 'changed');
  result = await runEgo(unopened, config);
  assert.equal(result.error, 'ZIP_CHANGED');
});
test('all upload tabs are hash checked before dispatch; FIELDS normalize formatting', (t) => {
  const {folder} = fixture(t);
  const code = {tabs: {}, upload: []};
  for (const tab of ['html', 'css', 'js', 'fields']) {
    const path = join(folder, tab);
    const value = tab === 'fields' ? '{"key": 1}' : tab;
    writeFileSync(path, value); code.upload.push(path); code.tabs[tab] = {file: tab, new: tabHash(tab, value)};
  }
  writeFileSync(join(folder, 'fields'), '{\n"key": 1\n}'); validateUploads(code);
  writeFileSync(join(folder, 'html'), 'unexpected');
  assert.throws(() => validateUploads(code), /UPLOAD_HASH_MISMATCH/);
});

const egoEntry = fileURLToPath(new URL('../../skills/se-widget-studio/scripts/se-editor-ego.mjs', import.meta.url));
// Runs the entry point as an agent does, with an apply whose approval does not match: the real runEgo answers
// PLAN_APPROVAL_HASH_MISMATCH before it asks for a page, so the fake Ego below needs no browser.
function egoRun(t, bin) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-answer-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  privateJSON(join(folder, 'request.json'), {});
  privateJSON(join(folder, 'plan.json'), {version: 1});
  const path = bin(folder);
  const run = spawnSync(process.execPath, [egoEntry, 'apply', '--input', join(folder, 'request.json'), '--out', folder, '--approve', 'wrong'],
    {encoding: 'utf8', env: {...process.env, PATH: path}});
  return {folder, run, printed: JSON.parse(run.stdout.trim())};
}
// Stands in for ego-browser: `stream` names where the script's console.log goes; `interrupted` answers without the
// run's mark (Ego's own output, a page's console message) and is killed before the script ends.
function fakeEgo(stream) {
  return (folder) => {
    const bin = join(folder, 'bin'); mkdirSync(bin);
    const runner = join(folder, 'fake-ego.mjs');
    writeFileSync(runner, `import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const script = ${JSON.stringify(join(folder, 'script.mjs'))};
writeFileSync(script, readFileSync(0, 'utf8'));
if (${JSON.stringify(stream)} === 'stderr') console.log = (...values) => process.stderr.write(values.join(' ') + '\\n');
for (const name of ['taskSpace', 'profiles', 'listTaskSpaces']) globalThis[name] = () => { throw new Error('UI_MUST_NOT_OPEN'); };
await import(pathToFileURL(script).href);
`);
    const body = stream === 'interrupted'
      ? `cat >/dev/null\necho '{"ok":true,"state":"planned"}'\necho '{"ok":true,"state":"planned"}' >&2\nkill -KILL $$\n`
      : `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner)}\n`;
    writeFileSync(join(bin, 'ego-browser'), '#!/bin/sh\n' + body); chmodSync(join(bin, 'ego-browser'), 0o755);
    return bin + ':' + process.env.PATH;
  };
}
test('the entry point reads the answer the Ego script prints on stderr, as on stdout', (t) => {
  for (const stream of ['stderr', 'stdout']) {
    const {folder, run, printed} = egoRun(t, fakeEgo(stream));
    assert.deepEqual([printed.error, printed.state, run.status], ['PLAN_APPROVAL_HASH_MISMATCH', 'stopped', 1], stream);
    assert.equal(JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8')).error, 'PLAN_APPROVAL_HASH_MISMATCH', stream);
    assert.ok(!existsSync(join(folder, 'operation.lock')), stream);
  }
});
test('an absent or interrupted Ego still reports EGO_UNAVAILABLE_OR_INTERRUPTED', (t) => {
  const absent = egoRun(t, (folder) => { const empty = join(folder, 'empty'); mkdirSync(empty); return empty; });
  const interrupted = egoRun(t, fakeEgo('interrupted'));
  for (const {folder, run, printed} of [absent, interrupted]) {
    assert.deepEqual([printed.ok, printed.error, run.status], [false, 'EGO_UNAVAILABLE_OR_INTERRUPTED', 1]);
    assert.ok(!existsSync(join(folder, 'result.json')));
  }
});
test('only a line with this run\'s mark is the answer, on either stream', () => {
  const mark = answerMark();
  assert.notEqual(mark, answerMark());
  const answer = {ok: true, state: 'planned'};
  assert.deepEqual(egoAnswer({stdout: '', stderr: `[ego] started\n${mark}${JSON.stringify(answer)}\n`}, mark), answer);
  assert.deepEqual(egoAnswer({stdout: `${mark}${JSON.stringify(answer)}\n`, stderr: null}, mark), answer);
  assert.equal(egoAnswer({stdout: JSON.stringify(answer), stderr: `${answerMark()}${JSON.stringify(answer)}`}, mark), null);
  assert.equal(egoAnswer({stdout: `${mark}{"state":"planned"}`, stderr: `${mark} + JSON.stringify(`}, mark), null);
  assert.equal(egoAnswer({stdout: null, stderr: null, error: new Error('spawnSync ego-browser ENOENT')}, mark), null);
});

// The field mode, against an in-memory editor: each layer's fields by label, what Save keeps, and what a reopened editor
// shows. A label listed twice in a layer is ambiguous; `status` gives a label's measurement (whole unless said), and
// stays live, so a test may change it after the plan. `shows` is the form an input keeps for a value (a number field
// shows 1500 as "1,500"); `setRefuses`, `saveRefuses` and `garbled` make setField, the Save button and readField fail;
// `unconfirmed` keeps the PUT status and "Saved!" from ever showing after a Save.
const FIELD_EDITOR = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
function fieldEditor({fields, status = {}, saveKeeps = true, shows = (value) => String(value), setRefuses = false, saveRefuses = false, garbled = false, unconfirmed = false}) {
  const saved = structuredClone(fields);
  let shown = structuredClone(saved);
  const counts = {saveClicks: 0, reads: [], writes: 0, uses: 0};
  const lookup = (label, layer) => {
    const entries = (shown[layer] || []).filter((entry) => entry.label === label);
    return entries.length === 1 ? {ok: true, entry: entries[0]} : {ok: false, error: `${entries.length} fields`};
  };
  const methods = {
    seEditorLoad: () => ({ok: true}),
    'seEditor.layers': () => ({ok: true, layers: Object.keys(shown)}),
    'seEditor.exportLayer': () => ({ok: true, tabs: {html: '', css: '', js: '', fields: '{}', data: '{"private":true}'}}),
    'seEditor.use': () => { counts.uses += 1; return {ok: true}; },
    'seEditor.ready': () => ({ok: true, hidden: false, rows: 1, missing: [], save: 1}),
    'seEditor.readField': (label, layer) => {
      counts.reads.push(label);
      const found = lookup(label, layer);
      return found.ok ? {ok: true, layer, label, value: garbled ? null : found.entry.value} : found;
    },
    'seEditor.setField': (label, value, layer) => {
      const found = lookup(label, layer);
      if (!found.ok) return found;
      if (setRefuses) return {ok: false, error: 'input refused the value'};
      const old = found.entry.value;
      found.entry.value = shows(value); counts.writes += 1;
      return {ok: true, layer, label, old, value: found.entry.value};
    },
    'seEditor.labels': ([label]) => ({ok: true, panel: {overflow: false}, labels: [{text: label, status: status[label] || 'whole'}]}),
    'seEditor.measureInGroup': (label) => ({ok: true, clicked: true, restored: true, status: 'whole', text: label})
  };
  const page = {
    counts,
    saved: () => saved,
    goto: async (url) => { assert.equal(url, FIELD_EDITOR); shown = structuredClone(saved); },
    setInputFiles: async () => {},
    evaluate: async (fn, argument) => {
      if (typeof fn === 'string') return JSON.stringify({ok: true});
      if (argument?.method) {
        const args = argument.args ?? (argument.argument === undefined ? [] : [argument.argument]);
        return JSON.stringify(methods[argument.method](...args));
      }
      const body = String(fn);
      if (body.includes('location.origin')) return FIELD_EDITOR;
      if (body.includes('createTreeWalker')) return unconfirmed ? {put: false, saved: false} : {put: true, saved: true};
      if (body.includes('__seEditorSave')) {
        if (saveRefuses) return {ok: false, error: 'no Save button'};
        counts.saveClicks += 1;
        if (saveKeeps) Object.assign(saved, structuredClone(shown));
        return {ok: true};
      }
      throw new Error('unexpected evaluate');
    }
  };
  return page;
}
async function fieldRun(t, page, input, {tamper, options} = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-field-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  privateJSON(join(folder, 'request.json'), input);
  const runtime = egoRuntime(() => ({page: () => page}), {options});
  const config = {action: 'plan', input: join(folder, 'request.json'), folder};
  const planned = await runEgo(runtime, config);
  if (!planned.ok) return {planned, folder};
  if (tamper) {
    const envelope = JSON.parse(readFileSync(join(folder, 'plan.json'), 'utf8'));
    tamper(envelope); privateJSON(join(folder, 'plan.json'), envelope);
  }
  const applied = await runEgo(runtime, {...config, action: 'apply', approve: planned.approval});
  return {planned, applied, folder};
}
const fieldInput = (value = 'x, y', label = 'Items') => ({mode: 'field', editor: FIELD_EDITOR, layer: 'Custom widget', label, value});
const oneLayer = (entries) => ({'Custom widget': entries});

test('field mode plans, then writes one field with one Save, and the reopened editor reads the new value', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}, {label: 'Notes', value: 'kept'}])});
  const {planned, applied, folder} = await fieldRun(t, page, fieldInput());
  assert.deepEqual({...planned, plan: undefined, approval: undefined}, {ok: true, state: 'planned', plan: undefined, approval: undefined, mode: 'field', editor: FIELD_EDITOR, layer: 'Custom widget', label: 'Items', old: 'a, b', value: 'x, y', saveCount: 1});
  assert.equal(applied.state, 'saved-and-reopened', JSON.stringify(applied));
  assert.equal(applied.reread, 'x, y');
  assert.equal(page.counts.saveClicks, 1);
  assert.equal(page.counts.uses, 0, 'no code plan is handed to the page scripts');
  assert.deepEqual([...new Set(page.counts.reads)], ['Items'], 'no other field is read');
  assert.deepEqual(page.saved()['Custom widget'].map((entry) => entry.value), ['x, y', 'kept']);
  assert.equal(JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8')).phase, 'verified');
  const again = await runEgo(egoRuntime(() => ({page: () => page})), {action: 'apply', input: join(folder, 'request.json'), folder, approve: planned.approval});
  assert.equal(again.state, 'already-applied');
  assert.equal(page.counts.saveClicks, 1, 'a second apply finds the value and does not Save');
});

test('field mode: the approval binds the layer, the label, the old value and the new value', async (t) => {
  for (const key of ['layer', 'label', 'old', 'value']) {
    const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}])});
    const {applied} = await fieldRun(t, page, fieldInput(), {tamper: (envelope) => { envelope.field[key] += '!'; }});
    assert.equal(applied.error, 'PLAN_APPROVAL_HASH_MISMATCH', key);
    assert.equal(page.counts.saveClicks, 0, key);
  }
});

test('field mode: an old value that changed since the plan stops before Save', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}])});
  const {applied} = await fieldRun(t, page, fieldInput(), {tamper: () => { page.saved()['Custom widget'][0].value = 'edited'; }});
  assert.equal(applied.error, 'FIELD_OLD_VALUE_MISMATCH', JSON.stringify(applied));
  assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0]);
});

test('field mode: a missing, ambiguous or cut label stops with no write and no Save', async (t) => {
  const cases = [
    [fieldEditor({fields: oneLayer([{label: 'Other', value: 'a'}])}), 'FIELD_MISSING_OR_AMBIGUOUS'],
    [fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}, {label: 'Items', value: 'b'}])}), 'FIELD_MISSING_OR_AMBIGUOUS'],
    [fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}]), status: {Items: 'cut'}}), 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', ['Custom widget: "Items" cut']],
    [fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}]), status: {Items: 'not found'}}), 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', ['Custom widget: "Items" not found']]
  ];
  const options = {labelsMs: 30, intervalMs: 1}; // A missing label is asked for again until its time runs out (#115).
  for (const [page, error, keys] of cases) {
    const {planned} = await fieldRun(t, page, fieldInput(), {options});
    assert.equal(planned.error, error);
    assert.deepEqual(planned.keys, keys, 'the stop names the layer, the label and its status');
    assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0]);
  }
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}]), status: {Items: 'closed group, fits'}});
  assert.equal((await fieldRun(t, page, fieldInput())).applied.state, 'saved-and-reopened', 'a label in a closed group is measured in it');
});

test('field mode: a field that already holds the value has nothing to approve', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'x, y'}])});
  assert.equal((await fieldRun(t, page, fieldInput())).planned.error, 'FIELD_ALREADY_HAS_VALUE');
  const empty = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}])});
  assert.equal((await fieldRun(t, empty, fieldInput(''))).applied.reread, '', 'an empty value is written like any other');
});

test('field mode: a reopened editor without the new value stops, with no second Save', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), saveKeeps: false});
  const {applied, folder, planned} = await fieldRun(t, page, fieldInput());
  assert.equal(applied.error, 'FIELD_NOT_SAVED_NO_RETRY', JSON.stringify(applied));
  assert.equal(page.counts.saveClicks, 1);
  const again = await runEgo(egoRuntime(() => ({page: () => page})), {action: 'apply', input: join(folder, 'request.json'), folder, approve: planned.approval});
  assert.equal(again.error, 'SAVE_UNCERTAIN_RECONCILE_NO_RETRY', 'a save-intent checkpoint never clicks Save again');
  assert.equal(page.counts.saveClicks, 1);
});

test('field mode: a label cut between the plan and the apply, or gone, stops with no write and no Save', async (t) => {
  for (const now of ['cut', 'not found']) {
    const status = {};
    const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), status});
    const {planned, applied} = await fieldRun(t, page, fieldInput(), {tamper: () => { status.Items = now; }, options: {labelsMs: 30, intervalMs: 1}});
    assert.equal(planned.state, 'planned');
    assert.equal(applied.error, 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', JSON.stringify(applied));
    assert.deepEqual(applied.keys, [`Custom widget: "Items" ${now}`]);
    assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0]);
  }
});

test('field mode: a value the input refuses stops before Save', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), setRefuses: true});
  const {applied, folder} = await fieldRun(t, page, fieldInput());
  assert.equal(applied.error, 'FIELD_WRITE_REFUSED', JSON.stringify(applied));
  assert.equal(page.counts.saveClicks, 0);
  assert.equal(existsSync(join(folder, 'checkpoint.json')), false, 'no save intent is recorded');
});

test('field mode: a value the field shows in its own form (1500 as "1,500") is saved and read back', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: '20'}]), shows: (value) => Number(value).toLocaleString('en-US')});
  const {applied, folder} = await fieldRun(t, page, fieldInput('1500'));
  assert.equal(applied.state, 'saved-and-reopened', JSON.stringify(applied));
  assert.equal(applied.reread, '1,500');
  assert.equal(page.counts.saveClicks, 1);
  assert.equal(JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8')).phase, 'verified');
});

test('field mode: verify reads the field back and never clicks Save', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), saveKeeps: false});
  const {applied, folder, planned} = await fieldRun(t, page, fieldInput());
  assert.equal(applied.error, 'FIELD_NOT_SAVED_NO_RETRY');
  const runtime = egoRuntime(() => ({page: () => page}));
  const verify = () => runEgo(runtime, {action: 'verify', input: join(folder, 'request.json'), folder, approve: planned.approval});
  const phase = () => JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8')).phase;
  const missing = await verify();
  assert.equal(missing.error, 'FIELD_NOT_SAVED_NO_RETRY', JSON.stringify(missing));
  assert.equal(phase(), 'save-intent', 'a field without the value stays at its save intent');
  page.saved()['Custom widget'][0].value = 'x, y';
  const found = await verify();
  assert.deepEqual([found.state, found.reread], ['verified-without-save', 'x, y'], JSON.stringify(found));
  assert.equal(phase(), 'verified');
  assert.equal(page.counts.saveClicks, 1, 'verify never clicks Save');
});

test('field mode: a missing Save button and an unreadable field stop without a Save', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), saveRefuses: true});
  const {applied} = await fieldRun(t, page, fieldInput());
  assert.equal(applied.error, 'SAVE_BUTTON_MISSING_OR_AMBIGUOUS', JSON.stringify(applied));
  assert.equal(page.counts.saveClicks, 0);
  const garbled = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), garbled: true});
  assert.equal((await fieldRun(t, garbled, fieldInput())).planned.error, 'FIELD_MISSING_OR_AMBIGUOUS');
  assert.deepEqual([garbled.counts.saveClicks, garbled.counts.writes], [0, 0]);
});

test('request() checks a field write by its mode; update and create still need repo, to and product', () => {
  const ok = request({...fieldInput(), repo: '/elsewhere', extra: 1});
  assert.deepEqual(ok, {mode: 'field', editor: FIELD_EDITOR, layer: 'Custom widget', label: 'Items', value: 'x, y'});
  for (const key of ['layer', 'label']) {
    assert.throws(() => request({...fieldInput(), [key]: ' '}), /INVALID_FIELD_REQUEST/, key);
    assert.throws(() => request({...fieldInput(), [key]: undefined}), /INVALID_FIELD_REQUEST/, key);
  }
  assert.throws(() => request({...fieldInput(), value: 5}), /INVALID_FIELD_REQUEST/);
  assert.throws(() => request({...fieldInput(), editor: undefined}), /INVALID_EDITOR_URL/);
  assert.throws(() => request({...fieldInput(), editor: FIELD_EDITOR + '?key=1'}), /INVALID_EDITOR_URL/);
  for (const mode of ['update', 'create']) assert.throws(() => request({...fieldInput(), mode}), /INVALID_REQUEST/, mode);
});

// The data mode: a layer's DATA swapped for a theme read from a widget repository at a commit on its origin.
const DATA_FIELDS = {title: {type: 'text', value: 'Wheel'}, color: {type: 'colorpicker', value: '#ffffff'},
  alwaysShow: {type: 'checkbox', value: true}, size: {type: 'number', value: 10}, note: {type: 'text'}};
const THEME = {title: 'Xmas', color: '#ff0000'};
const THEME_PATH = 'themes/christmas.json';
function dataRepo(t, {fields = DATA_FIELDS, theme = THEME, themeText} = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-data-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {encoding: 'utf8'}).trim();
  git('init', '-q'); mkdirSync(join(folder, 'themes'));
  writeFileSync(join(folder, 'fields.json'), JSON.stringify(fields, null, 2));
  writeFileSync(join(folder, THEME_PATH), themeText ?? JSON.stringify(theme, null, 2) + '\n');
  git('add', '.'); git('commit', '-qm', 'fixture');
  const to = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', to);
  return {folder, to, git, fieldsText: JSON.stringify(fields, null, 2)};
}
const short16 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const parsedOr = (text) => { try { return JSON.parse(text); } catch { return null; } };
/**
 * An in-memory editor for the data mode. Each layer has a DATA text, the FIELDS text its Fields tab shows, and the FIELDS
 * whose defaults Done fills into every key the DATA lacks, as the real editor does. Knobs: `late` opens that answer
 * "did not open" while the dialog opens anyway, `never` opens that never open, `writeRefused`, `doneSets` (keys a Done
 * after the write sets), `otherOnDone` (a Done after the write also changes another layer), `saveKeeps`, `saveChanges`.
 */
function dataEditor({layers, late = 0, never = false, writeRefused = false, doneSets = null, otherOnDone = null, saveKeeps = true, saveChanges = null}) {
  const saved = Object.fromEntries(layers.map((layer) => [layer.name, {...layer, data: typeof layer.data === 'string' ? layer.data : JSON.stringify(layer.data)}]));
  let shown = structuredClone(saved);
  let open = null, wrote = false, lateLeft = late;
  const counts = {saveClicks: 0, opens: 0, openCalls: 0, writes: 0, dones: 0};
  const failOpen = (name) => ({ok: false, error: `Open Editor did not open the code editor of "${name}".`});
  const methods = {
    seEditorLoad: () => ({ok: true}),
    'seEditor.ready': () => ({ok: true, hidden: false, rows: 1, missing: [], save: 1}),
    'seEditor.layers': () => ({ok: true, layers: Object.keys(shown)}),
    'seEditor.codeEditorOpen': () => ({ok: true, open: open !== null}),
    'seEditor.open': (name) => {
      counts.openCalls += 1;
      if (open !== null) return {ok: false, error: 'A code editor is already open: close it with seEditor.done() first.'};
      const layer = shown[name];
      if (!layer) return {ok: false, error: `No layer is named "${name}".`};
      if (layer.custom === false) return {ok: false, error: `"${name}" shows no Open Editor button: it may not be a custom widget.`};
      counts.opens += 1;
      if (never) return failOpen(name);
      open = name;
      if (lateLeft > 0) { lateLeft -= 1; return failOpen(name); }
      return {ok: true};
    },
    'seEditor.readData': (spec) => {
      const layer = shown[open];
      const data = parsedOr(layer.data);
      const json = Boolean(data) && typeof data === 'object' && !Array.isArray(data);
      const result = {ok: true, json, keys: json ? Object.keys(data).length : null, hash: short16(layer.data)};
      if (!spec?.theme) return result;
      result.fieldsHash = tabHash('fields', layer.fieldsText);
      if (!json) return result;
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const extra = Object.keys(data).filter((key) => !(key in spec.theme));
      return {...result, themeDiffering: Object.keys(spec.theme).filter((key) => !(key in data) || !same(data[key], spec.theme[key])),
        extra, unknown: extra.filter((key) => !(key in spec.fields)),
        extraNotDefault: extra.filter((key) => key in spec.fields && !(spec.fields[key].has && same(data[key], spec.fields[key].value)))};
    },
    'seEditor.writeData': (text) => {
      if (writeRefused) return {ok: false, error: 'The DATA did not read back as written.'};
      shown[open].data = text; counts.writes += 1; wrote = true;
      return {ok: true, length: text.length, hash: short16(text)};
    },
    'seEditor.done': () => {
      const layer = shown[open];
      const data = parsedOr(layer.data);
      if (data && typeof data === 'object') {
        const missing = Object.keys(layer.fields).filter((key) => !(key in data) && 'value' in layer.fields[key]);
        for (const key of missing) data[key] = layer.fields[key].value;
        if (wrote && doneSets) Object.assign(data, doneSets);
        if (missing.length || (wrote && doneSets)) layer.data = JSON.stringify(data);
      }
      if (wrote && otherOnDone) shown[otherOnDone].data = JSON.stringify({...parsedOr(shown[otherOnDone].data), touched: true});
      counts.dones += 1; open = null;
      return {ok: true};
    }
  };
  return {
    counts,
    saved: () => saved,
    data: (name) => parsedOr(saved[name].data),
    goto: async (url) => { assert.equal(url, FIELD_EDITOR); shown = structuredClone(saved); open = null; wrote = false; },
    setInputFiles: async () => {},
    evaluate: async (fn, argument) => {
      if (typeof fn === 'string') return JSON.stringify({ok: true});
      if (argument?.method) {
        const args = argument.args ?? (argument.argument === undefined ? [] : [argument.argument]);
        return JSON.stringify(methods[argument.method](...args));
      }
      const body = String(fn);
      if (body.includes('location.origin')) return FIELD_EDITOR;
      if (body.includes('createTreeWalker')) return {put: true, saved: false};
      if (body.includes('__seEditorSave')) {
        counts.saveClicks += 1;
        if (saveKeeps) for (const name of Object.keys(shown)) saved[name] = structuredClone(shown[name]);
        if (saveChanges) saveChanges(saved);
        return {ok: true};
      }
      throw new Error('unexpected evaluate');
    }
  };
}
// The wheel layer (custom), another custom layer, and an image layer with no code editor.
function wheelLayers(repo, {data = {title: 'Plain', color: '#ffffff', alwaysShow: true, size: 10}, fieldsText = repo.fieldsText} = {}) {
  return [
    {name: 'Wheel', data, fields: DATA_FIELDS, fieldsText},
    {name: 'Other', data: {a: 1}, fields: {a: {type: 'number', value: 1}}, fieldsText: '{"a":{"type":"number","value":1}}'},
    {name: 'Image', custom: false, data: '', fields: {}, fieldsText: '{}'}
  ];
}
const dataInput = (repo, extra = {}) => ({mode: 'data', editor: FIELD_EDITOR, layer: 'Wheel', repo: repo.folder, to: repo.to, theme: THEME_PATH, reset: [], ...extra});
const checkpointOf = (folder) => JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8'));
const again = (page, folder, approve, action = 'apply') => runEgo(egoRuntime(() => ({page: () => page})),
  {action, input: join(folder, 'request.json'), folder, approve});

test('data mode plans, swaps one layer\'s DATA for the theme with one Save, and no DATA value leaves the page', async (t) => {
  const repo = dataRepo(t);
  const page = dataEditor({layers: wheelLayers(repo), late: 1});
  const {planned, applied, folder} = await fieldRun(t, page, dataInput(repo));
  assert.deepEqual({...planned, plan: undefined, approval: undefined, layers: undefined}, {ok: true, state: 'planned', plan: undefined, approval: undefined, layers: undefined,
    mode: 'data', editor: FIELD_EDITOR, layer: 'Wheel', theme: THEME_PATH, to: repo.to, themeKeys: 2, fillable: ['alwaysShow', 'size', 'note'], reset: [], dropped: [], saveCount: 1});
  assert.deepEqual(planned.layers.map((entry) => [entry.layer, entry.keys]), [['Wheel', 4], ['Other', 1], ['Image', null]]);
  assert.equal(applied.state, 'saved-and-reopened', JSON.stringify(applied));
  assert.equal(page.counts.saveClicks, 1);
  assert.deepEqual(page.data('Wheel'), {title: 'Xmas', color: '#ff0000', alwaysShow: true, size: 10}, 'the theme, and every key outside it at its default');
  assert.deepEqual(page.data('Other'), {a: 1});
  assert.deepEqual(applied.layers.map((entry) => [entry.layer, entry.same]), [['Wheel', true], ['Other', true], ['Image', true]]);
  for (const text of [JSON.stringify(planned), JSON.stringify(applied), readFileSync(join(folder, 'plan.json'), 'utf8'), readFileSync(join(folder, 'checkpoint.json'), 'utf8')]) {
    assert.ok(!text.includes('Plain') && !text.includes('Xmas'), 'no DATA or theme value in the plan, the answers or the checkpoint');
  }
  assert.equal(checkpointOf(folder).phase, 'verified');
  const second = await again(page, folder, planned.approval);
  assert.equal(second.state, 'already-applied', JSON.stringify(second));
  assert.equal(page.counts.saveClicks, 1, 'a second apply finds the theme and does not Save');
  assert.equal((await again(page, folder, planned.approval, 'verify')).state, 'verified-without-save');
});

test('data mode: the approval binds the plan, and the theme and FIELDS are read again at the commit', async (t) => {
  const repo = dataRepo(t);
  const page = dataEditor({layers: wheelLayers(repo)});
  const {applied} = await fieldRun(t, page, dataInput(repo), {tamper: (envelope) => { envelope.data.layers[1].hash = '0'.repeat(16); }});
  assert.equal(applied.error, 'PLAN_APPROVAL_HASH_MISMATCH');
  const other = dataEditor({layers: wheelLayers(repo)});
  const {planned, folder} = await fieldRun(t, other, dataInput(repo), {tamper: () => {}});
  const envelope = JSON.parse(readFileSync(join(folder, 'plan.json'), 'utf8'));
  const themeHash = envelope.data.themeHash;
  envelope.data.themeHash = 'f'.repeat(64); privateJSON(join(folder, 'plan.json'), envelope);
  const changed = await runEgo(egoRuntime(() => assert.fail('must not open UI')), {action: 'apply', input: join(folder, 'request.json'), folder, approve: digest(envelope)});
  assert.equal(changed.error, 'DATA_THEME_CHANGED');
  // The theme as planned, the FIELDS hash not the commit's: the same stop, before the UI opens.
  envelope.data.themeHash = themeHash; envelope.data.fieldsHash = 'f'.repeat(64); privateJSON(join(folder, 'plan.json'), envelope);
  const fields = await runEgo(egoRuntime(() => assert.fail('must not open UI')), {action: 'apply', input: join(folder, 'request.json'), folder, approve: digest(envelope)});
  assert.equal(fields.error, 'DATA_THEME_CHANGED', 'the FIELDS at the commit are hashed again');
  assert.ok(planned.ok);
  assert.deepEqual([page.counts.saveClicks, other.counts.saveClicks, page.counts.writes, other.counts.writes], [0, 1, 0, 1]);
});

test('data mode: the request reads a bounded JSON theme whose keys are FIELDS keys, at a commit on origin', (t) => {
  const repo = dataRepo(t);
  writeFileSync(join(repo.folder, THEME_PATH), JSON.stringify({title: 'Work tree only', bogus: 1}));
  assert.equal(request(dataInput(repo)).theme, THEME_PATH, 'the work tree is never read');
  for (const theme of ['../christmas.json', '/themes/christmas.json', 'themes/./christmas.json', 'themes//christmas.json', 'themes/christmas.txt', 5]) {
    assert.throws(() => request(dataInput(repo, {theme})), /INVALID_DATA_REQUEST/, String(theme));
  }
  for (const reset of [['size', 'size'], ['title'], ['missing'], [1], 'size']) {
    assert.throws(() => request(dataInput(repo, {reset})), /INVALID_DATA_REQUEST/, JSON.stringify(reset));
  }
  assert.deepEqual(request(dataInput(repo, {reset: ['size']})).reset, ['size']);
  assert.throws(() => request(dataInput(repo, {theme: 'themes/missing.json'})), /DATA_THEME_INVALID/);
  assert.throws(() => request(dataInput(dataRepo(t, {theme: [1]}))), /DATA_THEME_INVALID/);
  assert.throws(() => request(dataInput(dataRepo(t, {themeText: JSON.stringify({title: 'x'.repeat(256 * 1024)})}))), /DATA_THEME_INVALID/);
  assert.throws(() => request(dataInput(dataRepo(t, {theme: {title: 'x', bogus: 1}}))), /DATA_THEME_KEY_NOT_IN_FIELDS/);
  assert.throws(() => request(dataInput(repo, {editor: FIELD_EDITOR + '?x=1'})), /INVALID_EDITOR_URL/);
  repo.git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.throws(() => request(dataInput(repo)), /RELEASE_NOT_ON_FETCHED_ORIGIN/);
});

test('data mode: the plan stops on FIELDS not at the commit, a non-JSON DATA, the theme already there, or a key it would reset', async (t) => {
  const repo = dataRepo(t);
  const cases = [
    [{fieldsText: JSON.stringify({...DATA_FIELDS, extra: {type: 'text'}})}, 'DATA_FIELDS_NOT_AT_COMMIT'],
    [{data: 'not json'}, 'DATA_NOT_JSON'],
    [{data: {title: 'Xmas', color: '#ff0000', alwaysShow: true, size: 10}}, 'DATA_ALREADY_HAS_THEME'],
    [{data: {title: 'Plain', alwaysShow: false}}, 'DATA_OUTSIDE_KEYS_NOT_DEFAULT', ['alwaysShow']],
    [{data: {title: 'Plain', note: 'any'}}, 'DATA_OUTSIDE_KEYS_NOT_DEFAULT', ['note']]
  ];
  for (const [layer, error, keys] of cases) {
    const page = dataEditor({layers: wheelLayers(repo, layer)});
    const {planned} = await fieldRun(t, page, dataInput(repo));
    assert.equal(planned.error, error, error);
    assert.deepEqual(planned.keys, keys, `${error} names only the keys outside the theme that are not at their default`);
    assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0], error);
  }
  const page = dataEditor({layers: wheelLayers(repo, {data: {title: 'Plain', alwaysShow: false, junk: 1}})});
  const {planned, applied} = await fieldRun(t, page, dataInput(repo, {reset: ['alwaysShow']}));
  assert.deepEqual([planned.reset, planned.dropped], [['alwaysShow'], ['junk']]);
  assert.equal(applied.state, 'saved-and-reopened', JSON.stringify(applied));
  assert.equal(page.data('Wheel').alwaysShow, true, 'a key listed in reset goes back to its default');
  // Every theme key at its value and the rest at its default, but one key outside FIELDS: not the theme yet.
  const unknown = dataEditor({layers: wheelLayers(repo, {data: {title: 'Xmas', color: '#ff0000', alwaysShow: true, size: 10, junk: 1}})});
  const swapped = await fieldRun(t, unknown, dataInput(repo));
  assert.deepEqual(swapped.planned.dropped, ['junk'], JSON.stringify(swapped.planned));
  assert.equal(swapped.applied.state, 'saved-and-reopened', JSON.stringify(swapped.applied));
  assert.deepEqual(unknown.data('Wheel'), {title: 'Xmas', color: '#ff0000', alwaysShow: true, size: 10}, 'the key outside FIELDS is gone');
});

test('data mode: a baseline or layer list that changed after the plan, or a refused write, stops with no Save', async (t) => {
  const repo = dataRepo(t);
  const changes = [
    [(page) => { page.saved().Other.data = '{"a":2}'; }, 'DATA_BASELINE_CHANGED'],
    [(page) => { page.saved().Wheel.data = '{"title":"Edited"}'; }, 'DATA_BASELINE_CHANGED'],
    [(page) => { page.saved().Added = {...page.saved().Other}; }, 'DATA_LAYERS_CHANGED'],
    // The layer's FIELDS changed after the plan, its DATA did not: the apply reads the Fields tab again.
    [(page) => { page.saved().Wheel.fieldsText = JSON.stringify({...DATA_FIELDS, extra: {type: 'text'}}); }, 'DATA_FIELDS_NOT_AT_COMMIT']
  ];
  for (const [change, error] of changes) {
    const page = dataEditor({layers: wheelLayers(repo)});
    assert.equal((await fieldRun(t, page, dataInput(repo), {tamper: () => change(page)})).applied.error, error);
    assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0], error);
  }
  const page = dataEditor({layers: wheelLayers(repo), writeRefused: true});
  assert.equal((await fieldRun(t, page, dataInput(repo))).applied.error, 'DATA_WRITE_REFUSED');
  assert.equal(page.counts.saveClicks, 0);
});

test('data mode: the reopened layers are checked before Save, and a Done that changes them stops it', async (t) => {
  const repo = dataRepo(t);
  const cases = [
    [{doneSets: {title: 'Other title'}}, 'DATA_PRESAVE_MISMATCH'],
    [{doneSets: {size: 99}}, 'DATA_PRESAVE_MISMATCH'],
    [{otherOnDone: 'Other'}, 'DATA_OTHER_LAYER_CHANGED']
  ];
  for (const [knobs, error] of cases) {
    const page = dataEditor({layers: wheelLayers(repo), ...knobs});
    const {applied, folder} = await fieldRun(t, page, dataInput(repo));
    assert.equal(applied.error, error, JSON.stringify(knobs));
    assert.deepEqual([page.counts.saveClicks, page.counts.writes, existsSync(join(folder, 'checkpoint.json'))], [0, 1, false], error);
  }
});

test('data mode: a Save that is not kept, or that changes another layer, stops with no second Save', async (t) => {
  const repo = dataRepo(t);
  const page = dataEditor({layers: wheelLayers(repo), saveKeeps: false});
  const {applied, folder, planned} = await fieldRun(t, page, dataInput(repo));
  assert.equal(applied.error, 'DATA_NOT_SAVED_NO_RETRY', JSON.stringify(applied));
  assert.equal(checkpointOf(folder).phase, 'save-intent');
  assert.equal((await again(page, folder, planned.approval)).error, 'SAVE_UNCERTAIN_RECONCILE_NO_RETRY');
  assert.equal((await again(page, folder, planned.approval, 'verify')).error, 'DATA_NOT_SAVED_NO_RETRY');
  assert.deepEqual([page.counts.saveClicks, page.counts.writes], [1, 1], 'resuming past the save intent only reads');
  const touched = dataEditor({layers: wheelLayers(repo), saveChanges: (saved) => { saved.Other.data = '{"a":3}'; }});
  assert.equal((await fieldRun(t, touched, dataInput(repo))).applied.error, 'DATA_OTHER_LAYER_CHANGED_NO_RETRY');
  assert.equal(touched.counts.saveClicks, 1);
});

test('data mode: a save intent whose Save was kept resumes by reading only', async (t) => {
  const repo = dataRepo(t);
  const page = dataEditor({layers: wheelLayers(repo)});
  const {folder, planned} = await fieldRun(t, page, dataInput(repo));
  const presave = checkpointOf(folder).presave;
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'save-intent', presave});
  const resumed = await again(page, folder, planned.approval);
  assert.equal(resumed.state, 'already-applied', JSON.stringify(resumed));
  assert.deepEqual([page.counts.saveClicks, checkpointOf(folder).phase], [1, 'verified']);
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'save-intent', presave: '0'.repeat(16)});
  assert.equal((await again(page, folder, planned.approval)).error, 'SAVE_UNCERTAIN_RECONCILE_NO_RETRY', 'the hash read before Save must come back');
  assert.equal(page.counts.saveClicks, 1);
});

test('data mode: verify stops on a layer without the theme, a DATA not the one read before Save, another layer or the layer list changed', async (t) => {
  const repo = dataRepo(t);
  // A Save that was not kept, and a save intent with no hash read before Save: the layer's own DATA must hold the theme.
  const lost = dataEditor({layers: wheelLayers(repo), saveKeeps: false});
  const unsaved = await fieldRun(t, lost, dataInput(repo));
  privateJSON(join(unsaved.folder, 'checkpoint.json'), {phase: 'save-intent'});
  assert.equal((await again(lost, unsaved.folder, unsaved.planned.approval, 'verify')).error, 'DATA_NOT_SAVED_NO_RETRY', 'a layer without the theme');
  const page = dataEditor({layers: wheelLayers(repo)});
  const {folder, planned} = await fieldRun(t, page, dataInput(repo));
  const presave = checkpointOf(folder).presave;
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'save-intent', presave: '0'.repeat(16)});
  assert.equal((await again(page, folder, planned.approval, 'verify')).error, 'DATA_NOT_SAVED_NO_RETRY', 'the theme, but not the DATA read before Save');
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'save-intent', presave});
  page.saved().Other.data = '{"a":2}';
  assert.equal((await again(page, folder, planned.approval, 'verify')).error, 'DATA_OTHER_LAYER_CHANGED_NO_RETRY');
  page.saved().Other.data = '{"a":1}';
  page.saved().Added = {...page.saved().Other};
  assert.equal((await again(page, folder, planned.approval, 'verify')).error, 'DATA_LAYERS_CHANGED');
  assert.equal(checkpointOf(folder).phase, 'save-intent', 'a verify that stops settles nothing');
  assert.deepEqual([lost.counts.saveClicks, lost.counts.writes, page.counts.saveClicks, page.counts.writes], [1, 1, 1, 1], 'verify never writes or saves');
});

test('data mode: resume-note stops with DATA_HAS_NO_NOTE, as a field write stops with FIELD_HAS_NO_NOTE', (t) => {
  const publish = fileURLToPath(new URL('../../skills/se-widget-studio/scripts/se-editor-publish.mjs', import.meta.url));
  for (const [mode, error] of [['data', 'DATA_HAS_NO_NOTE'], ['field', 'FIELD_HAS_NO_NOTE']]) {
    const folder = mkdtempSync(join(tmpdir(), 'se-ego-noteless-'));
    t.after(() => rmSync(folder, {recursive: true, force: true}));
    privateJSON(join(folder, 'plan.json'), {version: 1, request: {mode}});
    const run = spawnSync(process.execPath, [publish, 'resume-note', '--out', folder, '--approve', 'a'.repeat(64)], {encoding: 'utf8'});
    assert.deepEqual([run.status, JSON.parse(run.stdout)], [1, {ok: false, state: 'stopped', error}], run.stderr);
    assert.ok(!existsSync(join(folder, 'publication.lock')), 'the lock is released');
  }
});

test('data mode: a code editor that opens late counts as opened; only "did not open" is asked again, three times at most', async (t) => {
  const repo = dataRepo(t);
  const late = dataEditor({layers: wheelLayers(repo), late: 1});
  await late.goto(FIELD_EDITOR);
  assert.deepEqual(await openLayer(late, 'Wheel', {retryMs: 0}), {custom: true, attempts: 1});
  assert.equal(late.counts.opens, 1, 'Open Editor is clicked once');
  const never = dataEditor({layers: wheelLayers(repo), never: true});
  await never.goto(FIELD_EDITOR);
  await assert.rejects(openLayer(never, 'Wheel', {retryMs: 0}), /LAYER_MISSING_OR_AMBIGUOUS/);
  assert.equal(never.counts.opens, 3);
  const missing = dataEditor({layers: wheelLayers(repo)});
  await missing.goto(FIELD_EDITOR);
  await assert.rejects(openLayer(missing, 'Nope', {retryMs: 0}), /LAYER_MISSING_OR_AMBIGUOUS/);
  assert.equal(missing.counts.openCalls, 1, 'a missing layer is not asked for again');
  await assert.rejects(openLayer(missing, 'Nope', {retryMs: 0, attempts: 1}), /LAYER_MISSING_OR_AMBIGUOUS/);
  assert.deepEqual(await openLayer(missing, 'Image', {retryMs: 0}), {custom: false, attempts: 1});
  assert.equal(missing.counts.opens, 0);
});

test('field mode: a field that already holds the value at apply is reported applied, and a planned checkpoint is not verified', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}])});
  // Someone wrote the value by hand between the plan and the apply: no Save happened through this plan.
  const {applied, folder} = await fieldRun(t, page, fieldInput(), {tamper: () => { page.saved()['Custom widget'][0].value = 'x, y'; }});
  assert.deepEqual([applied.state, applied.reread], ['already-applied', 'x, y'], JSON.stringify(applied));
  assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0]);
  assert.equal(checkpointAt(join(folder, 'checkpoint.json')).phase, 'planned', 'only a save intent becomes verified');
});

test('field mode: a Save never confirmed stops at its save intent, and a later apply never clicks Save again', async (t) => {
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), saveKeeps: false, unconfirmed: true});
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-field-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  privateJSON(join(folder, 'request.json'), fieldInput());
  const runtime = egoRuntime(() => ({page: () => page}));
  const config = {input: join(folder, 'request.json'), folder};
  const planned = await runEgo(runtime, {...config, action: 'plan'});
  assert.equal(planned.state, 'planned', JSON.stringify(planned));
  const envelope = JSON.parse(readFileSync(join(folder, 'plan.json'), 'utf8'));
  const checkpointFile = join(folder, 'checkpoint.json');
  await page.goto(FIELD_EDITOR);
  await assert.rejects(applyField(page, envelope, checkpointAt(checkpointFile), (value) => privateJSON(checkpointFile, value), {confirmMs: 0, intervalMs: 0}),
    /SAVE_NOT_CONFIRMED_NO_RETRY/);
  assert.equal(page.counts.saveClicks, 1);
  assert.equal(checkpointAt(checkpointFile).phase, 'save-intent', 'an unconfirmed Save stays at its save intent');
  const again = await runEgo(runtime, {...config, action: 'apply', approve: planned.approval});
  assert.equal(again.error, 'SAVE_UNCERTAIN_RECONCILE_NO_RETRY', JSON.stringify(again));
  assert.equal(page.counts.saveClicks, 1, 'a later apply never clicks Save again');
  assert.equal(checkpointAt(checkpointFile).phase, 'save-intent');
  // The Save landed after all: the next apply reads it back and settles the save intent, still with no Save.
  page.saved()['Custom widget'][0].value = 'x, y';
  const landed = await runEgo(runtime, {...config, action: 'apply', approve: planned.approval});
  assert.equal(landed.state, 'already-applied', JSON.stringify(landed));
  assert.equal(page.counts.saveClicks, 1);
  assert.equal(checkpointAt(checkpointFile).phase, 'verified');
});

// The publication entry point as the reference gives it for a field write, with a fake ego-browser on PATH that runs the
// Ego script against the in-memory field editor above (rebuilt from its source in that process).
const publishEntry = fileURLToPath(new URL('../../skills/se-widget-studio/scripts/se-editor-publish.mjs', import.meta.url));
const egoRuntimeURL = new URL('../fixtures/se-editor/ego-runtime.mjs', import.meta.url).href;
function fieldEgo(t) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-publish-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const bin = join(folder, 'bin'); mkdirSync(bin);
  const runner = join(folder, 'fake-ego.mjs');
  writeFileSync(runner, `import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {egoRuntime} from ${JSON.stringify(egoRuntimeURL)};
const FIELD_EDITOR = ${JSON.stringify(FIELD_EDITOR)};
${fieldEditor.toString()}
const page = fieldEditor({fields: {'Custom widget': [{label: 'Items', value: 'a, b'}]}});
const ego = egoRuntime(() => ({page: () => page}));
for (const name of ['taskSpace', 'profiles', 'listTaskSpaces']) globalThis[name] = ego[name];
process.on('exit', () => writeFileSync(${JSON.stringify(join(folder, 'opened.json'))}, JSON.stringify(ego.opened)));
const script = ${JSON.stringify(join(folder, 'script.mjs'))};
writeFileSync(script, readFileSync(0, 'utf8'));
await import(pathToFileURL(script).href);
`);
  writeFileSync(join(bin, 'ego-browser'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner)}\n`);
  chmodSync(join(bin, 'ego-browser'), 0o755);
  const env = {...process.env, PATH: bin + ':' + process.env.PATH};
  const publish = (...args) => {
    const run = spawnSync(process.execPath, [publishEntry, ...args], {encoding: 'utf8', env});
    return {status: run.status, printed: JSON.parse(run.stdout.trim())};
  };
  /** The profile of each space the last call opened. */
  const profiles = () => JSON.parse(readFileSync(join(folder, 'opened.json'), 'utf8')).map(([, profile]) => profile);
  return {folder, publish, profiles};
}

test('publish: a field plan needs no --vault or --scope, apply hands the approval to Ego, resume-note refuses it', (t) => {
  const {folder, publish} = fieldEgo(t);
  const input = join(folder, 'request.json'); privateJSON(input, fieldInput());
  const out = join(folder, 'field');
  const planned = publish('plan', '--input', input, '--out', out);
  assert.deepEqual([planned.status, planned.printed.state, planned.printed.mode, planned.printed.old], [0, 'planned', 'field', 'a, b'], JSON.stringify(planned));
  assert.ok(!existsSync(join(out, 'note-plan.json')), 'a field plan writes no note plan');
  const refused = publish('apply', '--out', out, '--approve', 'b'.repeat(64));
  assert.deepEqual([refused.status, refused.printed.error], [1, 'PLAN_APPROVAL_HASH_MISMATCH'], 'the Ego process checks the approval');
  const applied = publish('apply', '--out', out, '--approve', planned.printed.approval);
  assert.deepEqual([applied.status, applied.printed.state, applied.printed.reread], [0, 'saved-and-reopened', 'x, y'], JSON.stringify(applied));
  assert.equal(JSON.parse(readFileSync(join(out, 'checkpoint.json'), 'utf8')).phase, 'verified');
  const note = publish('resume-note', '--out', out, '--approve', planned.printed.approval);
  assert.deepEqual([note.status, note.printed], [1, {ok: false, state: 'stopped', error: 'FIELD_HAS_NO_NOTE'}]);
  assert.ok(!existsSync(join(out, 'publication.lock')), 'the lock is released');
});

test('publish: an update plan without --vault or --scope still stops with the usage error', (t) => {
  const {folder, publish} = fieldEgo(t);
  const input = join(folder, 'request.json');
  privateJSON(input, {mode: 'update', product: 'Fixture', repo: folder, from: 'a'.repeat(40), to: 'b'.repeat(40), editor: FIELD_EDITOR, layers: ['Custom widget']});
  const usage = {ok: false, state: 'stopped', error: 'USAGE_PLAN_INPUT_VAULT_SCOPE_OUT_OR_APPLY_APPROVE_WRITER'};
  for (const extra of [[], ['--scope', 'Products'], ['--vault', folder]]) {
    const out = join(folder, `update-${extra.length ? extra[0].slice(2) : 'none'}`);
    const run = publish('plan', '--input', input, '--out', out, ...extra);
    assert.deepEqual([run.status, run.printed], [1, usage], extra.join(' '));
    assert.ok(!existsSync(out), 'nothing is created before the usage check');
  }
});

test('publish: export needs no vault or approval, keeps DATA private and refuses an existing destination', (t) => {
  const {folder, publish} = fieldEgo(t);
  const input = join(folder, 'request.json');
  privateJSON(input, {mode: 'export', editor: FIELD_EDITOR});
  const out = join(folder, 'export');
  const run = () => publish('export', '--input', input, '--out', out);
  const {status, printed} = run();
  assert.deepEqual([status, printed.state, printed.saveCount], [0, 'exported', 0]);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')), printed);
  assert.doesNotMatch(JSON.stringify(printed), /private/);
  assert.equal(readFileSync(join(out, 'layer-1', 'data.json'), 'utf8'), '{"private":true}');
  assert.equal(run().printed.error, 'NEW_EXPORT_FOLDER_REQUIRED');
});

test('a size or position reads as shown, with or without its thousands separators, and nothing else reads as a number', () => {
  assert.deepEqual(['0', '-12', '1000', '1,000', '-1,234,567'].map(axisNumber), [0, -12, 1000, 1000, -1234567]);
  assert.deepEqual(['', '1,00', '1,0000', ',100', '12.5', '1 000', 'auto', '1,000px'].map(axisNumber), Array(8).fill(null));
});

// The Ego profile (#124): Ego opens a space without one in a profile of its own choosing, which may be signed out.
const spaceName = (kind, folder) => `SE ${kind} ${digest({folder}).slice(0, 16)}`;
/** One request file in a folder of its own, and `run` for each action on it. */
function profileTask(t, input, ego) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'se-ego-profile-')));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const write = (value) => privateJSON(join(folder, 'request.json'), value);
  write(input);
  return {folder, write, run: (action, approve) => runEgo(ego, {action, input: join(folder, 'request.json'), folder, approve})};
}
const itemsEditor = () => fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}])});
const exportInput = {mode: 'export', editor: FIELD_EDITOR};
const privateInput = {mode: 'private-test', editor: FIELD_EDITOR, editorSource: 'owner', widget: tmpdir(), events: ['gift']};

test('profile: plan, apply and verify open their space in the default profile, or in the one the request names', async (t) => {
  for (const profile of [undefined, 'Profile 1']) {
    const page = itemsEditor();
    const ego = egoRuntime(() => ({page: () => page}));
    const {folder, run} = profileTask(t, {...fieldInput(), ...(profile && {profile})}, ego);
    const planned = await run('plan');
    assert.equal(planned.state, 'planned', JSON.stringify(planned));
    const envelope = JSON.parse(readFileSync(planned.plan, 'utf8'));
    assert.equal(envelope.request.profile, profile);
    assert.equal(Object.hasOwn(envelope.request, 'profile'), Boolean(profile), 'a plan binds a profile only when the request names one');
    assert.equal((await run('apply', planned.approval)).state, 'saved-and-reopened');
    assert.equal((await run('verify', planned.approval)).ok, true);
    assert.deepEqual(ego.opened, Array(3).fill([spaceName('publish', folder), profile ?? 'Default']));
  }
});
test('profile: export opens its space in the default profile, or in the one the request names', async (t) => {
  for (const profile of [undefined, 'Profile 1']) {
    const page = itemsEditor();
    const ego = egoRuntime(() => ({page: () => page}));
    const {folder, run} = profileTask(t, {...exportInput, ...(profile && {profile})}, ego);
    const result = await run('export');
    assert.equal(result.state, 'exported', JSON.stringify(result));
    assert.deepEqual(ego.opened, [[spaceName('export', folder), profile ?? 'Default']]);
  }
});
test('profile: an unknown one stops every mode by name with no space opened, and a value that is no id is refused', async (t) => {
  for (const [action, input] of [['private-test', privateInput], ['export', exportInput], ['plan', fieldInput()]]) {
    const ego = egoRuntime(() => assert.fail('must not open UI'));
    const {write, run} = profileTask(t, {...input, profile: 'Profile 99'}, ego);
    const unknown = await run(action);
    assert.deepEqual([unknown.ok, unknown.state, unknown.error, unknown.keys], [false, 'stopped', 'EGO_PROFILE_NOT_FOUND', ['Profile 99']], action);
    for (const profile of ['', ' ', 1, null]) {
      write({...input, profile});
      assert.equal((await run(action)).error, 'EGO_PROFILE_INVALID', `${action} ${JSON.stringify(profile)}`);
    }
    assert.deepEqual(ego.opened, [], action);
  }
});
test('profile: a stopped publication resumes in its own space, and a space of that name in another profile is left alone', async (t) => {
  const page = itemsEditor();
  const ego = egoRuntime(() => ({page: () => page}));
  const {folder, run} = profileTask(t, fieldInput(), ego);
  const planned = await run('plan');
  const name = spaceName('publish', folder);
  const {goto} = page;
  page.goto = async () => { throw new Error('page crashed'); };
  assert.equal((await run('apply', planned.approval)).error, 'EGO_OR_UI_INCONCLUSIVE');
  assert.deepEqual(ego.spaces, [{name, profileId: 'Default'}], 'a stop leaves its space open');
  page.goto = goto;
  const resumed = await run('apply', planned.approval);
  assert.equal(resumed.state, 'saved-and-reopened', JSON.stringify(resumed));
  assert.deepEqual(ego.opened, [[name, 'Default'], [name, 'Default'], [name, 'resumed']]);
  ego.spaces.push({name, profileId: 'Profile 1'});
  const other = await run('verify', planned.approval);
  assert.deepEqual([other.ok, other.error, other.keys], [false, 'EGO_PROFILE_MISMATCH', ['Default', 'Profile 1']]);
  assert.equal(ego.opened.length, 3, 'the other profile\'s space is not opened');
  assert.deepEqual(ego.spaces, [{name, profileId: 'Profile 1'}]);
});
test('profile: apply and verify use the approved plan\'s profile, never an edited request', async (t) => {
  for (const [planProfile, edited, expected] of [['Profile 1', 'Default', 'Profile 1'], [undefined, 'Profile 1', 'Default']]) {
    const page = itemsEditor();
    const ego = egoRuntime(() => ({page: () => page}));
    const {write, run} = profileTask(t, {...fieldInput(), ...(planProfile && {profile: planProfile})}, ego);
    const planned = await run('plan');
    write({...fieldInput(), profile: edited});
    assert.equal((await run('apply', planned.approval)).state, 'saved-and-reopened');
    assert.equal((await run('verify', planned.approval)).ok, true);
    assert.deepEqual(ego.opened.map(([, profile]) => profile), Array(3).fill(expected));
  }
});
test('profile: update and create requests keep it in the plan the approval binds', (t) => {
  const {folder, spec} = fixture(t);
  const update = {mode: 'update', product: 'Fixture', repo: folder, from: spec.to, to: spec.to, editor: FIELD_EDITOR, layers: ['Custom widget']};
  for (const input of [spec, update]) {
    assert.equal(request({...input, profile: 'Profile 1'}).profile, 'Profile 1', input.mode);
    assert.ok(!Object.hasOwn(request(input), 'profile'), input.mode);
  }
});
test('publish: the real entry point hands Ego\'s profiles over, and the request\'s profile reaches plan, apply and export', (t) => {
  const {folder, publish, profiles} = fieldEgo(t);
  const input = join(folder, 'request.json');
  for (const [profile, expected] of [[undefined, 'Default'], ['Profile 1', 'Profile 1']]) {
    const named = profile && {profile};
    const out = join(folder, 'field ' + expected);
    privateJSON(input, {...fieldInput(), ...named});
    const planned = publish('plan', '--input', input, '--out', out);
    assert.deepEqual([planned.printed.state, profiles()], ['planned', [expected]], JSON.stringify(planned));
    const applied = publish('apply', '--out', out, '--approve', planned.printed.approval);
    assert.deepEqual([applied.printed.state, profiles()], ['saved-and-reopened', [expected]], JSON.stringify(applied));
    privateJSON(input, {...exportInput, ...named});
    const exported = publish('export', '--input', input, '--out', join(folder, 'export ' + expected));
    assert.deepEqual([exported.printed.state, profiles()], ['exported', [expected]], JSON.stringify(exported));
  }
});
