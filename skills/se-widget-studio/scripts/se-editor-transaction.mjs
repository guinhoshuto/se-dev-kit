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
/** Loads the page scripts; with a code plan, hands it to them (a field write has none). */
export async function load(page, plan) {
  requireOK(JSON.parse(await page.evaluate(readFileSync(here + 'se-editor-load.js', 'utf8'))), 'LOAD_REFUSED');
  await page.setInputFiles('#se-editor-load', [here + 'se-editor-read.js', here + 'se-editor-update.js']);
  requireOK(await call(page, 'seEditorLoad'), 'SCRIPT_LOAD_REFUSED');
  if (plan) requireOK(await call(page, 'seEditor.use', plan), 'PLAN_REFUSED');
}
export async function call(page, method, argument) {
  return JSON.parse(await page.evaluate(async ({method, argument}) => {
    const parts = method.split('.');
    const owner = parts.length === 1 ? globalThis : globalThis[parts[0]];
    return owner[parts.at(-1)](argument);
  }, {method, argument}));
}
/** Like call(), for a method that takes several arguments, as readField(label, layer) and setField(label, value, layer) do. */
export async function callWith(page, method, args) {
  return JSON.parse(await page.evaluate(async ({method, args}) => {
    const parts = method.split('.');
    const owner = parts.length === 1 ? globalThis : globalThis[parts[0]];
    return owner[parts.at(-1)](...args);
  }, {method, args}));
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
/**
 * The four expected hashes of each layer, when every layer read back every tab as exactly the new commit's code (the
 * page reports `NEW <first 12 hex of the hash>`); null otherwise. A prefix alone is not proof: it is compared whole.
 */
export function confirmed(scans, code, layers = Object.keys(scans || {})) {
  if (!scans || !layers.length) return null;
  const expected = Object.fromEntries(TABS.map((tab) => [tab, code.tabs[tab].new]));
  const exact = layers.every((name) => TABS.every((tab) => scans[name]?.[tab] === `NEW ${expected[tab].slice(0, 12)}`));
  return exact ? Object.fromEntries(layers.map((name) => [name, {...expected}])) : null;
}
export const isNew = (scans, code, layers) => confirmed(scans, code, layers) !== null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Waits until the editor lists every name asked for (with none asked, a closed Layers section will do) and shows one
 * Save control. Polled from Node: page timers stall in a background tab. A closed Layers section with no list in the
 * page is opened once, as open() does, and the wait goes on until the names are listed (#76): a second click could
 * close it again. A list without one of the names ends as a missing layer, anything else as not ready.
 */
export async function ready(page, names, {readyMs = 30_000, intervalMs = 200} = {}) {
  const end = Date.now() + readyMs;
  let opened = false;
  for (;;) {
    const probe = await call(page, 'seEditor.ready', names);
    if (probe?.ok) return probe;
    if (probe?.closed && !probe.hidden && names?.length && !opened) {
      opened = (await call(page, 'seEditor.showLayers'))?.clicked === true;
    }
    if (Date.now() >= end) throw new Error(probe?.rows > 0 && probe.missing?.length ? 'LAYER_MISSING_OR_AMBIGUOUS' : 'EDITOR_NOT_READY');
    await sleep(intervalMs);
  }
}
// A label in a closed group, measured with its group opened by its control and closed again: whole, or it throws.
async function measuredInGroup(page, text) {
  const shown = await call(page, 'seEditor.measureInGroup', text);
  if (!shown?.clicked) throw new Error('LABEL_NEEDS_VISIBLE_MEASUREMENT');
  if (shown.restored !== true) throw new Error('GROUP_NOT_RESTORED');
  if (!shown.status || shown.status.startsWith('closed group')) throw new Error('LABEL_NEEDS_VISIBLE_MEASUREMENT');
  if (!shown.ok || shown.status !== 'whole') throw new Error('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW');
  return {text, status: shown.status, width: shown.width, room: shown.room, group: 'restored'};
}
/**
 * Each plan label measured shown whole. Before Save (`toggle`), a label in a closed group is measured with its group
 * opened by its control and closed again. After Save nothing is toggled (a group's state is saved with the overlay):
 * a label in a closed group passes only when `before` measured the same layer's label whole.
 */
export async function labels(page, names, {toggle = true, before} = {}) {
  const results = {};
  for (const name of names) {
    requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
    requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
    const measured = await call(page, 'seEditor.labels');
    if (!Array.isArray(measured?.labels) || measured.panel?.overflow) throw new Error('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW');
    const entries = [];
    for (const entry of measured.labels) {
      if (entry.status === 'whole') { entries.push(entry); continue; }
      if (!String(entry.status).startsWith('closed group')) throw new Error('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW');
      if (!toggle) {
        const earlier = before?.[name]?.labels?.find((seen) => seen.text === entry.text);
        if (earlier?.status !== 'whole') throw new Error('LABEL_NEEDS_VISIBLE_MEASUREMENT');
        entries.push({...entry, measuredBeforeSave: true});
        continue;
      }
      entries.push(await measuredInGroup(page, entry.text));
    }
    results[name] = {...measured, ok: true, labels: entries};
  }
  return results;
}
export async function observe(page, plan, names, options) {
  await load(page, plan);
  // The loader and plan touch only the document body; the layer list and the Save control render later.
  await ready(page, names, options);
  // Opening a layer uses the versioned finder and refuses duplicate names; no source text leaves the page.
  const scans = await scanLayers(page, names);
  return {scans, canvas: await call(page, 'seEditor.canvas')};
}
/**
 * Clicks the one visible Save control, watching from that moment for the overlay's PUT: a Resource Timing observer keeps
 * the status of each response under `/kappa/v2/overlays/` (an observer still gets entries once the page's Resource
 * Timing buffer is full). Only statuses are kept, never a URL.
 */
export async function saveButton(page) {
  return page.evaluate(() => {
    const found = [...document.querySelectorAll('button')].filter((el) => el.getClientRects().length
      && (el.textContent.trim() === 'Save' || el.getAttribute('aria-label') === 'Save'));
    if (found.length !== 1 || found[0].disabled) return {ok: false};
    const watch = {statuses: []};
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (entry.name.includes('/kappa/v2/overlays/')) watch.statuses.push(entry.responseStatus);
      }).observe({type: 'resource'});
    } catch { /* "Saved!" can still confirm the save. */ }
    window.__seEditorSave = watch;
    found[0].click();
    return {ok: true};
  });
}
/**
 * Waits after the Save click, polled from Node and bounded, until the editor confirms the save: the overlay's PUT
 * answered 200, or "Saved!" shows. On 2026-12-05 a navigation right after the click aborted the save before it reached
 * the server (#72), so nothing navigates or rereads before one of them. With neither, it stops and leaves the page as it
 * is: a navigation could still abort a save on its way, and Save is never clicked again.
 */
