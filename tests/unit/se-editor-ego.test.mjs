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
