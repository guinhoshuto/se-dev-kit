/** Deterministic transaction shared by Ego and fixture tests. No network mutation API. */
import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {availableParallelism, loadavg} from 'node:os';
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
// Ordinary navigation only. A timed-out goto can leave the previous editor in place, even at the
// same URL after Save. A new document must show the editor toolbar and have no previous page scripts.
export async function navigateEditor(page, editor, {beforeWrite = false} = {}) {
  editorURL(editor);
  for (let attempt = 0; ; attempt += 1) {
    let timedOut = false;
    try {
      if (attempt === 0 || typeof page.reload !== 'function') await page.goto(editor);
      else await page.reload();
    } catch (error) {
      if (error?.name !== 'TimeoutError' && !/timeout|timed out/i.test(error?.message)) throw error;
      timedOut = true;
    }
    await target(page, editor);
    const state = await page.evaluate(() => {
      if (globalThis.seEditor) return 'previous';
      const buttons = [...document.querySelectorAll('button')].filter((el) => el.getClientRects().length);
      if (buttons.some((el) => el.textContent.trim() === 'Save' || el.getAttribute('aria-label') === 'Save')) return 'editor';
      if (document.readyState === 'complete' && document.body && !document.body.innerText.trim()
          && !buttons.length && !document.querySelector('input, textarea, iframe, canvas')) return 'blank';
      return 'loading';
    });
    if (state === 'blank' && beforeWrite && attempt === 0) continue;
    if (state === 'previous' || state === 'blank' || (timedOut && state !== 'editor')) throw new Error('EDITOR_NOT_READY');
    return;
  }
}
/** A stop that names what it is about in `keys`, which runEgo prints: layer and tab names, never code or a field's value. */
export const keyed = (code, keys) => Object.assign(new Error(code), {keys});
/** A layer's tab and what it reads, for `keys`: `Timer: js OTHER`, without the hash the page adds to it. */
export const tabState = (layer, tab, read) => `${layer}: ${tab} ${String(read).replace(/ [0-9a-f]{12}$/, '')}`;
export async function scanLayers(page, names) {
  const result = {};
  for (const name of names) {
    requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
    const scan = await call(page, 'seEditor.scan');
    if (!scan?.ok) {
      const diverged = TABS.filter((tab) => scan?.tabs && !/^(?:OLD|NEW)\b/.test(scan.tabs[tab]));
      // `scanned` stays in the process: a plan looks for the layer's commit by it.
      throw Object.assign(keyed('CODE_DIVERGED', diverged.length ? diverged.map((tab) => tabState(name, tab, scan.tabs[tab])) : [`${name}: code not read`]), {scanned: {layer: name, tabs: scan?.tabs}});
    }
    result[name] = scan.tabs;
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
// A label's stop names the layer, the label and the page script's own status word in `keys`, which runEgo prints: a
// message that is not a bare code would be replaced there. Never a page error or a field's value.
const labelStop = (code, layer, text, status) => Object.assign(new Error(code),
  {keys: [`${layer}: ${text === undefined ? '' : `${JSON.stringify(text)} `}${status}`]});
const LABEL_STOP = 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW';
const UNSEEN = 'LABEL_NEEDS_VISIBLE_MEASUREMENT';
/**
 * Asks the page again and again until `pending` no longer holds for its answer, or `labelsMs` runs out: then the last
 * answer comes back, for the caller to stop on. Done closes the dialog before the editor draws the layer's panel again,
 * and a label read in between was `not found` in a widget that has it (2026-12-27, #115). Polled from Node: page timers
 * stall in a background tab.
 */
async function drawn(ask, pending, {labelsMs = 10_000, intervalMs = 200} = {}) {
  const end = Date.now() + labelsMs;
  for (;;) {
    const answer = await ask();
    if (!pending(answer) || Date.now() >= end) return answer;
    await sleep(intervalMs);
  }
}
// The labels asked for (the plan's with no `texts`), once each one is in the panel. Only a panel not in the page or a
// label `not found` is read again: a cut, ambiguous or closed-group label, or an overflow, comes back at once.
const shownLabels = (page, texts, options) => drawn(() => call(page, 'seEditor.labels', texts),
  (answer) => !Array.isArray(answer?.labels) || answer.labels.some((entry) => entry.status === 'not found'), options);
// Stops on an answer with no label list, or whose panel overflows.
function requirePanel(measured, layer) {
  if (!Array.isArray(measured?.labels)) throw labelStop(LABEL_STOP, layer, undefined, 'no field panel');
  if (measured.panel?.overflow) throw labelStop(LABEL_STOP, layer, undefined, 'panel overflow');
}
// A label in a closed group, measured with its group opened by its control and closed again: whole, or it throws. The
// panel can be drawn again between labels() and this call, so a label the page did not find, with nothing clicked, is
// asked for again (2026-12-27, #115). After `clicked: true` it never is: the group was toggled.
async function measuredInGroup(page, layer, entry, options) {
  const {text} = entry;
  const shown = await drawn(() => call(page, 'seEditor.measureInGroup', entry.target ?? text),
    (answer) => answer?.clicked === false && answer.status === 'not found', options);
  const status = shown?.status ?? entry.status;
  if (!shown?.clicked) throw labelStop(UNSEEN, layer, text, status);
  if (shown.restored !== true) throw new Error('GROUP_NOT_RESTORED');
  if (!shown.status || shown.status.startsWith('closed group')) throw labelStop(UNSEEN, layer, text, status);
  if (shown.status !== 'whole') throw labelStop(LABEL_STOP, layer, text, status);
  if (!shown.ok) throw labelStop(LABEL_STOP, layer, undefined, 'panel overflow');
  return {...entry, status: shown.status, width: shown.width, room: shown.room, group: 'restored'};
}
/**
 * Each plan label measured shown whole, once the panel the editor draws again after Done lists it (up to `labelsMs`).
 * Before Save (`toggle`), a label in a closed group is measured with its group opened by its control and closed again.
 * After Save nothing is toggled (a group's state is saved with the overlay): a label in a closed group passes only when
 * `before` measured the same layer's label whole.
 */
export async function labels(page, names, {toggle = true, before, ...options} = {}) {
  const results = {};
  for (const name of names) {
    requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
    requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
    const measured = await shownLabels(page, undefined, options);
    requirePanel(measured, name);
    const entries = [];
    for (const entry of measured.labels) {
      if (entry.status === 'whole') { entries.push(entry); continue; }
      if (!String(entry.status).startsWith('closed group')) throw labelStop(LABEL_STOP, name, entry.text, entry.status);
      if (!toggle) {
        const earlier = before?.[name]?.labels?.find((seen) => seen.text === entry.text
          && seen.target?.key === entry.target?.key && seen.target?.group === entry.target?.group
          && seen.target?.type === entry.target?.type);
        if (earlier?.status !== 'whole') throw labelStop(UNSEEN, name, entry.text, entry.status);
        entries.push({...entry, measuredBeforeSave: true});
        continue;
      }
      entries.push(await measuredInGroup(page, name, entry, options));
    }
    results[name] = {...measured, ok: true, labels: entries};
  }
  return results;
}
/**
 * Both forms of an update as one list: each code plan with the names of its layers. The names form has one plan (`code`)
 * for every layer; the object form has `codes`, and says which one each layer takes.
 */
const updatePlans = ({code, codes, layers}) => (codes
  ? Object.entries(codes).map(([key, each]) => ({code: each, names: layers.filter((layer) => layer.code === key).map(({name}) => name)}))
  : [{code, names: layers}]);
const selected = (plans) => plans.flatMap(({names}) => names);
// The page holds one code plan at a time: scan(), apply() and labels() all answer against the last one put in use.
const usePlan = async (page, code) => requireOK(await call(page, 'seEditor.use', code), 'PLAN_REFUSED');
/** Runs `read(page, names, options)` on each plan's layers with that plan in use, and joins the answers by layer name. */
async function perPlan(page, plans, read, options) {
  const answers = {};
  for (const {code, names} of plans) {
    await usePlan(page, code);
    Object.assign(answers, await read(page, names, options));
  }
  return answers;
}
/** confirmed() for every plan's layers, each against its own code; null unless all of them read back exactly. */
function confirmedPlans(scans, plans) {
  const each = plans.map(({code, names}) => confirmed(scans, code, names));
  return each.every(Boolean) ? Object.assign({}, ...each) : null;
}
/**
 * Every layer an object-form update leaves out, by its place in the whole list (two may share a name), with a hash of
 * each code tab and of its DATA; `hashes: null` for one that is not a custom widget. The names are read while ready()
 * has the Layers section open: selecting a layer closes it, and its list leaves the page.
 */
async function readLeftOut(page, names, wanted) {
  const leftOut = [];
  for (const [index, layer] of names.entries()) {
    if (wanted.includes(layer)) continue;
    const read = await call(page, 'seEditor.hashLayer', {index, names});
    if (!read?.ok) throw keyed('LEFT_OUT_LAYER_UNREADABLE', [layer]);
    leftOut.push({index, layer, hashes: read.custom ? read.hashes : null});
  }
  return leftOut;
}
const listedNames = async (page) => requireOK(await call(page, 'seEditor.layers'), 'EDITOR_NOT_READY').layers;
/** Stops with `code` when the layers left out are not the baseline's: `layer list`, or each layer and tab (`Timer: data`). */
function requireLeftOut({baseline}, now, code) {
  if (!baseline?.leftOut) return;
  const places = (list) => JSON.stringify(list.map(({index, layer}) => [index, layer]));
  const keys = places(baseline.leftOut) !== places(now) ? ['layer list']
    : baseline.leftOut.flatMap(({layer, hashes}, at) => [...TABS, 'data'].filter((tab) => hashes?.[tab] !== now[at].hashes?.[tab]).map((tab) => `${layer}: ${tab}`));
  if (keys.length) throw keyed(code, keys);
}
/** The layers left out as the answers list them; one that is no `custom` widget is compared by its name and place only. */
export const leftOutLayers = ({leftOut}) => (leftOut ? {leftOut: leftOut.map(({layer, hashes}) => ({name: layer, custom: hashes !== null}))} : {});
/** What an update reads: every selected layer against its own plan, then the canvas (names form) or the layers left out. */
export async function observeUpdate(page, envelope, options) {
  const plans = updatePlans(envelope);
  const names = selected(plans);
  await load(page, plans[0].code);
  // The loader and plan touch only the document body; the layer list and the Save control render later.
  await ready(page, names, options);
  const all = envelope.codes ? await listedNames(page) : null;
  // Opening a layer uses the versioned finder and refuses duplicate names; no source text leaves the page.
  const scans = await perPlan(page, plans, scanLayers);
  return all ? {scans, leftOut: await readLeftOut(page, all, names)} : {scans, canvas: await call(page, 'seEditor.canvas')};
}
export const observe = (page, code, layers, options) => observeUpdate(page, {code, layers}, options);
/** One layer's DATA against the defaults its plan changes, as readDefaults reports it: key names, states and a hash. */
async function storedData(page, layer, spec, options) {
  await opened(page, layer, options);
  const read = await call(page, 'seEditor.readDefaults', spec);
  if (!read?.ok) throw keyed(read?.json === false ? 'DATA_NOT_JSON' : 'DATA_UNREADABLE', [layer]);
  requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
  return read;
}
/**
 * An update's plan of the DATA, when a default changed: `stored`, which default each layer holds for each changed key, and
 * `replaceable`, whether an old one could move to the new. With `replaceDefaults` also `defaults`, which the approval
 * binds: for every selected layer, the keys to replace and a hash of the rest of its DATA. Without a change, no DATA is opened.
 */
export async function planDefaults(page, envelope, options) {
  const plans = updatePlans(envelope);
  if (!plans.some(({code}) => code.changedDefaults.length)) return {};
  const replace = envelope.request.replaceDefaults === true;
  const stored = [], defaults = [];
  let replaceable = false;
  for (const {code, names} of plans) {
    const changed = code.changedDefaults;
    if (!changed.length && !replace) continue;
    const fields = Object.keys(readJSON(code.upload.find((path) => path.endsWith('/' + code.tabs.fields.file))));
    for (const layer of names) {
      const read = await storedData(page, layer, {changed, fields, replace}, options);
      stored.push(...read.stored.map((entry) => ({layer, ...entry})));
      defaults.push({layer, replace: read.stored.filter(({action}) => action === 'replace').map(({key}) => key), rest: read.rest});
      replaceable ||= read.stored.some((entry, index) => entry.stored === 'old default' && Object.hasOwn(changed[index], 'new'));
    }
  }
  return {stored, replaceable, ...(replace ? {defaults} : {})};
}
/** What writeDefaults takes for each layer whose DATA the approval binds: its keys to replace, with both defaults, and the rest. */
const boundDefaults = (envelope) => (envelope.defaults ?? []).map(({layer, replace, rest}) => {
  const {code} = updatePlans(envelope).find(({names}) => names.includes(layer));
  return {layer, rest, changed: code.changedDefaults.filter(({key}) => replace.includes(key))};
});
/** The bound DATA read again: what differs from the approved plan with each key to replace at `expected`, as `<layer>: data <key>`, or `<layer>: data` for the rest. */
async function boundData(page, envelope, options) {
  const read = [];
  for (const {layer, rest, changed} of boundDefaults(envelope)) {
    const now = await storedData(page, layer, {changed, rest: rest.keys}, options);
    read.push({layer, stored: now.stored, same: now.rest.hash === rest.hash});
  }
  return (expected) => read.flatMap(({layer, stored, same}) => [
    ...stored.filter((entry) => entry.stored !== expected).map(({key}) => `${layer}: data ${key}`), ...(same ? [] : [`${layer}: data`])]);
}
/** Stops with `code` unless every replaced key holds its new default and the rest of each bound DATA is the plan's. */
async function requireDefaults(page, envelope, code, options) {
  const keys = (await boundData(page, envelope, options))('new default');
  if (keys.length) throw keyed(code, keys);
}
/**
 * Clicks the one visible Save control, watching from that moment for the overlay's PUT: a Resource Timing observer keeps
 * the status of each response under `/kappa/v2/overlays/` (an observer still gets entries once the page's Resource
 * Timing buffer is full). Only statuses are kept, never a URL. A "Saved!" already on screen (an overlay's name saves by
 * itself on Enter and shows one) belongs to an earlier save: `stale` says so to saveConfirmed().
 */
export async function saveButton(page) {
  return page.evaluate(() => {
    const found = [...document.querySelectorAll('button')].filter((el) => el.getClientRects().length
      && (el.textContent.trim() === 'Save' || el.getAttribute('aria-label') === 'Save'));
    if (found.length !== 1 || found[0].disabled) return {ok: false};
    const watch = {statuses: [], stale: /saved!/i.test(document.body.innerText)};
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
 * is: a navigation could still abort a save on its way, and Save is never clicked again. A "Saved!" that was on screen at
 * the click counts only after it was seen gone.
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
      const watch = window.__seEditorSave;
      if (watch?.stale) {
        watch.stale = saved;
        saved = false;
      }
      return {put, saved};
    }).catch(() => null); // A page busy for a moment is asked again.
    if (probe?.put || probe?.saved) return {put: probe.put, saved: probe.saved};
    if (Date.now() >= end) throw new Error('SAVE_NOT_CONFIRMED_NO_RETRY');
    await sleep(intervalMs);
  }
}
// A save-intent checkpoint whose four hashes per layer read back exactly becomes verified, with those hashes. The layers
// left out are compared before it, so it never records an update that changed one of them.
function settle(checkpoint, persist, matched) {
  if (checkpoint.phase === 'save-intent') {
    checkpoint.phase = 'verified';
    checkpoint.hashes = matched;
    persist(checkpoint);
  }
}
async function reconciled(page, envelope, checkpoint, persist, options) {
  const observed = await observeUpdate(page, envelope, options);
  const code = confirmedPlans(observed.scans, updatePlans(envelope));
  let matched = code;
  const planned = checkpoint.phase === 'planned';
  if (matched || planned) requireLeftOut(envelope, observed.leftOut, planned ? 'BASELINE_CHANGED' : 'LEFT_OUT_LAYER_CHANGED_NO_RETRY');
  // The new code alone is not the update when the approval also moves defaults: before any write the DATA is the plan's or
  // already the result, and past the save intent only the result.
  if (envelope.defaults && (code || planned)) {
    const differs = await boundData(page, envelope, options);
    const left = differs('new default');
    if (left.length && !planned) throw keyed('DEFAULTS_NOT_SAVED_NO_RETRY', left);
    if (left.length || !code) {
      const moved = [...new Set(differs('old default').map((key) => key.replace(/: data .*$/s, ': data')))];
      if (moved.length) throw keyed('BASELINE_CHANGED', moved);
      matched = null;
    }
  }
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
  return {ok: true, state: 'already-applied', hashes: observed.scans, matched, ...leftOutLayers(observed)};
}
/** The one Save: its intent persisted BEFORE the click, the editor's confirmation, then the editor reopened. */
export async function saveOnce(page, editor, checkpoint, persist, options) {
  checkpoint.phase = 'save-intent';
  persist(checkpoint);
  let receipt;
  try { receipt = await saveButton(page); } catch { /* A lost receipt still waits for the editor's confirmation. */ }
  if (receipt && !receipt.ok) throw new Error('SAVE_BUTTON_MISSING_OR_AMBIGUOUS');
  const confirmation = await saveConfirmed(page, options);
  // Ordinary navigation; never accept an unsaved-changes dialog or force a reload.
  await navigateEditor(page, editor);
  return confirmation;
}
/** Re-entry past a save intent can only verify, never issue another Save. */
export async function applyTransaction(page, envelope, checkpoint, persist, options) {
  const plans = updatePlans(envelope);
  for (const {code} of plans) validateUploads(code);
  await target(page, envelope.editor);
  const {observed: before, matched: already} = await reconciled(page, envelope, checkpoint, persist, options);
  if (already) return {ok: true, state: 'already-applied', hashes: before.scans, matched: already, ...leftOutLayers(before)};
  if (['save-intent', 'verified', 'publication-verified'].includes(checkpoint.phase)) throw new Error('SAVE_UNCERTAIN_RECONCILE_NO_RETRY');
  if (digest(before) !== digest(envelope.baseline)) throw new Error('BASELINE_CHANGED');
  // Every layer was scanned above before any is written; apply() also rechecks all four tabs immediately before writing.
  const bound = boundDefaults(envelope);
  for (const {code, names} of plans) {
    await uploadPlan(page, code);
    for (const name of names) {
      requireOK(await call(page, 'seEditor.open', name), 'LAYER_MISSING_OR_AMBIGUOUS');
      requireOK(await call(page, 'seEditor.apply'), 'WRITE_REFUSED');
      requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
      // The DATA goes in after the code's Done, in the layer opened again, as writeLayer() does on the real editor.
      const data = bound.find(({layer, changed}) => layer === name && changed.length);
      if (!data) continue;
      await opened(page, name, options);
      if (!(await call(page, 'seEditor.writeDefaults', data))?.ok) throw keyed('DEFAULTS_WRITE_REFUSED', [name]);
      requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
    }
  }
  const scans = await perPlan(page, plans, scanLayers);
  if (!confirmedPlans(scans, plans)) throw new Error('PRE_SAVE_HASH_MISMATCH');
  if (envelope.codes) {
    await ready(page, selected(plans), options);
    requireLeftOut(envelope, await readLeftOut(page, await listedNames(page), selected(plans)), 'LEFT_OUT_LAYER_CHANGED');
  }
  const measured = await perPlan(page, plans, labels, options);
  await requireDefaults(page, envelope, 'DEFAULTS_PRESAVE_MISMATCH', options);
  await target(page, envelope.editor);
  const confirmation = await saveOnce(page, envelope.editor, checkpoint, persist, options);
  const after = await observeUpdate(page, envelope, options);
  const matched = confirmedPlans(after.scans, plans);
  if (!matched) throw new Error('PERSISTENCE_INCONCLUSIVE_NO_RETRY');
  requireLeftOut(envelope, after.leftOut, 'LEFT_OUT_LAYER_CHANGED_NO_RETRY');
  await requireDefaults(page, envelope, 'DEFAULTS_NOT_SAVED_NO_RETRY', options);
  settle(checkpoint, persist, matched);
  // Read-only after Save: toggling a group now would leave an unsaved change in the editor.
  const savedLabels = await perPlan(page, plans, labels, {...options, toggle: false, before: measured});
  return {ok: true, state: 'saved-and-reopened', confirmation, hashes: after.scans, matched, labels: measured, savedLabels, ...leftOutLayers(after)};
}
/**
 * One field's value, read in the reopened editor: the page scripts loaded with no code plan, the editor ready with the
 * field's layer listed, and readField, which reads only the input of the one field with that label in that layer and
 * refuses a missing layer, a missing label, or a label two fields share. No other input is read.
 */
async function fieldValue(page, layer, label, options) {
  await load(page);
  await ready(page, [layer], options);
  const read = await callWith(page, 'seEditor.readField', [label, layer]);
  if (read?.unsupported) {
    throw Object.assign(keyed('FIELD_TYPE_UNSUPPORTED', [`${layer}: "${label}"`]), {
      next: 'The field mode reads and writes one text or number input. Run `export` to read this field\'s value in data.json, and the `data` mode to change it.'});
  }
  requireOK(read, 'FIELD_MISSING_OR_AMBIGUOUS');
  if (typeof read.value !== 'string') throw new Error('FIELD_MISSING_OR_AMBIGUOUS');
  return read.value;
}
/**
 * The field's label measured shown whole in the selected layer's panel, which readField left open. A label in a closed
 * group is measured with its group opened and closed again, as labels() does before Save. Missing for the whole wait
 * (`labelsMs`), cut, ambiguous, or a panel that overflows stops the field write.
 */
export async function fieldLabel(page, layer, label, options) {
  const measured = await shownLabels(page, [label], options);
  requirePanel(measured, layer);
  const entry = measured.labels[0] ?? {text: label, status: 'not found'};
  if (entry.status === 'whole') return entry;
  if (!String(entry.status).startsWith('closed group')) throw labelStop(LABEL_STOP, layer, label, entry.status);
  return measuredInGroup(page, layer, entry, options);
}
/** The field's plan, read-only: its current value and its label shown whole. A field that already holds the value stops it. */
export async function planField(page, spec, options) {
  await target(page, spec.editor);
  const old = await fieldValue(page, spec.layer, spec.label, options);
  const label = await fieldLabel(page, spec.layer, spec.label, options);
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
  const measured = await fieldLabel(page, field.layer, field.label, options);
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
/** A page's exception as one short line: Ego's message goes on with the stack and the probe's whole source. */
const pageLine = (thrown) => String(thrown?.message ?? thrown).split('\n')[0].split('; expression: ')[0].slice(0, 300);
/**
 * Polls a page function from Node (page timers stall in a background tab) until `accept` takes its value; past the
 * deadline it throws `error`, with the last exception the page threw meanwhile, if any, in `pageError`. A page busy for
 * a moment, or between two documents, is asked again. Ego refuses an argument given as undefined, so none is passed (#126).
 */
export async function until(page, probe, argument, {ms, error, intervalMs = 200, accept = Boolean}) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    const asked = argument === undefined ? page.evaluate(probe) : page.evaluate(probe, argument);
    const value = await asked.catch((thrown) => { last = pageLine(thrown); return null; });
    if (accept(value)) return value;
    if (Date.now() >= end) throw Object.assign(new Error(error), last === undefined ? {} : {pageError: last});
    await sleep(intervalMs);
  }
}
const UI_CONTROL = 'UI_CONTROL_MISSING_OR_AMBIGUOUS';
/** A page action (click, fill, press) whose failure is this named stop, never Ego's own message. */
export async function acting(action, error = UI_CONTROL) {
  try { return await action; } catch { throw new Error(error); }
}
// The one shown, enabled element of `selector` whose text, aria-label, or `title` element's text is exactly `text`. It is
// marked with an attribute, so that Ego's own pointer and keyboard, which take a selector, reach that element.
const MARK = 'data-se-editor-target';
let marks = 0;
const markOne = ({selector, title, text, mark, id}) => {
  const found = [...document.querySelectorAll(selector)].filter((el) => el.getClientRects().length && (text === undefined
    || (title ? el.querySelector(title)?.textContent.trim() === text : el.textContent.trim() === text || el.getAttribute('aria-label') === text)));
  if (found.length !== 1 || found[0].disabled) return false;
  for (const old of document.querySelectorAll(`[${mark}]`)) old.removeAttribute(mark);
  found[0].setAttribute(mark, id);
  return true;
};
// Stretch only defaults. Tests and callers can still set exact time limits.
export function underLoad(ms, load = loadavg()[0], cores = availableParallelism()) {
  return Math.ceil(ms * Math.max(1, load / cores));
}
/** Waits for the first of these controls that the page shows exactly once: {index, selector}. Missing or ambiguous stops. */
export async function control(page, choices, {controlMs = underLoad(5_000), intervalMs = 200} = {}) {
  const end = Date.now() + controlMs;
  for (;;) {
    for (const [index, choice] of choices.entries()) {
      const id = String(marks += 1);
      if (await page.evaluate(markOne, {...choice, mark: MARK, id}).catch(() => false)) return {index, selector: `[${MARK}="${id}"]`};
    }
    if (Date.now() >= end) throw new Error(UI_CONTROL);
    await sleep(intervalMs);
  }
}
const sameNames = (rows, names) => JSON.stringify(rows.map((row) => row.name)) === JSON.stringify(names);
const selectedOnly = (rows, index) => rows.every((row, at) => row.selected === (at === index));
/**
 * The layer list, top to bottom, as {name, selected}, once `accept` takes it; `error` past the deadline. A closed Layers
 * section, whose list leaves the page, is opened once by its header and never read as an empty list.
 */