export async function saveConfirmed(page, {confirmMs = 30_000, intervalMs = 200} = {}) {
  const end = Date.now() + confirmMs;
  for (;;) {
    const probe = await page.evaluate(() => {
      const put = (window.__seEditorSave?.statuses || []).includes(200);
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let saved = false;
      while (!saved && walker.nextNode()) {
        saved = walker.currentNode.data.trim() === 'Saved!' && walker.currentNode.parentElement.getClientRects().length > 0;
      }
      return {put, saved};
    }).catch(() => null); // A page busy for a moment is asked again.
    if (probe?.put || probe?.saved) return {put: probe.put, saved: probe.saved};
    if (Date.now() >= end) throw new Error('SAVE_NOT_CONFIRMED_NO_RETRY');
    await sleep(intervalMs);
  }
}
// A save-intent checkpoint whose four hashes per layer read back exactly becomes verified, with those hashes.
function settle(checkpoint, persist, matched) {
  if (checkpoint.phase === 'save-intent') {
    checkpoint.phase = 'verified';
    checkpoint.hashes = matched;
    persist(checkpoint);
  }
}
async function reconciled(page, envelope, checkpoint, persist, options) {
  const observed = await observe(page, envelope.code, envelope.layers, options);
  const matched = confirmed(observed.scans, envelope.code, envelope.layers);
  if (matched) settle(checkpoint, persist, matched);
  return {observed, matched};
}
/**
 * Read-only recovery after a Save whose acknowledgement was lost: the reopened editor holds the new code in every tab
 * of every layer, or it throws. Never clicks Save.
 */
