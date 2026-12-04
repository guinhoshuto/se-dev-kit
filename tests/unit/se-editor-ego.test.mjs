import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {request, runEgo} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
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