export async function listed(page, accept, error, {layersMs = underLoad(10_000), intervalMs = 200} = {}) {
  const end = Date.now() + layersMs;
  let opened = false;
  for (;;) {
    const probe = await call(page, 'seEditor.ready', []).catch(() => null);
    if (probe?.closed && !probe.hidden && !opened) opened = (await call(page, 'seEditor.showLayers').catch(() => null))?.clicked === true;
    const rows = probe && !probe.closed ? await page.evaluate(() => globalThis.seEditor.core.layerRows()
      .map((row) => ({name: row.name, selected: row.marked()}))).catch(() => null) : null;
    if (rows && accept(rows)) return rows;
    if (Date.now() >= end) throw new Error(probe?.hidden ? 'EDITOR_NOT_READY' : error);
    await sleep(intervalMs);
  }
}
const ROW_NAME = 'li[data-editor-action="Select widget"] > span';
/**
 * Adds one Custom widget to an overlay whose layers are `before` (top to bottom) and names it. The menu opens only on a
 * real pointer click, and its item is clicked ONCE: a lost answer waits for the new row, never clicks again. The new
 * layer lands on top of the list, selected.
 */
export async function addLayer(page, name, before, options = {}) {
  await listed(page, (rows) => sameNames(rows, before), 'LAYER_LIST_CHANGED', options);
  // The toolbar's button: the empty overlay's own reads "Add Widget".
  await acting(page.click((await control(page, [{selector: 'button', text: 'Add widget'}], options)).selector));
  const item = {selector: '[role="menuitem"]', title: 'span.font-bold', text: 'Custom widget'};
  const menu = await control(page, [{selector: 'input[aria-label="Search widgets"]'}, item,
    {selector: 'button, [role="menuitem"], [role="tab"]', text: 'Static / Custom'}], options);
  if (menu.index === 0) await acting(page.fill(menu.selector, 'Custom widget'));
  if (menu.index === 2) await acting(page.click(menu.selector));
  await sleep(options.intervalMs ?? 200); // The menu filters its items a moment after the search text or the category.
  const {selector} = await control(page, [item], options);
  try { await page.click(selector); } catch { /* A lost answer still waits for the new row. */ }
  const rows = await listed(page, (now) => now.length === before.length + 1 && sameNames(now.slice(1), before) && selectedOnly(now, 0), 'LAYER_NOT_ADDED', options);
  if (rows[0].name === name) return;
  await acting(page.dblclick((await control(page, [{selector: ROW_NAME.replace(' >', '[data-selected] >')}], options)).selector));
  const input = await control(page, [{selector: 'input[aria-label="Layer name"]'}], options);
  await acting(page.fill(input.selector, name));
  await acting(page.press(input.selector, 'Enter'));
  await listed(page, (now) => sameNames(now, [name, ...before]), 'LAYER_RENAME_UNCONFIRMED', options);
}
/** Selects a layer by its row's name, with no click on one already selected (a second click on a name renames it). */
export async function selectLayer(page, name, options = {}) {
  const chosen = (rows) => {
    const at = rows.findIndex((row) => row.name === name);
    return at >= 0 && selectedOnly(rows, at);
  };
  const rows = await listed(page, (now) => now.filter((row) => row.name === name).length === 1, 'LAYER_MISSING_OR_AMBIGUOUS', options);
  if (chosen(rows)) return;
  await acting(page.click((await control(page, [{selector: ROW_NAME, text: name}], options)).selector));
  await listed(page, chosen, 'LAYER_MISSING_OR_AMBIGUOUS', options);
}
export const AXES = ['width', 'height', 'left', 'top'];
const AXIS = 'data-se-editor-axis';
/** A size or position as the panel shows it, `1000` or `1,000`; null for anything else (`1,00`). */
export const axisNumber = (text) => (/^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(text) ? Number(text.replaceAll(',', '')) : null);
// The four inputs of the selected layer's "Position, size and style" section, marked by axis, as the texts they show;
// null while the section is closed (`open` clicks its header) or any axis has no single shown, editable text input in it.
// Three builds name an input differently: by its aria-label, by a <label for>, by a visible letter next to it.
const readAxes = ({open, axis}) => {
  const title = 'Position, size and style';
  const shown = (el) => el.getClientRects().length > 0;
  const headers = [...document.querySelectorAll(`[data-editor-action="${title} toggle expand state"], button[aria-expanded]`)]
    .filter((el) => shown(el) && el.textContent.trim() === title);
  if (headers.length !== 1) return null;
  if (headers[0].getAttribute('aria-expanded') !== 'true') {
    if (open) headers[0].click();
    return null;
  }
  const panel = document.getElementById(headers[0].getAttribute('aria-controls'));
  if (!panel) return null;
  const editable = (root) => [...root.querySelectorAll('input')].filter((el) => shown(el) && el.type === 'text' && !el.readOnly && !el.disabled);
  const leaves = [...panel.querySelectorAll('span, div, label')].filter((el) => !el.children.length && shown(el));
  const inputs = [['Width', 'W'], ['Height', 'H'], ['Left', 'X'], ['Top', 'Y']].map(([label, letter]) => {
    const all = editable(panel);
    const named = all.filter((el) => el.getAttribute('aria-label') === label);
    if (named.length) return named;
    const labels = [...panel.querySelectorAll('label[for]')].filter((el) => shown(el) && el.textContent.trim() === label);
    if (labels.length) return labels.flatMap((el) => all.filter((input) => input.id === el.htmlFor));
    return leaves.filter((el) => el.textContent.trim() === letter).flatMap((el) => {
      let near = el.parentElement;
      while (near !== panel && !near.querySelector('input')) near = near.parentElement;
      return editable(near);
    });
  });
  if (inputs.some((found) => found.length !== 1) || new Set(inputs.flat()).size !== 4) return null;
  return Object.fromEntries(inputs.map(([input], index) => {
    const key = ['width', 'height', 'left', 'top'][index];
    input.setAttribute(axis, key);
    return [key, input.value];
  }));
};
/**
 * The selected layer's width, height, left and top: written when `write`, one axis at a time with the keyboard's Tab to
 * commit it, and always read back equal to `spec` in the open section. The editor may draw the panel again a moment after
 * the layer is selected, which drops the marked input or what was typed in it: that axis is marked and written again, up
 * to `attempts` times. Writing the same number twice is harmless, and nothing is saved yet.
 */