export async function reconcile(page, envelope, checkpoint, persist, options) {
  await target(page, envelope.editor);
  const {observed, matched} = await reconciled(page, envelope, checkpoint, persist, options);
  if (!matched) throw new Error('PERSISTENCE_INCONCLUSIVE_NO_RETRY');
  return {ok: true, state: 'already-applied', hashes: observed.scans, matched};
}
/** Persist save intent BEFORE dispatch. Re-entry can only verify, never issue another Save. */
export async function applyTransaction(page, envelope, checkpoint, persist, options) {
  validateUploads(envelope.code);
  await target(page, envelope.editor);
  const {observed: before, matched: already} = await reconciled(page, envelope, checkpoint, persist, options);
  if (already) return {ok: true, state: 'already-applied', hashes: before.scans, matched: already};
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
  if (!confirmed(scans, envelope.code, envelope.layers)) throw new Error('PRE_SAVE_HASH_MISMATCH');
  const measured = await labels(page, envelope.layers);
  await target(page, envelope.editor);
  checkpoint.phase = 'save-intent';
  persist(checkpoint);
  let receipt;
  try { receipt = await saveButton(page); } catch { /* A lost receipt still waits for the editor's confirmation. */ }
  if (receipt && !receipt.ok) throw new Error('SAVE_BUTTON_MISSING_OR_AMBIGUOUS');
  const confirmation = await saveConfirmed(page, options);
  // Ordinary navigation; never accept an unsaved-changes dialog or force a reload.
  await page.goto(envelope.editor);
  await target(page, envelope.editor);
  const after = await observe(page, envelope.code, envelope.layers, options);
  const matched = confirmed(after.scans, envelope.code, envelope.layers);
  if (!matched) throw new Error('PERSISTENCE_INCONCLUSIVE_NO_RETRY');
  settle(checkpoint, persist, matched);
  // Read-only after Save: toggling a group now would leave an unsaved change in the editor.
  const savedLabels = await labels(page, envelope.layers, {toggle: false, before: measured});
  return {ok: true, state: 'saved-and-reopened', confirmation, hashes: after.scans, matched, labels: measured, savedLabels};
}
/**
 * One field's value, read in the reopened editor: the page scripts loaded with no code plan, the editor ready with the
 * field's layer listed, and readField, which reads only the input of the one field with that label in that layer and
 * refuses a missing layer, a missing label, or a label two fields share. No other input is read.
 */
async function fieldValue(page, layer, label, options) {
  await load(page);
  await ready(page, [layer], options);
  const read = requireOK(await callWith(page, 'seEditor.readField', [label, layer]), 'FIELD_MISSING_OR_AMBIGUOUS');
  if (typeof read.value !== 'string') throw new Error('FIELD_MISSING_OR_AMBIGUOUS');
  return read.value;
}
/**
 * The field's label measured shown whole in the selected layer's panel, which readField left open. A label in a closed
 * group is measured with its group opened and closed again, as labels() does before Save. Missing, cut, ambiguous, or
 * a panel that overflows stops the field write.
 */
export async function fieldLabel(page, label) {
  const measured = await call(page, 'seEditor.labels', [label]);
  const entry = measured?.labels?.[0];
  if (entry?.status === 'whole' && !measured.panel?.overflow) return entry;
  if (!String(entry?.status).startsWith('closed group') || measured.panel?.overflow) throw new Error('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW');
  return measuredInGroup(page, label);
}
/** The field's plan, read-only: its current value and its label shown whole. A field that already holds the value stops it. */
export async function planField(page, spec, options) {
  await target(page, spec.editor);
  const old = await fieldValue(page, spec.layer, spec.label, options);
  const label = await fieldLabel(page, spec.label);
  if (old === spec.value) throw new Error('FIELD_ALREADY_HAS_VALUE');
  return {field: {layer: spec.layer, label: spec.label, old, value: spec.value}, measured: label};
}
// The value the field shows once written: the value asked for, or the form setField reported it kept (a number field
// shows 1500 as "1,500"), recorded with the save intent.
const holds = (read, field, checkpoint) => read === field.value || (typeof checkpoint.shown === 'string' && read === checkpoint.shown);
function settleField(checkpoint, persist, reread) {
  if (checkpoint.phase === 'save-intent') {
    checkpoint.phase = 'verified';
    checkpoint.reread = reread;
    persist(checkpoint);
  }
}
/**
 * Writes the approved field and clicks Save once. The field must still hold the approved old value; a field that already
 * holds the new one is reported applied with no Save, and a checkpoint past its save intent never clicks Save again.
 * After Save the editor is reopened by ordinary navigation and the field read back.
 */
