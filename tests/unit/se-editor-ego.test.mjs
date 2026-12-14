import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {request, runEgo, egoAnswer, answerMark} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {digest, privateJSON, editorURL, validateUploads} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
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
// shows 1500 as "1,500"); `setRefuses`, `saveRefuses` and `garbled` make setField, the Save button and readField fail.
const FIELD_EDITOR = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
function fieldEditor({fields, status = {}, saveKeeps = true, shows = (value) => String(value), setRefuses = false, saveRefuses = false, garbled = false}) {
  const saved = structuredClone(fields);
  let shown = structuredClone(saved);
  const counts = {saveClicks: 0, reads: [], writes: 0, uses: 0};
  const lookup = (label, layer) => {
    const entries = (shown[layer] || []).filter((entry) => entry.label === label);
    return entries.length === 1 ? {ok: true, entry: entries[0]} : {ok: false, error: `${entries.length} fields`};
  };
  const methods = {
    seEditorLoad: () => ({ok: true}),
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
      if (body.includes('createTreeWalker')) return {put: true, saved: true};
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