export async function geometry(page, spec, write, {geometryMs = 5_000, intervalMs = 200, attempts = 3, sizeOnly = false} = {}) {
  const axesToCheck = sizeOnly ? ['width', 'height'] : AXES;
  const error = 'GEOMETRY_UNCONFIRMED';
  const read = (accept) => until(page, readAxes, {axis: AXIS}, {ms: geometryMs, intervalMs, error,
    accept: (axes) => axes !== null && AXES.every((key) => axisNumber(axes[key]) !== null) && accept(axes)});
  await page.evaluate(readAxes, {axis: AXIS, open: true}).catch(() => null);
  if (write) {
    for (const key of axesToCheck) {
      const input = `[${AXIS}="${key}"]`;
      const written = (axes) => axisNumber(axes[key]) === spec[key];
      for (let left = attempts; !written(await read(Boolean)); left -= 1) {
        if (!left) throw new Error(error);
        try {
          await page.fill(input, String(spec[key]));
          await page.press(input, 'Tab');
          await read(written);
        } catch { /* The next pass marks the inputs shown now. */ }
      }
    }
  }
  await read((axes) => axesToCheck.every((key) => axisNumber(axes[key]) === spec[key]));
}
async function opened(page, name, options) {
  if (!(await openLayer(page, name, options)).custom) throw new Error('LAYER_MISSING_OR_AMBIGUOUS');
}
/** Puts a code plan in use with its files uploaded and checked, which writing any of its layers needs. */
async function uploadPlan(page, code) {
  await usePlan(page, code);
  requireOK(await call(page, 'seEditor.attach'), 'UPLOAD_REFUSED');
  await acting(page.setInputFiles('#se-editor-update-files', code.upload), 'UPLOAD_REFUSED');
  requireOK(await call(page, 'seEditor.files'), 'UPLOAD_HASH_MISMATCH');
}
/** Writes a layer's four code tabs from its own plan, then its DATA when it has one; Done fills every other field's default. */
export async function writeLayer(page, {name, code, data}, options) {
  validateUploads(code);
  await uploadPlan(page, code);
  await opened(page, name, options);
  requireOK(await call(page, 'seEditor.apply'), 'WRITE_REFUSED');
  requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
  if (!data) return;
  await opened(page, name, options);
  requireOK(await call(page, 'seEditor.writeData', data.themeText), 'DATA_WRITE_REFUSED');
  requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
}
/**
 * Reads an overlay's layers back: the list is exactly `layers` (given from the bottom to the top), and each one holds its
 * code, DATA when it has one, and geometry. A difference throws `stop`, with the layer and the part in `keys`. `measure`
 * also measures the labels, with a closed group opened and closed again; `before`, those of that measure, only reads.
 */