export async function applyField(page, envelope, checkpoint, persist, options) {
  const {field} = envelope;
  await target(page, envelope.editor);
  const current = await fieldValue(page, field.layer, field.label, options);
  if (holds(current, field, checkpoint)) {
    settleField(checkpoint, persist, current);
    return {ok: true, state: 'already-applied', ...field, reread: current};
  }
  // Past its plan (a save intent, a verified Save), a field is never written or saved again: only read back.
  if (checkpoint.phase !== 'planned') throw new Error('SAVE_UNCERTAIN_RECONCILE_NO_RETRY');
  if (current !== field.old) throw new Error('FIELD_OLD_VALUE_MISMATCH');
  const measured = await fieldLabel(page, field.label);
  const written = await callWith(page, 'seEditor.setField', [field.label, field.value, field.layer]);
  if (!written?.ok || typeof written.value !== 'string') throw new Error('FIELD_WRITE_REFUSED');
  await target(page, envelope.editor);
  checkpoint.phase = 'save-intent';
  checkpoint.shown = written.value;
  persist(checkpoint);
  let receipt;
  try { receipt = await saveButton(page); } catch { /* A lost receipt still waits for the editor's confirmation. */ }
  if (receipt && !receipt.ok) throw new Error('SAVE_BUTTON_MISSING_OR_AMBIGUOUS');
  const saved = await saveConfirmed(page, options);
  // Ordinary navigation; never accept an unsaved-changes dialog or force a reload.
  await page.goto(envelope.editor);
  await target(page, envelope.editor);
  const reread = await fieldValue(page, field.layer, field.label, options);
  if (!holds(reread, field, checkpoint)) throw new Error('FIELD_NOT_SAVED_NO_RETRY');
  settleField(checkpoint, persist, reread);
  return {ok: true, state: 'saved-and-reopened', confirmation: saved, ...field, reread, measured};
}
/** Read-only recovery after a field Save whose acknowledgement was lost: the reopened field holds the new value, or it throws. */
export async function verifyField(page, envelope, checkpoint, persist, options) {
  await target(page, envelope.editor);
  const reread = await fieldValue(page, envelope.field.layer, envelope.field.label, options);
  if (!holds(reread, envelope.field, checkpoint)) throw new Error('FIELD_NOT_SAVED_NO_RETRY');
  settleField(checkpoint, persist, reread);
  return {ok: true, state: 'verified-without-save', ...envelope.field, reread};
}
/**
 * Opens a layer's code editor. A refusal that names a missing or duplicated layer stops at once. The editor's dialog can
 * still be opening when open() gives up on it (seen on 2026-12-07): "did not open the code editor" while a code editor is
 * open counts as opened; with none open it waits and asks again, at most `attempts` times in all, and never clicks Open
 * Editor while a code editor is open. A layer with no Open Editor button is not a custom widget: `custom: false`.
 */
export async function openLayer(page, name, {retryMs = 1000, attempts = 3} = {}) {
  const editorOpen = async () => (await call(page, 'seEditor.codeEditorOpen'))?.open === true;
  for (let attempt = 1; ; attempt += 1) {
    const opened = await call(page, 'seEditor.open', name);
    if (opened?.ok) return {custom: true, attempts: attempt};
    const error = String(opened?.error ?? '');
    if (error.includes('shows no Open Editor button')) return {custom: false, attempts: attempt};
    if (!error.includes('did not open the code editor')) throw new Error('LAYER_MISSING_OR_AMBIGUOUS');
    if (await editorOpen()) return {custom: true, attempts: attempt};
    if (attempt >= attempts) throw new Error('LAYER_MISSING_OR_AMBIGUOUS');
    await sleep(retryMs);
    if (await editorOpen()) return {custom: true, attempts: attempt};
  }
}
/**
 * Every layer's DATA as the page reports it: a hash and a key count, never a value. The data layer is read against the
 * theme and the FIELDS defaults (`spec`), and its FIELDS tab is hashed. A layer that is not a custom widget has no DATA
 * (`hash: null`); the data layer must be one. Each layer is opened, read and closed with Done.
 */
