import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {planNote, noteBinding, vaultEditPlan, noteLink} from '../../skills/se-widget-studio/scripts/se-editor-product-note.mjs';
import {prepare, completeNote, preflightNote} from '../../skills/se-widget-studio/scripts/se-editor-publish.mjs';
import {digest, privateJSON, readJSON} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
const EDITOR = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
const OTHER = 'https://streamelements.com/overlay/1123456789abcdef01234567/editor';
const CONTENT = '---\ntags: SE_Widget\ndescription: A fixture with a configurable label\nstatus: ongoing\nrepo: fixture-repo\nse_link:\nlisting_url:\nlisting_files:\n---\n## DUMP\n[[Fixture source]]\n## Specs\nA configurable timer.\n## TODO\n## References\n## Misc\n';
function fixture(t, content = CONTENT) {
  const folder = mkdtempSync(join(tmpdir(), 'se-product-note-')); t.after(() => rmSync(folder, {recursive: true, force: true}));
  const vault = join(folder, 'vault'); const scope = 'Projects/Fixture/SE Widgets'; mkdirSync(join(vault, scope), {recursive: true});
  const path = join(scope, 'Fixture.md'); if (content !== null) writeFileSync(join(vault, path), content);
  const options = {vault, scope, product: 'Fixture', repository: 'fixture-repo'};
  return {folder, vault, scope, path, options};
}
function proof(note) {
  const TABS = ['html', 'css', 'js', 'fields'];
  const geometry = {width: 720, height: 600, left: 0, top: 10};
  const layers = [{name: 'Bar', repo: '/widget', to: 'b'.repeat(40), dir: 'widgets/bar', data: {title: 'A'}, geometry}, {name: 'Chat', repo: '/chat', to: 'e'.repeat(40), geometry}];
  const code = (hash) => ({tabs: Object.fromEntries(TABS.map((tab) => [tab, {new: hash.repeat(64)}]))});
  const publication = {version: 2, request: {mode: 'create', product: 'Fixture', zipHash: 'c'.repeat(64), layers, noteBinding: noteBinding(note)},
    codes: {'code-1': code('d'), 'code-2': code('f')}, layers: [{name: 'Bar', code: 'code-1', dataHash: 'a'.repeat(64)}, {name: 'Chat', code: 'code-2'}]};
  const hashes = (hash) => Object.fromEntries(TABS.map((tab) => [tab, hash.repeat(64)]));
  const receipt = {version: 2, kind: 'se-editor-publication', planDigest: digest(publication), product: 'Fixture', editor: EDITOR, zipHash: 'c'.repeat(64),
    layers: [{name: 'Bar', to: 'b'.repeat(40), dir: 'widgets/bar', geometry, hashes: hashes('d'), dataHash: 'a'.repeat(64)}, {name: 'Chat', to: 'e'.repeat(40), geometry, hashes: hashes('f')}],
    verified: {name: true, order: true, geometry: true, tabs: true, data: true}, noteProposalHash: digest(note)};
  return {publication, receipt};
}
test('product planning reuses a valid editor, refuses conflicting or ambiguous notes and requires a produto proposal when missing', (t) => {
  const f = fixture(t); let plan = planNote(f.options); assert.equal(plan.action, 'fill-link');
  writeFileSync(join(f.vault, f.path), CONTENT.replace('se_link:', 'se_link: ' + EDITOR));
  const empty = {...plan, action: 'fill-link', link: ''};
  assert.throws(() => preflightNote(empty, {request: {}}, {}), /NOTE_EDITOR_APPEARED_RECONCILE/);
  preflightNote(empty, {request: {}}, {editor: EDITOR});
  const reused = prepare({input: {mode: 'create', product: 'Fixture', repo: 'fixture-repo'}, vault: f.vault, scope: f.scope});
  assert.equal(reused.state, 'reuse-existing-overlay'); assert.equal(reused.editor, EDITOR);
  // A create with several layers names its repository in them: the first layer's finds the product under another title.
  assert.throws(() => prepare({input: {mode: 'create', product: 'Renamed', layers: [{repo: 'fixture-repo'}, {repo: 'other'}]}, vault: f.vault, scope: f.scope}), /PRODUCT_TITLE_RECONCILE/);
  assert.throws(() => prepare({input: {mode: 'update', product: 'Fixture', repo: 'fixture-repo', editor: OTHER}, vault: f.vault, scope: f.scope}), /NOTE_EDITOR_DIFFERS/);
  writeFileSync(join(f.vault, f.scope, 'Another.md'), CONTENT);
  assert.throws(() => planNote(f.options), /NOTE_CANONICAL_AMBIGUOUS/);
  const missing = fixture(t, null);
  assert.throws(() => planNote(missing.options), /PRODUCT_PROPOSAL_REQUIRED/);
  plan = planNote({...missing.options, draft: {path: missing.path, content: CONTENT}});
  assert.equal(plan.action, 'create-note'); assert.equal(plan.content, CONTENT);
  assert.throws(() => planNote({...missing.options, draft: {path: missing.path, content: CONTENT.replace('ongoing', 'done')}}), /NEEDS_PRODUTO/);
});
test('receipt binds note approval and every layer\'s commit, place, hashes and DATA before any vault edit', (t) => {
  const f = fixture(t); const note = planNote(f.options); const {publication, receipt} = proof(note);
  const edit = vaultEditPlan(note, receipt, publication);
  assert.equal(edit.edicoes.length, 1); assert.match(edit.edicoes[0].para, /se_link: https:\/\/streamelements.com\/overlay\/\w{24}\/editor/);
  for (const key of ['name', 'order', 'geometry', 'tabs', 'data']) assert.throws(() => vaultEditPlan(note, {...receipt, verified: {...receipt.verified, [key]: false}}, publication), /RECEIPT_INVALID/);
  const [bar, chat] = receipt.layers;
  for (const layers of [undefined, [bar], [chat, bar], [bar, {...chat, hashes: {...chat.hashes, fields: 'wrong'}}], [bar, {...chat, geometry: {...chat.geometry, left: 1}}],
    [bar, {...chat, to: bar.to}], [{...bar, dataHash: 'wrong'}, chat]]) {
    assert.throws(() => vaultEditPlan(note, {...receipt, layers}, publication), /RECEIPT_INVALID/);
  }
  assert.throws(() => vaultEditPlan(note, {...receipt, version: 1}, publication), /RECEIPT_INVALID/);
  assert.throws(() => vaultEditPlan({...note, path: 'Other.md'}, receipt, publication), /RECEIPT_INVALID/);
  assert.throws(() => vaultEditPlan(note, {...receipt, noteProposalHash: 'wrong'}, publication), /RECEIPT_INVALID/);
  assert.throws(() => vaultEditPlan(note, {...receipt, editor: EDITOR.replace('/editor', '/obs-secret')}, publication), /INVALID_EDITOR_URL/);
});
test('note edits re-read only se_link, preserve unrelated changes, become no-op for the same link and never overwrite a different link', (t) => {
  const f = fixture(t); const note = planNote(f.options); const {publication, receipt} = proof(note);
  const concurrent = CONTENT.replace('A configurable timer.', 'An independently edited timer.'); writeFileSync(join(f.vault, f.path), concurrent);
  let edit = vaultEditPlan(note, receipt, publication).edicoes[0];
  assert.equal(edit.sha, createHash('sha256').update(concurrent).digest('hex'));
  const applied = concurrent.replace(edit.de, edit.para); assert.match(applied, /independently edited/); assert.equal(noteLink(applied), EDITOR);
  writeFileSync(join(f.vault, f.path), applied); assert.equal(vaultEditPlan(note, receipt, publication).state, 'already-linked');
  writeFileSync(join(f.vault, f.path), applied.replace(EDITOR, OTHER)); assert.throws(() => vaultEditPlan(note, receipt, publication), /NOTE_LINK_CHANGED/);
  const crlf = CONTENT.replaceAll('\n', '\r\n'); writeFileSync(join(f.vault, f.path), crlf);
  edit = vaultEditPlan(note, receipt, publication).edicoes[0]; assert.equal(noteLink(crlf.replace(edit.de, edit.para)), EDITOR);
  writeFileSync(join(f.vault, f.path), CONTENT.replace('se_link:\n', ''));
  edit = vaultEditPlan(note, receipt, publication).edicoes[0]; assert.equal(noteLink(CONTENT.replace('se_link:\n', '').replace(edit.de, edit.para)), EDITOR);
});
test('new note is created only from the approved produto draft; a concurrently created note preserves its body', (t) => {
  const f = fixture(t, null); const note = planNote({...f.options, draft: {path: f.path, content: CONTENT}}); const {publication, receipt} = proof(note);
  const edit = vaultEditPlan(note, receipt, publication).edicoes[0]; assert.equal(edit.novo, true); assert.equal(noteLink(edit.conteudo), EDITOR);
  writeFileSync(join(f.vault, f.path), CONTENT + '\nIndependent work.\n');
  const next = vaultEditPlan(note, receipt, publication).edicoes[0]; assert.equal(next.novo, undefined); assert.ok(next.sha);
  assert.match(readFileSync(join(f.vault, f.path), 'utf8').replace(next.de, next.para), /Independent work/);
});
test('failed note writer resumes from a newly verified receipt without create or Save; writer CAS is delegated', (t) => {
  const f = fixture(t); const note = planNote(f.options); const {publication, receipt} = proof(note);
  privateJSON(join(f.folder, 'plan.json'), publication); privateJSON(join(f.folder, 'note-plan.json'), note); privateJSON(join(f.folder, 'receipt.json'), receipt);
  privateJSON(join(f.folder, 'checkpoint.json'), {phase: 'publication-verified', editor: EDITOR, receiptHash: digest(receipt)});
  let result = completeNote({folder: f.folder, approve: digest(publication), writer: '/fixture/vault_edit.py', execute: () => ({status: 1})});
  assert.equal(result.state, 'overlay-saved-note-pending');
  let verifications = 0;
  result = completeNote({folder: f.folder, approve: digest(publication), writer: '/fixture/vault_edit.py', resume: true,
    verifyBrowser: (action) => {assert.equal(action, 'verify'); verifications += 1; return {ok: true};},
    execute: (exe, args) => {
      assert.equal(exe, 'python3'); assert.equal(args[1], '--raiz'); assert.equal(args[2], realpathSync(f.vault));
      if (args.includes('hash')) return {status: 0};
      const edit = readJSON(args[args.indexOf('aplicar') + 1]).edicoes[0]; const text = readFileSync(join(f.vault, f.path), 'utf8');
      assert.equal(edit.sha, createHash('sha256').update(text).digest('hex')); writeFileSync(join(f.vault, f.path), text.replace(edit.de, edit.para)); return {status: 0};
    }});
  assert.equal(result.state, 'overlay-and-note-verified'); assert.equal(verifications, 1);
  assert.equal(completeNote({folder: f.folder, approve: digest(publication)}).state, 'already-linked');
  assert.throws(() => completeNote({folder: f.folder, approve: 'wrong'}), /NOTE_APPROVAL_MISMATCH/);
});
test('real vault writer accepts the generated plan in an isolated fixture root', {skip: !process.env.SE_VAULT_WRITER}, (t) => {
  const f = fixture(t); const note = planNote(f.options); const {publication, receipt} = proof(note);
  const path = join(f.folder, 'writer-plan.json'); privateJSON(path, vaultEditPlan(note, receipt, publication));
  const sampled = spawnSync('python3', [process.env.SE_VAULT_WRITER, '--raiz', f.vault, '--snapshots', join(f.folder, 'snapshots'), 'hash', f.path], {encoding: 'utf8'}); assert.equal(sampled.status, 0);
  writeFileSync(join(f.vault, f.path), CONTENT + '\nConcurrent writer edit.\n');
  const refused = spawnSync('python3', [process.env.SE_VAULT_WRITER, '--raiz', f.vault, '--snapshots', join(f.folder, 'snapshots'), 'aplicar', path], {encoding: 'utf8'});
  assert.equal(refused.status, 1); assert.equal(noteLink(readFileSync(join(f.vault, f.path), 'utf8')), '');
  const written = spawnSync('python3', [process.env.SE_VAULT_WRITER, '--raiz', f.vault, '--snapshots', join(f.folder, 'snapshots'), 'aplicar', path, '--refazer'], {encoding: 'utf8'});
  assert.equal(written.status, 0, written.stderr + written.stdout); assert.equal(noteLink(readFileSync(join(f.vault, f.path), 'utf8')), EDITOR);
});
test('real writer retry keeps its refused plan and audits unrelated concurrent edits after receipt verification', {skip: !process.env.SE_VAULT_WRITER}, (t) => {
  const f = fixture(t); const note = planNote(f.options); const {publication, receipt} = proof(note);
  privateJSON(join(f.folder, 'plan.json'), publication); privateJSON(join(f.folder, 'note-plan.json'), note); privateJSON(join(f.folder, 'receipt.json'), receipt);
  privateJSON(join(f.folder, 'checkpoint.json'), {phase: 'publication-verified', editor: EDITOR, receiptHash: digest(receipt)});
  let raced = false;
  const config = {folder: f.folder, approve: digest(publication), writer: process.env.SE_VAULT_WRITER, snapshots: join(f.folder, 'writer-audit')};
  const first = completeNote({...config, execute: (exe, args, options) => {
    if (args.includes('aplicar') && !raced) { raced = true; writeFileSync(join(f.vault, f.path), CONTENT + '\nIndependent edit during writer call.\n'); }
    return spawnSync(exe, args, options);
  }});
  assert.equal(first.state, 'overlay-saved-note-pending');
  let verification = 0;
  const resumed = completeNote({...config, resume: true, verifyBrowser: (action) => { assert.equal(action, 'verify'); verification += 1; return {ok: true}; }});
  assert.equal(resumed.state, 'overlay-and-note-verified'); assert.equal(verification, 1);
  const text = readFileSync(join(f.vault, f.path), 'utf8'); assert.equal(noteLink(text), EDITOR); assert.match(text, /Independent edit during writer call/);
});
test('real writer creates the approved produto draft exclusively after receipt validation', {skip: !process.env.SE_VAULT_WRITER}, (t) => {
  const f = fixture(t, null); const note = planNote({...f.options, draft: {path: f.path, content: CONTENT}}); const {publication, receipt} = proof(note);
  const path = join(f.folder, 'create-plan.json'); privateJSON(path, vaultEditPlan(note, receipt, publication));
  const result = spawnSync('python3', [process.env.SE_VAULT_WRITER, '--raiz', f.vault, '--snapshots', join(f.folder, 'new-audit'), 'aplicar', path], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(readFileSync(join(f.vault, f.path), 'utf8'), CONTENT.replace('se_link:', 'se_link: ' + EDITOR));
});