export async function readLayers(page, layers, {stop, measure = false, before, ...options}) {
  const differs = (name, part) => { throw Object.assign(new Error(stop), {keys: [`${name}: ${part}`]}); };
  await listed(page, (rows) => sameNames(rows, layers.map((layer) => layer.name).reverse()), stop, options);
  const hashes = {};
  const measured = {};
  for (const {name, code, data, geometry: box} of layers) {
    await usePlan(page, code);
    const matched = confirmed(await scanLayers(page, [name]), code, [name]);
    if (!matched) differs(name, 'code');
    hashes[name] = matched[name];
    if (measure || before) Object.assign(measured, await labels(page, [name], before ? {...options, toggle: false, before} : options));
    if (data) {
      await opened(page, name, options);
      const read = requireOK(await call(page, 'seEditor.readData', themeSpec(data)), 'DATA_UNREADABLE');
      requireOK(await call(page, 'seEditor.done'), 'DONE_INCONCLUSIVE');
      if (read.fieldsHash !== data.fieldsHash || !holdsTheme(read)) differs(name, 'data');
    }
    await selectLayer(page, name, options);
    await geometry(page, box, false, options);
  }
  return {hashes, labels: measured};
}
/** What a create's receipt says of each layer, all of it from the approved plan: the read-back proved the page equal to it. */
export const receiptLayers = (envelope) => envelope.request.layers.map(({name, to, dir, geometry: box}, index) => {
  const {code, dataHash} = envelope.layers[index];
  return {name, to, ...(dir ? {dir} : {}), geometry: box,
    hashes: Object.fromEntries(TABS.map((tab) => [tab, envelope.codes[code].tabs[tab].new])), ...(dataHash ? {dataHash} : {})};
});
export const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
export function privateJSON(path, value, exclusive = false) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag: exclusive ? 'wx' : 'w'});
}
export const checkpointAt = (path) => existsSync(path) ? readJSON(path) : {phase: 'planned'};
