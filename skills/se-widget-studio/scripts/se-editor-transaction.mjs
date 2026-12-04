/** Deterministic transaction shared by Ego and fixture tests. No network mutation API. */
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {TABS, tabHash} from './se-editor-plan.mjs';
const here = fileURLToPath(new URL('.', import.meta.url));
export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function requireOK(result, stage) {
  if (!result?.ok) throw new Error(stage); // Never echo page errors (which can contain field values).
  return result;
}
export function editorURL(value) {
  const u = new URL(value);
  if (u.origin !== 'https://streamelements.com' || !/^\/overlay\/[a-f0-9]{24}\/editor\/?$/.test(u.pathname)
      || u.search || u.hash || u.username || u.password) throw new Error('INVALID_EDITOR_URL');
  return u.href;
}
export function validateUploads(plan) {
  for (const tab of TABS) {
    const path = plan.upload.find((path) => path.endsWith('/' + plan.tabs[tab].file));
    if (!path || tabHash(tab, readFileSync(path, 'utf8')) !== plan.tabs[tab].new) throw new Error('UPLOAD_HASH_MISMATCH');
  }
}
export async function load(page, plan) {
  requireOK(JSON.parse(await page.evaluate(readFileSync(here + 'se-editor-load.js', 'utf8'))), 'LOAD_REFUSED');
  await page.setInputFiles('#se-editor-load', [here + 'se-editor-read.js', here + 'se-editor-update.js']);
  requireOK(await call(page, 'seEditorLoad'), 'SCRIPT_LOAD_REFUSED');
  requireOK(await call(page, 'seEditor.use', plan), 'PLAN_REFUSED');
}
export async function call(page, method, argument) {
  return JSON.parse(await page.evaluate(async ({method, argument}) => {
    const parts = method.split('.');
    const owner = parts.length === 1 ? globalThis : globalThis[parts[0]];
    return owner[parts.at(-1)](argument);
  }, {method, argument}));
}
export async function target(page, url) {
  const seen = await page.evaluate(() => location.origin + location.pathname);
  if (seen.replace(/\/$/, '') !== editorURL(url).replace(/\/$/, '')) throw new Error('TARGET_CHANGED_OR_LOGIN');
}
export async function scanLayers(page, names) {
  const result = {};
  for (const name of names) {
    requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
    result[name] = requireOK(await call(page, 'seEditor.scan'), 'CODE_DIVERGED').tabs;
    requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
  }
  return result;
}
export function isNew(scans) {
  return Object.values(scans).every((tabs) => TABS.every((tab) => tabs[tab].startsWith('NEW ')));
}
export async function labels(page, names) {
  const results = {};
  for (const name of names) {
    requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
    requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
    const measured = requireOK(await call(page, 'seEditor.labels'), 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW');
    if (measured.labels.some((entry) => entry.status !== 'whole')) throw new Error('LABEL_NEEDS_VISIBLE_MEASUREMENT');
    results[name] = measured;
  }
  return results;
}
export async function observe(page, plan, names) {
  await load(page, plan);
  // Opening a layer uses the versioned finder and refuses duplicate names; no source text leaves the page.
  const scans = await scanLayers(page, names);
  return {scans, canvas: await call(page, 'seEditor.canvas')};
}
export async function saveButton(page) {
  return page.evaluate(() => {
    const found = [...document.querySelectorAll('button')].filter((el) => el.getClientRects().length
      && (el.textContent.trim() === 'Save' || el.getAttribute('aria-label') === 'Save'));
    if (found.length !== 1 || found[0].disabled) return {ok: false};
    found[0].click();
    return {ok: true};
  });
}
/** Persist save intent BEFORE dispatch. Re-entry can only verify, never issue another Save. */
export async function applyTransaction(page, envelope, checkpoint, persist) {
  validateUploads(envelope.code);
  await target(page, envelope.editor);
  const before = await observe(page, envelope.code, envelope.layers);
  if (isNew(before.scans)) {
    if (checkpoint.phase === 'save-intent') { checkpoint.phase = 'verified'; persist(checkpoint); }
    return {ok: true, state: 'already-applied', hashes: before.scans, matched: Object.fromEntries(TABS.map((tab) => [tab, envelope.code.tabs[tab].new]))};
  }
  if (['save-intent', 'verified', 'publication-verified'].includes(checkpoint.phase)) throw new Error('SAVE_UNCERTAIN_RECONCILE_NO_RETRY');
  if (digest(before) !== digest(envelope.baseline)) throw new Error('BASELINE_CHANGED');
  requireOK(await call(page, 'seEditor.attach'), 'UPLOAD_REFUSED');
  await page.setInputFiles('#se-editor-update-files', envelope.code.upload);
  requireOK(await call(page, 'seEditor.files'), 'UPLOAD_HASH_MISMATCH');
  // Preflight all layers before writing any; apply() also rechecks all four tabs immediately before writing.
  for (const name of envelope.layers) {
    requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
    requireOK(await call(page, 'seEditor.apply'), 'WRITE_REFUSED');
    requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
  }
  const scans = await scanLayers(page, envelope.layers);
  if (!isNew(scans)) throw new Error('PRE_SAVE_HASH_MISMATCH');
  const measured = await labels(page, envelope.layers);
  await target(page, envelope.editor);
  checkpoint.phase = 'save-intent';
  persist(checkpoint);
  let receipt;
  try { receipt = await saveButton(page); } catch { /* Verify before deciding anything about a lost receipt. */ }
  if (receipt && !receipt.ok) throw new Error('SAVE_BUTTON_MISSING_OR_AMBIGUOUS');
  // Ordinary navigation; never accept an unsaved-changes dialog or force a reload.
  await page.goto(envelope.editor);
  await target(page, envelope.editor);
  const after = await observe(page, envelope.code, envelope.layers);
  if (!isNew(after.scans)) throw new Error('PERSISTENCE_INCONCLUSIVE_NO_RETRY');
  const savedLabels = await labels(page, envelope.layers);
  checkpoint.phase = 'verified'; persist(checkpoint);
  return {ok: true, state: 'saved-and-reopened', hashes: after.scans, matched: Object.fromEntries(TABS.map((tab) => [tab, envelope.code.tabs[tab].new])), labels: measured, savedLabels};
}
export const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
export function privateJSON(path, value, exclusive = false) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag: exclusive ? 'wx' : 'w'});
}
export const checkpointAt = (path) => existsSync(path) ? readJSON(path) : {phase: 'planned'};
