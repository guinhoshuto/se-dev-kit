#!/usr/bin/env node
/** Publication coordinator: local note planner -> independent Ego process -> existing authorized vault writer. */
import {spawnSync} from 'node:child_process';
import {mkdirSync, rmdirSync, realpathSync, existsSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {planNote, noteBinding, vaultEditPlan} from './se-editor-product-note.mjs';
import {privateJSON, readJSON, digest} from './se-editor-transaction.mjs';
const ego = fileURLToPath(new URL('./se-editor-ego.mjs', import.meta.url));
export function prepare({input, vault, scope, draft}) {
  const note = planNote({vault, scope, product: input.product, repository: input.noteRepository || input.repo, draft});
  if (note.link && input.editor && note.link !== input.editor.replace(/\/$/, '')) throw new Error('NOTE_EDITOR_DIFFERS_RECONCILE');
  if (note.link && input.mode === 'create') return {ok: true, state: 'reuse-existing-overlay', editor: note.link, note: note.path, next: 'Plan update with the existing editor and its from commit; do not create another overlay.'};
  return {note, request: {...input, noteBinding: noteBinding(note)}};
}
export function preflightNote(note, publication, checkpoint = {}) {
  const current = planNote({vault: note.vault, scope: note.scope, product: note.product, repository: note.repository,
    draft: note.action === 'create-note' ? {path: note.path, content: note.content} : undefined});
  if (current.path !== note.path) throw new Error('NOTE_CANONICAL_CHANGED');
  const expected = checkpoint.editor || publication.request.editor;
  if (current.link && current.link !== expected?.replace(/\/$/, '')) throw new Error('NOTE_EDITOR_APPEARED_RECONCILE');
}
function browser(action, folder, approve, input = join(folder, 'request.json'), named) {
  const args = [ego, action, '--input', input, '--out', folder];
  if (named !== undefined) args.push('--resume-named', named);
  if (approve) args.push('--approve', approve);
  const run = spawnSync(process.execPath, args, {encoding: 'utf8', maxBuffer: 1024 * 1024});
  let result;
  try { result = JSON.parse(run.stdout.trim()); } catch { throw new Error('BROWSER_RESULT_INCONCLUSIVE'); }
  if (!result.ok) return result;
  return result;
}
export function completeNote({folder, approve, writer, snapshots, verifyBrowser = browser, execute = spawnSync, resume = false}) {
  const publication = readJSON(join(folder, 'plan.json'));
  const note = readJSON(join(folder, 'note-plan.json'));
  if (digest(publication) !== approve || publication.request.noteBinding?.proposalHash !== digest(note)) throw new Error('NOTE_APPROVAL_MISMATCH');
  // A retry always revalidates the saved overlay, without using the mutation path.
  if (resume) {
    const verified = verifyBrowser('verify', folder, approve);
    if (!verified.ok) return verified;
  }
  const receipt = readJSON(join(folder, 'receipt.json'));
  const checkpoint = readJSON(join(folder, 'checkpoint.json'));
  if (checkpoint.phase !== 'publication-verified' || checkpoint.receiptHash !== digest(receipt) || checkpoint.editor !== receipt.editor) throw new Error('RECEIPT_CHECKPOINT_MISMATCH');
  const edit = vaultEditPlan(note, receipt, publication);
  if (!edit.edicoes.length) return {ok: true, state: 'already-linked', note: note.path, editor: receipt.editor};
  const path = join(folder, 'vault-write-plan.json');
  const previous = resume && existsSync(path) ? readJSON(path) : null;
  const writerStatePath = join(folder, 'note-checkpoint.json');
  const writerState = existsSync(writerStatePath) ? readJSON(writerStatePath) : null;
  const withoutSha = (plan) => plan.edicoes.map(({sha, ...entry}) => entry);
  const rebase = previous && writerState?.writerAttempted && writerState.planHash === digest(previous) && digest(withoutSha(previous)) === digest(withoutSha(edit)) && previous.edicoes[0]?.sha;
  // Keep the writer's refused plan and original SHA when only unrelated text changed; --refazer audits its own snapshot.
  if (!rebase) privateJSON(path, edit);
  if (!writer) return {ok: true, state: 'overlay-verified-note-pending', writerPlan: path, receipt: join(folder, 'receipt.json')};
  // Caller selects the existing authorized writer. No direct note write is implemented here.
  const args = [resolve(writer), '--raiz', note.vault];
  if (snapshots) args.push('--snapshots', resolve(snapshots));
  if (edit.edicoes[0].sha) {
    const sampled = execute('python3', [...args, 'hash', note.path], {encoding: 'utf8', maxBuffer: 1024 * 1024});
    if (sampled.status !== 0) return {ok: false, state: 'overlay-saved-note-pending', error: 'VAULT_WRITER_HASH_FAILED', receipt: join(folder, 'receipt.json')};
  }
  args.push('aplicar', path);
  if (rebase) args.push('--refazer');
  privateJSON(writerStatePath, {writerAttempted: true, planHash: digest(readJSON(path)), receiptHash: digest(receipt)});
  const written = execute('python3', args, {encoding: 'utf8', maxBuffer: 1024 * 1024});
  if (written.status !== 0) return {ok: false, state: 'overlay-saved-note-pending', error: 'VAULT_WRITER_REFUSED_OR_FAILED', writerPlan: path, receipt: join(folder, 'receipt.json'), next: 'resume-note with the same approval; never recreate or repeat Save.'};
  // Re-read just the field after the writer; another edit cannot be silently reported as successful.
  const checked = vaultEditPlan(note, receipt, publication);
  if (checked.edicoes.length) throw new Error('NOTE_WRITE_NOT_CONFIRMED');
  privateJSON(writerStatePath, {state: 'verified', receiptHash: digest(receipt)});
  return {ok: true, state: 'overlay-and-note-verified', note: note.path, editor: receipt.editor};
}
function main() {
  const [action, ...args] = process.argv.slice(2);
  const option = (key) => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
  if (action === 'export') {
    if (!option('--input') || !option('--out')) throw new Error('USAGE_EXPORT_INPUT_OUT');
    return browser('export', resolve(option('--out')), undefined, resolve(option('--input')));
  }
  // A field write (mode "field") or a layer's DATA swap (mode "data") touches no product note: its plan needs no --vault
  // or --scope, and nothing it does reads or writes the vault.
  const NOTELESS = ['field', 'data'];
  const field = action === 'plan' && option('--input') && NOTELESS.includes(readJSON(resolve(option('--input'))).mode);
  if (!['plan', 'apply', 'resume-note'].includes(action) || !option('--out') || (action === 'plan' ? !option('--input') || (!field && (!option('--vault') || !option('--scope'))) : !option('--approve'))) throw new Error('USAGE_PLAN_INPUT_VAULT_SCOPE_OUT_OR_APPLY_APPROVE_WRITER');
  const folder = resolve(option('--out')); mkdirSync(folder, {recursive: true, mode: 0o700});
  const lock = join(folder, 'publication.lock');
  try { mkdirSync(lock); } catch { throw new Error('PUBLICATION_LOCKED_RECONCILE'); }
  try {
    if (action === 'plan') {
      if (existsSync(join(folder, 'plan.json')) || existsSync(join(folder, 'note-plan.json'))) throw new Error('PLAN_FOLDER_ALREADY_USED');
      const input = readJSON(resolve(option('--input')));
      if (field) {
        privateJSON(join(folder, 'request.json'), input, true);
        return browser('plan', folder);
      }
      if (option('--dir')) input.dir = option('--dir');
      const ready = prepare({input, vault: resolve(option('--vault')), scope: option('--scope'), draft: option('--proposal') ? readJSON(resolve(option('--proposal'))) : undefined});
      if (ready.ok) return ready;
      privateJSON(join(folder, 'note-plan.json'), ready.note, true);
      privateJSON(join(folder, 'request.json'), ready.request, true);
      const result = browser('plan', folder);
      return {...result, noteProposal: {path: ready.note.path, action: ready.note.action, content: ready.note.action === 'create-note' ? ready.note.content : undefined, field: 'se_link', value: '<editor URL confirmed by this publication>'}};
    }
    if (action === 'apply') {
      const publication = readJSON(join(folder, 'plan.json'));
      // The approval of a field write or a DATA swap is checked by the Ego process itself, against the same plan.json.
      if (NOTELESS.includes(publication.request?.mode)) return browser('apply', folder, option('--approve'));
      if (digest(publication) !== option('--approve')) throw new Error('NOTE_APPROVAL_MISMATCH');
      const note = readJSON(join(folder, 'note-plan.json'));
      if (publication.request.noteBinding?.proposalHash !== digest(note)) throw new Error('NOTE_APPROVAL_MISMATCH');
      preflightNote(note, publication, existsSync(join(folder, 'checkpoint.json')) ? readJSON(join(folder, 'checkpoint.json')) : {});
      if (args.includes('--resume-named') && !option('--resume-named')) throw new Error('NAMED_EDITOR_REQUIRED');
      const result = browser('apply', folder, option('--approve'), undefined, option('--resume-named'));
      if (!result.ok || readJSON(join(folder, 'plan.json')).request.mode !== 'create') return result;
    }
    const mode = readJSON(join(folder, 'plan.json')).request?.mode;
    if (mode === 'field') throw new Error('FIELD_HAS_NO_NOTE');
    if (mode === 'data') throw new Error('DATA_HAS_NO_NOTE');
    return completeNote({folder, approve: option('--approve'), writer: option('--writer'), snapshots: option('--snapshots'), resume: action === 'resume-note'});
  } finally { rmdirSync(lock); }
}
function isEntry() { try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } }
if (isEntry()) {
  let result;
  try { result = main(); } catch (error) { result = {ok: false, state: 'stopped', error: /^[A-Z_]+$/.test(error.message) ? error.message : 'NOTE_OR_WRITER_INCONCLUSIVE'}; }
  console.log(JSON.stringify(result)); process.exitCode = result.ok ? 0 : 1;
}
