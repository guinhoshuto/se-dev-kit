import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {geometry, request, runEgo, egoAnswer, answerMark} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {digest, privateJSON, editorURL, validateUploads, openLayer, applyField, checkpointAt} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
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
test('create navigates the unique noopener link in the task page and fences an uncertain Start', async (t) => {
  const {folder, spec} = fixture(t);
  const input = join(folder, 'request.json'); privateJSON(input, spec);
  const envelope = {request: request(spec), code: {}, layers: spec.layers};
  privateJSON(join(folder, 'plan.json'), envelope);
  const config = {action: 'apply', input, folder, approve: digest(envelope)};
  const phase = () => checkpointAt(join(folder, 'checkpoint.json')).phase;
  const dashboard = 'https://streamelements.com/dashboard/overlays';
  const create = 'https://streamelements.com/overlay/new/editor?er=1';
  const visits = [], starts = [];
  let location, clicks = 0, redirect = false, ambiguous = false;
  const visible = (textContent) => ({textContent, getClientRects: () => [1]});
  const link = {...visible('New overlay'), tagName: 'A', href: create, target: '_blank',
    rel: 'noopener noreferrer', click: () => { clicks++; }};
  const document = {querySelectorAll: selector => {
    if (selector === '#account') return [visible(spec.destination.text)];
    if (location.href === dashboard) return ambiguous ? [link, link] : [link];
    return [{...visible('Start'), click: () => starts.push([location.href, phase()])}];
  }};
  const page = {
    goto: async url => { visits.push([url, phase()]); location = new URL(redirect && url === create ? spec.defaultPage : url); },
    evaluate: async (fn, arg) => runInNewContext('(' + fn + ')(arg)', {document, location, arg}),
    waitForFunction: async fn => { if (!await page.evaluate(fn)) throw Error('timeout'); },
    waitForSelector: async () => { throw Error('lost after Start'); },
  };
  const runtime = {taskSpace: async () => ({page: label => label === 'p1' ? page : undefined})};
  const apply = () => runEgo(runtime, config);
  link.href = create.replace('.com/', '.com.invalid/');
  assert.equal((await apply()).error, 'INVALID_CREATE_LINK');
  assert.deepEqual(visits, [[dashboard, 'planned']]);
  link.href = create;
  ambiguous = true;
  assert.equal((await apply()).error, 'INVALID_CREATE_LINK');
  ambiguous = false;
  redirect = true;
  const changed = await apply();
  assert.equal(changed.stage, 'OPEN_CREATE');
  assert.equal(changed.error, 'CREATE_TARGET_CHANGED');
  assert.deepEqual(starts, []);
  assert.equal(phase(), 'planned');
  redirect = false;
  const lost = await apply();
  assert.equal(lost.stage, 'START_CREATE');
  assert.equal(lost.error, 'EGO_OR_UI_INCONCLUSIVE');
  assert.equal(clicks, 0);
  assert.deepEqual(visits.slice(-2), [[dashboard, 'planned'], [link.href, 'planned']]);
  assert.deepEqual(starts, [[link.href, 'create-intent']]);
  assert.equal(phase(), 'create-intent');
  const count = visits.length;
  assert.equal((await apply()).error, 'CREATE_ID_UNCERTAIN_RECONCILE');
  assert.equal(visits.length, count);
  assert.equal(starts.length, 1);
});
test('create uncertain allocation and altered authorized plan stop before another UI action', async (t) => {
  const {folder, spec} = fixture(t);
  const input = join(folder, 'request.json'); privateJSON(input, spec);
  const envelope = {request: request(spec), code: {}, layers: spec.layers};
  privateJSON(join(folder, 'plan.json'), envelope);
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'create-intent'});
  const runtime = {taskSpace: async () => ({page: () => ({}), spaceId: 42})};
  let result = await runEgo(runtime, {action: 'apply', input, folder, approve: digest(envelope)});
  assert.equal(result.error, 'CREATE_ID_UNCERTAIN_RECONCILE');
  result = await runEgo({taskSpace: () => assert.fail('must not open UI')}, {action: 'apply', input, folder, approve: 'wrong'});
  assert.equal(result.error, 'PLAN_APPROVAL_HASH_MISMATCH');
  writeFileSync(spec.zip, 'changed');
  result = await runEgo({taskSpace: () => assert.fail('must not open UI')}, {action: 'apply', input, folder, approve: digest(envelope)});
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
globalThis.taskSpace = () => { throw new Error('UI_MUST_NOT_OPEN'); };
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
async function fieldRun(t, page, input, {tamper} = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-field-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  privateJSON(join(folder, 'request.json'), input);
  const runtime = {taskSpace: async () => ({page: () => page, finish: async () => {}})};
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
  const again = await runEgo({taskSpace: async () => ({page: () => page, finish: async () => {}})}, {action: 'apply', input: join(folder, 'request.json'), folder, approve: planned.approval});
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
    [fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}]), status: {Items: 'cut'}}), 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW'],
    [fieldEditor({fields: oneLayer([{label: 'Items', value: 'a'}]), status: {Items: 'not found'}}), 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW']
  ];
  for (const [page, error] of cases) {
    const {planned} = await fieldRun(t, page, fieldInput());
    assert.equal(planned.error, error);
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
  const again = await runEgo({taskSpace: async () => ({page: () => page, finish: async () => {}})}, {action: 'apply', input: join(folder, 'request.json'), folder, approve: planned.approval});
  assert.equal(again.error, 'SAVE_UNCERTAIN_RECONCILE_NO_RETRY', 'a save-intent checkpoint never clicks Save again');
  assert.equal(page.counts.saveClicks, 1);
});