export async function dataState(page, editor, layer, spec, options) {
  await target(page, editor);
  await load(page);
  await ready(page, [layer], options);
  const listed = requireOK(await call(page, 'seEditor.layers'), 'EDITOR_NOT_READY').layers;
  if (!Array.isArray(listed) || listed.filter((name) => name === layer).length !== 1) throw new Error('LAYER_MISSING_OR_AMBIGUOUS');
  const layers = [];
  let focus = null;
  for (const name of listed) {
    const opened = await openLayer(page, name, options);
    if (!opened.custom) {
      if (name === layer) throw new Error('LAYER_MISSING_OR_AMBIGUOUS');
      layers.push({layer: name, hash: null, keys: null});
      continue;
    }
    const read = requireOK(await call(page, 'seEditor.readData', name === layer ? spec : {}), 'DATA_UNREADABLE');
    requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
    layers.push({layer: name, hash: read.hash, keys: read.keys});
    if (name === layer) focus = read;
  }
  return {layers, target: focus};
}
// The data layer holds the theme: every theme key at its value, no key outside FIELDS, every other key at its default.
const holdsTheme = (read) => read.json === true && [read.themeDiffering, read.unknown, read.extraNotDefault]
  .every((keys) => Array.isArray(keys) && keys.length === 0);
const sameList = (state, data) => JSON.stringify(state.layers.map((entry) => entry.layer)) === JSON.stringify(data.layers.map((entry) => entry.layer));
// The layers other than the data layer, each with the plan's DATA hash.
const othersSame = (state, data) => sameList(state, data)
  && state.layers.every((entry, index) => entry.layer === data.layer || entry.hash === data.layers[index].hash);
/** What the page compares the data layer against: the theme's keys and values, and each FIELDS key's default. */
export const themeSpec = (source) => ({theme: source.theme, fields: source.defaults});
/**
 * A layer's DATA swap, read-only: the layers listed, each one's DATA hash, and the data layer against the theme. It stops
 * when the layer's FIELDS are not the commit's, its DATA is not JSON, it already holds the theme, or a key outside the
 * theme holds a value other than its default and the request does not list it in `reset` (the swap puts it back to its
 * default). Keys may be named, values never.
 */
export async function planData(page, spec, source, options) {
  const state = await dataState(page, spec.editor, spec.layer, themeSpec(source), options);
  const read = state.target;
  if (read.fieldsHash !== source.fieldsHash) throw new Error('DATA_FIELDS_NOT_AT_COMMIT');
  if (read.json !== true) throw new Error('DATA_NOT_JSON');
  if (holdsTheme(read)) throw new Error('DATA_ALREADY_HAS_THEME');
  const outside = read.extraNotDefault.filter((key) => !spec.reset.includes(key));
  // Key names only (FIELDS keys), so the owner can choose what to list in `reset`; never their values.
  if (outside.length) throw Object.assign(new Error('DATA_OUTSIDE_KEYS_NOT_DEFAULT'), {keys: outside});
  const data = {layer: spec.layer, to: spec.to, theme: spec.theme, themeHash: source.themeHash, fieldsHash: source.fieldsHash,
    reset: spec.reset, layers: state.layers};
  const fillable = Object.keys(source.defaults).filter((key) => !Object.hasOwn(source.theme, key));
  return {data, summary: {layer: spec.layer, theme: spec.theme, to: spec.to, themeKeys: Object.keys(source.theme).length,
    fillable, reset: spec.reset, dropped: read.unknown, layers: state.layers}};
}
function settleData(checkpoint, persist, state) {
  if (checkpoint.phase === 'save-intent') {
    checkpoint.phase = 'verified';
    checkpoint.reread = state.layers;
    persist(checkpoint);
  }
}
// The reopened editor after a Save: the data layer holds the theme (with the hash read before Save, once recorded) and
// every other layer the plan's DATA.
function proven(state, data, checkpoint) {
  if (!holdsTheme(state.target)) return false;
  if (typeof checkpoint.presave === 'string' && state.target.hash !== checkpoint.presave) return false;
  return othersSame(state, data);
}
const layerReport = (state, data, checkpoint) => state.layers.map((entry, index) => ({...entry,
  same: entry.layer === data.layer ? entry.hash === (checkpoint.presave ?? entry.hash) : entry.hash === data.layers[index]?.hash}));
/**
 * Writes the theme's text into one layer's Data tab and clicks Save once. Before writing, the layers and every DATA hash
 * must be the plan's; after Done, the reopened layer must hold the theme and every other layer its planned DATA (a Done
 * fills a layer's missing keys, and Save would keep that too). After Save the editor is reopened by ordinary navigation and
 * every layer read back. A checkpoint past its plan never writes or saves again: it only reads back.
 */
export async function applyData(page, envelope, checkpoint, persist, source, options) {
  const {data} = envelope;
  const spec = themeSpec(source);
  const before = await dataState(page, envelope.editor, data.layer, spec, options);
  if (proven(before, data, checkpoint)) {
    settleData(checkpoint, persist, before);
    return {ok: true, state: 'already-applied', layer: data.layer, layers: layerReport(before, data, checkpoint)};
  }
  if (checkpoint.phase !== 'planned') throw new Error('SAVE_UNCERTAIN_RECONCILE_NO_RETRY');
  if (!sameList(before, data)) throw new Error('DATA_LAYERS_CHANGED');
  if (before.layers.some((entry, index) => entry.hash !== data.layers[index].hash)) throw new Error('DATA_BASELINE_CHANGED');
  if (before.target.fieldsHash !== data.fieldsHash) throw new Error('DATA_FIELDS_NOT_AT_COMMIT');
  if (!(await openLayer(page, data.layer, options)).custom) throw new Error('LAYER_MISSING_OR_AMBIGUOUS');
  requireOK(await call(page, 'seEditor.writeData', source.themeText), 'DATA_WRITE_REFUSED');
  requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
  const written = await dataState(page, envelope.editor, data.layer, spec, options);
  if (!holdsTheme(written.target)) throw new Error('DATA_PRESAVE_MISMATCH');
  if (!othersSame(written, data)) throw new Error('DATA_OTHER_LAYER_CHANGED');
  await target(page, envelope.editor);
  checkpoint.phase = 'save-intent';
  checkpoint.presave = written.target.hash;
  persist(checkpoint);
  let receipt;
  try { receipt = await saveButton(page); } catch { /* A lost receipt still waits for the editor's confirmation. */ }
  if (receipt && !receipt.ok) throw new Error('SAVE_BUTTON_MISSING_OR_AMBIGUOUS');
  const kept = await saveConfirmed(page, options);
  // Ordinary navigation; never accept an unsaved-changes dialog or force a reload.
  await page.goto(envelope.editor);
  const after = await dataState(page, envelope.editor, data.layer, spec, options);
  if (!holdsTheme(after.target) || after.target.hash !== checkpoint.presave) throw new Error('DATA_NOT_SAVED_NO_RETRY');
  if (!othersSame(after, data)) throw new Error('DATA_OTHER_LAYER_CHANGED_NO_RETRY');
  settleData(checkpoint, persist, after);
  return {ok: true, state: 'saved-and-reopened', confirmation: kept, layer: data.layer, layers: layerReport(after, data, checkpoint)};
}
/** Read-only recovery after a DATA Save whose acknowledgement was lost: the reopened editor proves it, or it throws. */
export async function verifyData(page, envelope, checkpoint, persist, source, options) {
  const {data} = envelope;
  const state = await dataState(page, envelope.editor, data.layer, themeSpec(source), options);
  if (!sameList(state, data)) throw new Error('DATA_LAYERS_CHANGED');
  if (!holdsTheme(state.target) || (typeof checkpoint.presave === 'string' && state.target.hash !== checkpoint.presave)) throw new Error('DATA_NOT_SAVED_NO_RETRY');
  if (!othersSame(state, data)) throw new Error('DATA_OTHER_LAYER_CHANGED_NO_RETRY');
  settleData(checkpoint, persist, state);
  return {ok: true, state: 'verified-without-save', layer: data.layer, layers: layerReport(state, data, checkpoint)};
}
export const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
export function privateJSON(path, value, exclusive = false) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag: exclusive ? 'wx' : 'w'});
}
export const checkpointAt = (path) => existsSync(path) ? readJSON(path) : {phase: 'planned'};