test('field mode: a label cut between the plan and the apply stops with no write and no Save', async (t) => {
  const status = {};
  const page = fieldEditor({fields: oneLayer([{label: 'Items', value: 'a, b'}]), status});
  const {planned, applied} = await fieldRun(t, page, fieldInput(), {tamper: () => { status.Items = 'cut'; }});
  assert.equal(planned.state, 'planned');
  assert.equal(applied.error, 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', JSON.stringify(applied));
  assert.deepEqual([page.counts.saveClicks, page.counts.writes], [0, 0]);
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
  const runtime = {taskSpace: async () => ({page: () => page, finish: async () => {}})};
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
const again = (page, folder, approve, action = 'apply') => runEgo({taskSpace: async () => ({page: () => page, finish: async () => {}})},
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
  const changed = await runEgo({taskSpace: () => assert.fail('must not open UI')}, {action: 'apply', input: join(folder, 'request.json'), folder, approve: digest(envelope)});
  assert.equal(changed.error, 'DATA_THEME_CHANGED');
  // The theme as planned, the FIELDS hash not the commit's: the same stop, before the UI opens.
  envelope.data.themeHash = themeHash; envelope.data.fieldsHash = 'f'.repeat(64); privateJSON(join(folder, 'plan.json'), envelope);
  const fields = await runEgo({taskSpace: () => assert.fail('must not open UI')}, {action: 'apply', input: join(folder, 'request.json'), folder, approve: digest(envelope)});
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
  const runtime = {taskSpace: async () => ({page: () => page, finish: async () => {}})};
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
function fieldEgo(t) {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-publish-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const bin = join(folder, 'bin'); mkdirSync(bin);
  const runner = join(folder, 'fake-ego.mjs');
  writeFileSync(runner, `import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const FIELD_EDITOR = ${JSON.stringify(FIELD_EDITOR)};
${fieldEditor.toString()}
const page = fieldEditor({fields: {'Custom widget': [{label: 'Items', value: 'a, b'}]}});
globalThis.taskSpace = async () => ({page: () => page, finish: async () => {}});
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
  return {folder, publish};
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

test('created editor waits for hydration, confirms the name and adds the described Custom widget only once', async t => {
  const {folder, spec} = fixture(t), input = join(folder, 'request.json'), file = join(folder, 'checkpoint.json');
  const envelope = {request: request(spec), code: {}, layers: spec.layers}, editor = spec.defaultPage;
  privateJSON(input, spec); privateJSON(join(folder, 'plan.json'), envelope); privateJSON(file, {phase: 'created', editor});
  const actions = [], field = {value: 'Unnamed overlay', type: 'text', getClientRects: () => [1]};
  const titles = ['Add Widget', 'Static / Custom', 'Custom widgetBuild custom widgets using HTML, CSS and JavaScript'];
  let hydrated = false;
  const document = {querySelector: () => null, querySelectorAll: sel => sel.startsWith('input') ? (hydrated ? [field] : []) : [{
    getClientRects: () => [1], matches: () => true, textContent: titles[actions.length - 2] || 'Position, size and style',
    click: () => actions.push('click'), getAttribute: () => 'true'
  }]};
  const page = {
    goto: async url => assert.equal(url, editor),
    evaluate: async (fn, arg) => runInNewContext('(' + fn + ')(arg)', {document, location: new URL(editor), arg}),
    waitForFunction: async (fn, arg) => {
      if (!arg) throw new Error('FIXTURE_GEOMETRY_BOUNDARY');
      if (!hydrated) { assert.equal(await page.evaluate(fn, arg), false); hydrated = true; }
      assert.equal(await page.evaluate(fn, arg), true);
    },
    fill: async (sel, value) => { actions.push(value); },
    press: async (sel, key) => { actions.push(key); field.value = actions[0]; }
  };
  const apply = () => runEgo({taskSpace: async () => ({page: () => page})}, {action: 'apply', folder, input, approve: digest(envelope)});
  assert.equal((await apply()).error, 'FIXTURE_GEOMETRY_BOUNDARY');
  assert.deepEqual(actions, [spec.name, 'Enter', 'click', 'click', 'click']);
  assert.equal(checkpointAt(file).phase, 'configure-intent');
  assert.equal((await apply()).error, 'CREATE_CONFIGURATION_UNCERTAIN_RECONCILE');
  assert.equal(actions.length, 5);
});

test('named recovery checks identity and emptiness and never dispatches twice after a lost layer click', async t => {
  const {folder, spec} = fixture(t), input = join(folder, 'request.json'), file = join(folder, 'checkpoint.json');
  const envelope = {request: request(spec), code: {}, layers: spec.layers}, editor = spec.defaultPage;
  privateJSON(input, spec); privateJSON(join(folder, 'plan.json'), envelope);
  const config = {action: 'apply', folder, input, approve: digest(envelope), named: editor};
  const clicks = [];
  let empty = false, cardName = spec.name;
  const doc = {
    body: {innerText: 'Start building your stream by adding a widget'},
    querySelector: sel => sel.includes('Undo') ? {disabled: true} : empty ? null : {},
    getElementById: () => ({innerText: 'Add widget'}),
    querySelectorAll: sel => sel.startsWith('[role=dialog]') ? (clicks.length ? [{getAttribute: () => 'heading'}] : []) :
      [{type: 'text', value: spec.name, getClientRects: () => [1]}]
  };
  const page = {
    evaluate: async (fn, arg) => runInNewContext('(' + fn + ')(arg)', {document: doc, location: new URL(editor), arg}),
    waitForFunction: async (fn, arg) => {
      if (!arg) throw new Error('LAYER_NOT_READY');
      assert.equal(await page.evaluate(fn, arg), true);
    },
    waitForSelector: async () => {},
    click: async sel => {
      clicks.push(sel);
      if (sel.includes('Build custom widgets')) {
        assert.equal(checkpointAt(file).named.steps.at(-1), 'ADD_INTENT');
        throw new Error('LOST_LAYER_RESPONSE');
      }
    }
  };
  const dashboard = {evaluate: async (fn, arg) => runInNewContext('(' + fn + ')(arg)', {arg, document: {
    links: [{...new URL(editor), origin: new URL(editor).origin, pathname: new URL(editor).pathname, textContent: 'Edit',
      parentElement: {parentElement: {parentElement: {innerText: cardName + '\n1080p · Edited Dec 17'}}}}],
    querySelectorAll: () => [{textContent: spec.destination.text, getClientRects: () => [1]}]
  }})};
  const runtime = {taskSpace: async () => ({page: label => label === 'p1' ? page : dashboard,
    tabs: async () => [{openedBy: 'agent', url: 'https://streamelements.com/dashboard/overlays', label: 'p2'}]})};
  const apply = () => runEgo(runtime, config);
  assert.equal((await apply()).error, 'NAMED_EDITOR_MISMATCH');
  privateJSON(file, {phase: 'save-intent', editor});
  assert.equal((await apply()).error, 'NAMED_CHECKPOINT_MISMATCH');
  privateJSON(file, {phase: 'configure-intent', editor});
  cardName = 'Another overlay';
  assert.equal((await apply()).error, 'NAMED_CARD_MISMATCH');
  cardName = spec.name;
  assert.equal((await apply()).error, 'NAMED_EDITOR_NOT_EMPTY');
  assert.equal(clicks.length, 0);
  empty = true;
  assert.equal((await apply()).error, 'LOST_LAYER_RESPONSE');
  assert.equal((await runEgo(runtime, {...config, named: undefined})).error, 'NAMED_RESUME_REQUIRED');
  assert.equal((await runEgo(runtime, {...config, named: undefined, action: 'verify'})).error, 'NAMED_RESUME_REQUIRED');
  assert.equal((await apply()).error, 'LAYER_NOT_READY');
  assert.equal(clicks.length, 3);
  assert.equal(checkpointAt(file).phase, 'configure-intent');
});

test('geometry uses only the four aria-labelled textboxes inside the expanded position panel', async () => {
  const fields = new Map(['Width', 'Height', 'Left', 'Top'].map((key, i) =>
    ['input[aria-label="' + key + '"]', {value: ['290', '180', '0', '0'][i], type: 'text', getClientRects: () => [1]}]));
  const header = {textContent: 'Position, size and style', getClientRects: () => [1], getAttribute: () => 'true'};
  let inside = false;
  const document = {querySelectorAll: s => [fields.get(s) || header], querySelector: s => fields.get(s) || header,
    getElementById: () => ({contains: () => inside})};
  const page = {
    evaluate: async (fn, arg) => runInNewContext('(' + fn + ')(arg)', {document, arg}),
    waitForFunction: async (fn, arg) => { if (!await page.evaluate(fn, arg)) throw Error('unconfirmed'); },
    fill: async (s, value) => { fields.get(s).value = value; },
    press: async (s, key) => assert.equal(key, 'Tab')
  };
  const spec = {width: 960, height: 540, left: 480, top: 270};
  await assert.rejects(geometry(page, spec, true), /unconfirmed/);
  inside = true;
  await geometry(page, spec, true);
  assert.deepEqual([...fields.values()].map(x => x.value), ['960', '540', '480', '270']);
  await geometry(page, spec, false);
});
