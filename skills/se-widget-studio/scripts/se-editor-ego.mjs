#!/usr/bin/env node
/** Short entry point. Data stays in local JSON files; Ego receives paths, never widget text in agent context. */
import {createHash, randomBytes} from 'node:crypto';
import {execFileSync, spawnSync} from 'node:child_process';
import {readFileSync, writeFileSync, mkdirSync, realpathSync, rmdirSync} from 'node:fs';
import {resolve, join, posix} from 'node:path';
import {fileURLToPath} from 'node:url';
import {plan, layerCommit, tabHash, LAYOUTS} from './se-editor-plan.mjs';
import {editorSources, privateRequest, privateTest} from './se-editor-private.mjs';
import {defaultWidget, commitUnder} from './se-editor-default.mjs';
import {call, load, ready, applyTransaction, planField, applyField, verifyField, planData, applyData, verifyData, observeUpdate, planDefaults, leftOutLayers, keyed, tabState, editorURL, digest, privateJSON, readJSON, checkpointAt, requireOK, reconcile, target, navigateEditor,
  AXES, acting, addLayer, control, geometry, readLayers, receiptLayers, saveOnce, until, validateUploads, writeLayer} from './se-editor-transaction.mjs';
const modulePath = fileURLToPath(import.meta.url);
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
const sha = (repo, rev) => git(repo, 'rev-parse', '--verify', rev + '^{commit}');
function release(repo, commit) {
  if (!git(repo, 'branch', '-r', '--contains', commit).split('\n').some((line) => line.trim().startsWith('origin/'))) throw new Error('RELEASE_NOT_ON_FETCHED_ORIGIN');
}
/**
 * A field write names the editor, one layer, one field's visible label, and the literal new value (a string, which may be
 * empty). It reads no repository, product note, or code plan: only those five keys are kept, and the approval binds them.
 */
function fieldRequest(value) {
  if (typeof value.layer !== 'string' || !value.layer.trim() || typeof value.label !== 'string' || !value.label.trim()
    || typeof value.value !== 'string') throw new Error('INVALID_FIELD_REQUEST');
  let editor;
  try { editor = editorURL(value.editor); } catch { throw new Error('INVALID_EDITOR_URL'); }
  return {mode: 'field', editor, layer: value.layer, label: value.label, value: value.value};
}
// A theme is read from the widget repository at the commit, never from its work tree, and bounded.
const THEME_BYTES = 256 * 1024;
const show = (repo, commit, path) => execFileSync('git', ['-C', repo, 'show', `${commit}:${path}`], {stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * THEME_BYTES});
const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// A path inside a repository, from its root, written one way only.
const plainPath = (value) => typeof value === 'string' && !value.startsWith('/') && !value.includes('\\') && !value.includes('\0')
  && posix.normalize(value) === value && !value.split('/').some((part) => ['', '.', '..'].includes(part));
function themePath(value) {
  if (!plainPath(value) || !value.endsWith('.json')) throw new Error('INVALID_DATA_REQUEST');
  return value;
}
/**
 * The theme and the FIELDS of a DATA swap, read at the commit: the theme's exact text (what the Data tab receives), its
 * keys and values, each FIELDS key's default, and the hashes the approval binds (the FIELDS one normalised as the page's
 * scan hashes its Fields tab). Every theme key must be a FIELDS key, and every `reset` key a FIELDS key outside the theme.
 */
export function dataSource(repo, commit, theme, reset = []) {
  let themeBytes, fieldsBytes;
  try { themeBytes = show(repo, commit, themePath(theme)); } catch { throw new Error('DATA_THEME_INVALID'); }
  try { fieldsBytes = show(repo, commit, 'fields.json'); } catch { throw new Error('DATA_FIELDS_INVALID'); }
  if (themeBytes.length > THEME_BYTES) throw new Error('DATA_THEME_INVALID');
  const themeText = themeBytes.toString('utf8');
  let parsed;
  try { parsed = JSON.parse(themeText); } catch { throw new Error('DATA_THEME_INVALID'); }
  if (!plainObject(parsed)) throw new Error('DATA_THEME_INVALID');
  const {fields, defaults, fieldsHash} = declared(fieldsBytes.toString('utf8'), parsed);
  if (reset.some((key) => !Object.hasOwn(fields, key) || Object.hasOwn(parsed, key))) throw new Error('INVALID_DATA_REQUEST');
  return {themeText, theme: parsed, defaults, themeHash: createHash('sha256').update(themeBytes).digest('hex'), fieldsHash};
}
/** What a FIELDS text declares: each key's default and the hash; every key of `theme` must be one of its keys. */
function declared(fieldsText, theme) {
  let fields;
  try { fields = JSON.parse(fieldsText); } catch { throw new Error('DATA_FIELDS_INVALID'); }
  if (!plainObject(fields)) throw new Error('DATA_FIELDS_INVALID');
  if (Object.keys(theme).some((key) => !Object.hasOwn(fields, key))) throw new Error('DATA_THEME_KEY_NOT_IN_FIELDS');
  const defaults = Object.fromEntries(Object.entries(fields).map(([key, entry]) => [key,
    plainObject(entry) && Object.hasOwn(entry, 'value') ? {has: true, value: entry.value} : {has: false}]));
  return {fields, defaults, fieldsHash: tabHash('fields', fieldsText)};
}
/** A new layer's `data`, as dataSource() gives a theme: against the fields file of its folder at its commit. Null without one. */
function layerData({repo, to, dir, data}) {
  if (data === undefined) return null;
  const themeText = plainObject(data) ? JSON.stringify(data, null, 2) : '';
  if (!themeText || Buffer.byteLength(themeText) > THEME_BYTES) throw new Error('DATA_THEME_INVALID');
  for (const {fields: file} of LAYOUTS) {
    let bytes;
    try { bytes = show(repo, to, dir ? `${dir}/${file}` : file); } catch { continue; }
    return {theme: data, themeText, ...declared(bytes.toString('utf8'), data)};
  }
  throw new Error('DATA_FIELDS_INVALID');
}
/**
 * A layer's DATA swap names the editor, one layer, the widget repository, a commit on its fetched origin, the theme's
 * path in it, and the FIELDS keys outside the theme whose value the owner accepts to see go back to its default.
 */
function dataRequest(value) {
  const reset = value.reset ?? [];
  if (typeof value.layer !== 'string' || !value.layer.trim() || typeof value.repo !== 'string' || typeof value.to !== 'string'
    || !Array.isArray(reset) || reset.some((key) => typeof key !== 'string' || !key) || new Set(reset).size !== reset.length) throw new Error('INVALID_DATA_REQUEST');
  const theme = themePath(value.theme);
  let editor;
  try { editor = editorURL(value.editor); } catch { throw new Error('INVALID_EDITOR_URL'); }
  let repo, to;
  try { repo = realpathSync(value.repo); to = sha(repo, value.to); } catch { throw new Error('INVALID_DATA_REQUEST'); }
  release(repo, to);
  dataSource(repo, to, theme, reset);
  return {mode: 'data', editor, layer: value.layer, repo, to, theme, reset: [...reset]};
}
/** The pinned request of any mode, with the Ego profile only when it names one: the approval then binds that profile. */
export function request(value) {
  const profile = value?.profile;
  if (profile !== undefined && (typeof profile !== 'string' || !profile.trim())) throw new Error('EGO_PROFILE_INVALID');
  return {...modeRequest(value), ...(profile === undefined ? {} : {profile})};
}
function modeRequest(value) {
  if (value?.mode === 'private-test') return privateRequest(value);
  if (value?.mode === 'export') return {mode: 'export', editor: editorURL(value.editor)};
  if (value?.mode === 'field') return fieldRequest(value);
  if (value?.mode === 'data') return dataRequest(value);
  if (value?.mode === 'create') return createRequest(value);
  if (value.mode !== 'update' || !value.repo || !value.to || !value.product) throw new Error('INVALID_REQUEST');
  if (value.replaceDefaults !== undefined && typeof value.replaceDefaults !== 'boolean') throw new Error('INVALID_REQUEST');
  const each = Array.isArray(value.layers) && value.layers.some(plainObject);
  if (each) value = {...value, layers: updateLayers(value)};
  else if (!Array.isArray(value.layers) || !value.layers.length || value.layers.some((v) => typeof v !== 'string' || !v.trim())
    || new Set(value.layers).size !== value.layers.length) throw new Error('INVALID_LAYER_NAMES');
  const result = {...value, repo: realpathSync(value.repo)};
  result.to = sha(result.repo, value.to);
  release(result.repo, result.to);
  result.editor = editorURL(value.editor);
  result.from = sha(result.repo, value.from);
  return result;
}
const zipHash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const LAYER_KEYS = ['name', 'repo', 'to', 'dir', 'data', 'geometry'];
/** One layer of a create: its pinned commit on origin, its folder, its DATA and its explicit geometry. */
function createLayer(value) {
  if (!plainObject(value) || Object.keys(value).some((key) => !LAYER_KEYS.includes(key)) || typeof value.repo !== 'string' || typeof value.to !== 'string') throw new Error('INVALID_LAYER_REQUEST');
  const {name, dir, data} = value;
  if (dir !== undefined && !plainPath(dir)) throw new Error('INVALID_LAYER_REQUEST');
  for (const key of AXES) {
    if (!Number.isSafeInteger(value.geometry?.[key]) || (['width', 'height'].includes(key) && value.geometry[key] < 1)) throw new Error('EXPLICIT_GEOMETRY_REQUIRED');
  }
  const repo = realpathSync(value.repo);
  const layer = {name, repo, to: sha(repo, value.to), ...(dir ? {dir} : {}), ...(data === undefined ? {} : {data}),
    geometry: Object.fromEntries(AXES.map((key) => [key, value.geometry[key]]))};
  release(repo, layer.to);
  layerData(layer);
  return layer;
}
/**
 * A create names the overlay, its destination, the delivery zip and its layers, from the bottom one to the top one. One
 * layer may also come as `layers: ["name"]` with its own keys beside it, and is turned into the list here: past this
 * function a create has one shape.
 */
function createRequest(value) {
  if (!value.product) throw new Error('INVALID_REQUEST');
  const {layers, repo, to, dir, data, geometry: box, ...common} = value;
  const beside = Object.fromEntries(Object.entries({repo, to, dir, data, geometry: box}).filter(([, given]) => given !== undefined));
  if (!Array.isArray(layers) || !layers.length) throw new Error('INVALID_LAYER_NAMES');
  const named = layers.every((layer) => typeof layer === 'string');
  if (!named && (Object.keys(beside).length || layers.some((layer) => typeof layer === 'string'))) throw new Error('CREATE_LAYER_FORMS_MIXED');
  const names = named ? layers : layers.map((layer) => layer?.name);
  if (names.some((name) => typeof name !== 'string' || !name.trim() || name !== name.trim()) || new Set(names).size !== names.length || (named && names.length !== 1)) throw new Error('INVALID_LAYER_NAMES');
  if (!value.noteBinding || value.noteBinding.product !== value.product || !/^[a-f0-9]{64}$/.test(value.noteBinding.proposalHash)) throw new Error('PRODUCT_NOTE_PLAN_REQUIRED');
  editorURL(value.defaultPage);
  if (!value.zip || !value.destination?.selector || !value.destination?.text || value.name !== '[WIDGET] ' + value.product) throw new Error('CREATE_IDENTITY_REQUIRED');
  const zip = resolve(value.zip);
  return {...common, zip, zipHash: zipHash(zip), layers: named ? [createLayer({name: names[0], ...beside})] : layers.map(createLayer)};
}
/** The layers of an update given as `{name, dir}`: each one's name and the folder of its widget at the update's two commits. */
function updateLayers({layers, dir: beside}) {
  if (beside !== undefined || layers.some((layer) => typeof layer === 'string')) throw new Error('UPDATE_LAYER_FORMS_MIXED');
  if (layers.some((layer) => !plainObject(layer) || Object.keys(layer).some((key) => !['name', 'dir'].includes(key))
    || (layer.dir !== undefined && !plainPath(layer.dir)))) throw new Error('INVALID_LAYER_REQUEST');
  const names = layers.map(({name}) => name);
  if (names.some((name) => typeof name !== 'string' || !name || name !== name.trim()) || new Set(names).size !== names.length) throw new Error('INVALID_LAYER_NAMES');
  return layers.map(({name, dir}) => ({name, ...(dir === undefined ? {} : {dir})}));
}
/** The envelope of an update given as `{name, dir}`: one code plan per distinct folder, in order of first use, and each layer's. */
function planUpdate(spec, folder) {
  const dirs = [...new Set(spec.layers.map(({dir = ''}) => dir))];
  const key = (dir) => 'code-' + (dirs.indexOf(dir) + 1);
  const codes = Object.fromEntries(dirs.map((dir) => {
    try { return [key(dir), plan({repo: spec.repo, from: spec.from, to: spec.to, ...(dir && {dir}), out: join(folder, 'upload-' + key(dir))})]; }
    catch { throw keyed('UPDATE_CODE_PLAN_REFUSED', [dir || 'repository root']); }
  }));
  return {version: 2, request: spec, editor: spec.editor, codes, layers: spec.layers.map(({name, dir = ''}) => ({name, code: key(dir)}))};
}
/** Each layer of that envelope as the answers list it: the tabs its approval changes are its own folder's. */
const updatedLayers = ({request: {to, layers}, codes, layers: planned}) => layers.map(({name, dir}, index) => (
  {name, commit: to, dir, changedTabs: changedTabs(codes[planned[index].code])}));
/** Stops unless every layer listed holds `from` in each tab its plan changes, so that those tabs are what the Save writes. */
function requireAtFrom(envelope) {
  const ahead = updatedLayers(envelope).flatMap(({name, changedTabs: tabs}) => {
    const scan = envelope.baseline.scans[name];
    return tabs.filter((tab) => !scan[tab].startsWith('OLD ')).map((tab) => tabState(name, tab, scan[tab]));
  });
  if (ahead.length) throw keyed('LAYER_NOT_AT_FROM', ahead);
}
/** The baseline of an update's plan. A layer with other code stops it, and the stop says which commit that code is, if any. */
async function baseline(page, envelope) {
  try { return await observeUpdate(page, envelope); } catch (error) {
    if (!error.scanned) throw error;
    const {repo, to, dir, layers} = envelope.request;
    const {layer, tabs} = error.scanned;
    let found;
    try { found = layerCommit({repo, to, tabs, dir: envelope.codes ? layers.find(({name}) => name === layer).dir : dir}); }
    catch { found = {commit: null, searched: 0, reason: 'The layer could not be compared with the repository\'s commits: Git refused the search.'}; }
    throw Object.assign(error, {layerCommit: {layer, ...found}});
  }
}
/** What an update's plan says of the DATA when a default changed, and what to do about each stored value that stays behind. */
function storedAnswer({stored, replaceable}, replace) {
  if (!stored) return {};
  const behind = stored.some((entry) => entry.action === 'keep' && ['old default', 'edited'].includes(entry.stored));
  const other = 'run `export` to read the stored values, then the `data` mode to change them';
  return {storedDefaults: stored, ...(behind ? {
    warning: 'The code has a new default, but DATA keeps the previous value in each storedDefaults entry that is an old default or edited, with action keep, and that is what a buyer imports.',
    next: replaceable && !replace ? `To replace, in the same Save, each value still at the old default, plan again into a new folder with "replaceDefaults": true. For an edited value, ${other}.`
      : `To change them, ${other}.`} : {})};
}
const DASHBOARD = 'https://streamelements.com/dashboard/overlays';
const CREATE_LINK = 'https://streamelements.com/overlay/new/editor?er=1';
/**
 * The dashboard on the approved account with its whole overlay list, and no overlay of this name. The account shows a
 * while after the page loads and the cards later still, so each is waited for: the list is whole once the page holds as
 * many overlay ids as its "All<n>" button says, and a page without that button is still loading. A name is looked for in
 * the text of a card, the nearest ancestor with an overlay link, whatever element holds it.
 */
async function clearDashboard(page, {name, destination}, {accountMs = 15_000, listMs = 15_000, intervalMs} = {}) {
  await page.goto(DASHBOARD);
  await until(page, ({selector, text}) => [...document.querySelectorAll(selector)]
    .filter((el) => el.getClientRects().length && el.textContent.trim() === text).length === 1, destination, {ms: accountMs, intervalMs, error: 'DESTINATION_NOT_CONFIRMED'});
  const {named} = await until(page, (name) => {
    const ids = (root) => new Set([...root.querySelectorAll('a[href*="/overlay/"]')].map((el) => /\/overlay\/([a-f0-9]{24})(?:\/|$)/.exec(el.getAttribute('href'))?.[1]).filter(Boolean));
    const totals = [...document.querySelectorAll('button')].filter((el) => el.getClientRects().length)
      .map((el) => /^All\s*(\d+|\d{1,3}(?:[,.]\d{3})+)$/.exec(el.textContent.trim())?.[1]).filter(Boolean);
    if (totals.length !== 1 || Number(totals[0].replace(/[,.]/g, '')) !== ids(document).size) return null;
    const plain = (text) => text.replace(/\s+/g, ' ').trim();
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let named = false;
    while (!named && texts.nextNode()) {
      if (plain(texts.currentNode.data) !== plain(name)) continue;
      let card = texts.currentNode.parentElement;
      while (card && !ids(card).size) card = card.parentElement;
      named = Boolean(card) && ids(card).size === 1;
    }
    return {named};
  }, name, {ms: listMs, intervalMs, error: 'OVERLAY_LIST_UNCONFIRMED'});
  if (named) throw new Error('DUPLICATE_OVERLAY_RECONCILE');
}
/**
 * Allocates the overlay: the validated creation link in the task's own page (its `noopener` tab could escape the task),
 * the intent persisted, Start clicked ONCE. The editor's name field shows before its address does, so the id is
 * recorded only once both do; with none by the deadline an overlay may exist, and nothing creates again.
 */
async function allocate(page, spec, checkpoint, persist, at, options) {
  at('DASHBOARD');
  await clearDashboard(page, spec, options);
  at('OPEN_CREATE');
  const href = await page.evaluate((dashboard) => {
    if (location.href !== dashboard) return null;
    const links = [...document.querySelectorAll('button, [role="menuitem"], a')]
      .filter((el) => el.getClientRects().length && el.textContent.trim() === 'New overlay');
    return links.length === 1 && links[0].tagName === 'A' && !links[0].disabled ? links[0].href : null;
  }, DASHBOARD);
  if (href !== CREATE_LINK) throw new Error('INVALID_CREATE_LINK');
  await page.goto(href);
  if (await page.evaluate(() => location.href) !== href) throw new Error('CREATE_TARGET_CHANGED');
  const start = await control(page, [{selector: 'button, [role="menuitem"], a', text: 'Start'}], options);
  checkpoint.phase = 'create-intent';
  persist(checkpoint);
  at('START_CREATE');
  try { await page.evaluate((selector) => { document.querySelector(selector).click(); }, start.selector); } catch { /* A lost answer still waits for the id. */ }
  const url = await until(page, () => {
    const shown = [...document.querySelectorAll('input[aria-label="Overlay name"]')].filter((el) => el.getClientRects().length);
    return shown.length === 1 && /^\/overlay\/[a-f0-9]{24}\/editor\/?$/.test(location.pathname) ? location.origin + location.pathname : null;
  }, undefined, {ms: options.addressMs ?? 30_000, intervalMs: options.intervalMs, error: 'CREATE_ID_UNCERTAIN_RECONCILE'});
  checkpoint.editor = editorURL(url);
  checkpoint.phase = 'created';
  persist(checkpoint);
}
/** The overlay's name in the editor; with `write`, a new overlay's "Unnamed overlay" becomes it (Enter saves the name by itself). */
async function overlayName(page, name, write, {nameMs = 15_000, intervalMs} = {}) {
  const field = 'input[aria-label="Overlay name"]';
  const shows = (accept) => until(page, (selector) => {
    const [input, ...others] = document.querySelectorAll(selector);
    return input && !others.length && input.getClientRects().length && !input.disabled && !input.readOnly && input.type === 'text' ? input.value : null;
  }, field, {ms: nameMs, intervalMs, error: 'OVERLAY_NAME_UNCONFIRMED', accept});
  const shown = await shows((value) => value === name || (write && value === 'Unnamed overlay'));
  if (shown === name) return;
  await acting(page.fill(field, name), 'OVERLAY_NAME_UNCONFIRMED');
  await acting(page.press(field, 'Enter'), 'OVERLAY_NAME_UNCONFIRMED');
  await shows((value) => value === name);
}
/**
 * Creates the approved overlay, or takes it up again from its checkpoint, and writes its receipt. Until the Save only the
 * name is on the server, so a run that stopped before it starts over in a new page, which must show the overlay empty
 * (the page left behind may hold unsaved layers); past the save intent an overlay is only read back.
 */
async function publishCreate({task, page, envelope, layers, checkpoint, persist, folder, verify, at, options}) {
  const spec = envelope.request;
  if (checkpoint.phase === 'create-intent') throw new Error('CREATE_ID_UNCERTAIN_RECONCILE');
  if (verify && !checkpoint.editor) throw new Error('CREATE_ID_REQUIRED_FOR_VERIFY');
  if (verify && checkpoint.phase === 'created') throw new Error('PUBLICATION_NOT_VERIFIED');
  for (const {code} of layers) validateUploads(code);
  if (checkpoint.editor) {
    page = await task.newPage();
    // The page scripts refuse a tab in the background.
    await page.cdp?.('Page.bringToFront').catch(() => {});
    await navigateEditor(page, checkpoint.editor, {beforeWrite: checkpoint.phase === 'created'});
  } else await allocate(page, spec, checkpoint, persist, at, options);
  const {editor} = checkpoint;
  const readBack = async (checks) => {
    await target(page, editor);
    await overlayName(page, spec.name, false, options);
    await load(page);
    return readLayers(page, layers, {...options, ...checks});
  };
  let result;
  if (checkpoint.phase === 'created') {
    at('CONFIGURE');
    await target(page, editor);
    const state = await until(page, () => (document.querySelector('[data-editor-action="Select widget"], .widget-layers-list-item') ? 'layers'
      : document.body.innerText.includes('Start building your stream by adding a widget') ? 'empty' : null), undefined,
    {ms: options.readyMs ?? 30_000, intervalMs: options.intervalMs, error: 'EDITOR_NOT_READY'});
    if (state !== 'empty') throw new Error('CREATE_OVERLAY_NOT_EMPTY_RECONCILE');
    await overlayName(page, spec.name, true, options);
    await load(page);
    const before = [];
    for (const [index, layer] of layers.entries()) {
      at('LAYER_' + (index + 1));
      await target(page, editor);
      await addLayer(page, layer.name, before, options);
      before.unshift(layer.name);
      await geometry(page, layer.geometry, true, options);
      await writeLayer(page, layer, options);
    }
    at('CHECK_BEFORE_SAVE');
    const written = await readBack({stop: 'PRE_SAVE_MISMATCH', measure: true});
    at('SAVE');
    const confirmation = await saveOnce(page, editor, checkpoint, persist, options);
    at('READ_BACK');
    const {hashes} = await readBack({stop: 'PERSISTENCE_INCONCLUSIVE_NO_RETRY', before: written.labels});
    result = {state: 'saved-and-reopened', confirmation, hashes,
      labels: Object.fromEntries(Object.entries(written.labels).map(([name, measured]) => [name, measured.labels.length]))};
  } else {
    at('READ_BACK');
    const {hashes} = await readBack({stop: 'PERSISTENCE_INCONCLUSIVE_NO_RETRY'});
    result = {state: verify ? 'verified-without-save' : 'already-applied', hashes};
  }
  const receipt = {version: 2, kind: 'se-editor-publication', planDigest: digest(envelope), product: spec.product, editor, zipHash: spec.zipHash,
    layers: receiptLayers(envelope), verified: {name: true, order: true, geometry: true, tabs: true, data: true}, noteProposalHash: spec.noteBinding.proposalHash};
  const receiptPath = join(folder, 'receipt.json');
  privateJSON(receiptPath, receipt);
  checkpoint.phase = 'publication-verified';
  checkpoint.receiptHash = digest(receipt);
  persist(checkpoint);
  return {ok: true, ...result, editor, receipt: receiptPath, receiptHash: checkpoint.receiptHash};
}
/**
 * A create's envelope: one extraction of the default widget, one code plan per distinct widget (repository, commit and
 * folder), and each layer's plan key with the hashes of its DATA and FIELDS.
 */
async function planCreate(spec, folder, findDefault) {
  const base = await findDefault({page: spec.defaultPage, out: join(folder, 'default')});
  const from = {'': base.commit};
  const keys = new Map();
  const codes = {};
  const layers = spec.layers.map((layer) => {
    const {name, repo, to, dir = ''} = layer;
    const widget = JSON.stringify([repo, to, dir]);
    if (!keys.has(widget)) {
      const key = 'code-' + (keys.size + 1);
      git(base.repo, 'fetch', '-q', '--no-tags', repo, to);
      from[dir] ??= commitUnder(base.repo, dir);
      try { codes[key] = plan({repo: base.repo, from: from[dir], to, ...(dir ? {dir} : {}), out: join(folder, 'upload-' + key)}); } catch { throw new Error('CREATE_CODE_PLAN_REFUSED'); }
      keys.set(widget, key);
    }
    const data = layerData(layer);
    return {name, code: keys.get(widget), ...(data ? {dataHash: digest(data.theme), fieldsHash: data.fieldsHash} : {})};
  });
  return {version: 2, request: spec, codes, layers};
}
const changedTabs = (code) => Object.keys(code.tabs).filter((tab) => code.tabs[tab].old !== code.tabs[tab].new);
const defaultLists = ({changedDefaults, newFields}) => ({changedDefaults, newFields});
const exportFiles = {html: 'index.html', css: 'style.css', js: 'script.js', fields: 'fields.json', data: 'data.json'};
async function exportWidgets(page, editor, folder) {
  await page.goto(editor);
  await target(page, editor);
  await load(page);
  if ((await ready(page, [])).closed) {
    requireOK(await call(page, 'seEditor.showLayers'), 'LAYERS_CLOSED');
    await ready(page, []);
  }
  const {layers: names} = requireOK(await call(page, 'seEditor.layers'), 'NO_LAYERS');
  const layers = [];
  for (const [index, name] of names.entries()) {
    await target(page, editor);
    const {tabs} = requireOK(await call(page, 'seEditor.exportLayer', {index, names}), 'EXPORT_LAYER_FAILED');
    const directory = 'layer-' + (index + 1);
    const path = join(folder, directory);
    mkdirSync(path, {mode: 0o700});
    const sha256 = {};
    for (const [tab, file] of Object.entries(exportFiles)) {
      const bytes = Buffer.from(tabs[tab], 'utf8');
      writeFileSync(join(path, file), bytes, {mode: 0o600, flag: 'wx'});
      sha256[file] = createHash('sha256').update(bytes).digest('hex');
    }
    layers.push({name, directory, sha256});
  }
  return {ok: true, mode: 'export', state: 'exported', saveCount: 0, layers};
}

// The Ego profile signed in to StreamElements, for a request that names none.
const DEFAULT_PROFILE = 'Default';
/**
 * Opens a task space by name in one Ego profile, never in whichever one Ego would pick. Ego takes `profileId` only for a
 * new space, so a space that a stopped run left open is resumed by its name alone, once its profile is the one asked for.
 */
async function openSpace(runtime, name, profile = DEFAULT_PROFILE) {
  if (!(await runtime.profiles()).some(({id}) => id === profile)) throw keyed('EGO_PROFILE_NOT_FOUND', [profile]);
  const open = (await runtime.listTaskSpaces()).filter((space) => space.name === name);
  const elsewhere = open.find(({profileId}) => profileId !== profile);
  if (elsewhere) throw keyed('EGO_PROFILE_MISMATCH', [profile, elsewhere.profileId]);
  return open.length ? runtime.taskSpace(name) : runtime.taskSpace(name, {profileId: profile});
}
/** What a profile stop adds to the answer of a mode that names no other error's detail. */
const profileStop = ({message, keys}) => (/^EGO_PROFILE_[A-Z_]+$/.test(message) ? {error: message, ...(keys ? {keys} : {})} : {});
export async function runEgo(runtime, config) {
  let stage = 'START';
  let task;
  try {
    const input = readJSON(config.input);
    const folder = resolve(config.folder);
    if (config.action === 'private-test' || input.mode === 'private-test') {
      const report = {mode: 'private-test', editorSource: editorSources.includes(input.editorSource)
        ? input.editorSource : 'unknown', saveCount: 0, emulated: []};
      try {
        if (config.action !== input.mode) throw new Error('PRIVATE_ACTION_REQUIRED');
        const spec = request(input);
        task = await openSpace(runtime, 'SE private ' + randomBytes(12).toString('hex'), spec.profile);
        await privateTest(task.page('p1'), spec, report);
        await task.finish({keep: []});
        return {...report, ok: true, state: 'restored-without-save'};
      } catch (error) {
        return {...report, ok: false, state: 'stopped', taskSpaceId: task?.spaceId,
          error: /^[A-Z_]+$/.test(error.message) ? error.message : 'PRIVATE_TEST_INCONCLUSIVE', ...profileStop(error)};
      }
    }
    if (config.action === 'export' || input.mode === 'export') {
      stage = 'EXPORT';
      if (config.action !== 'export' || input.mode !== 'export') throw new Error('EXPORT_ACTION_REQUIRED');
      const {editor, profile} = request(input);
      task = await openSpace(runtime, 'SE export ' + digest({folder}).slice(0, 16), profile);
      const result = await exportWidgets(task.page('p1'), editor, folder);
      await task.finish({keep: []});
      return result;
    }
    const envelopeFile = join(folder, 'plan.json');
    const checkpointFile = join(folder, 'checkpoint.json');
    let envelope = config.action !== 'plan' ? readJSON(envelopeFile) : null;
    if (envelope && digest(envelope) !== config.approve) throw new Error('PLAN_APPROVAL_HASH_MISMATCH');
    // A plan of an earlier version has one layer and another way to resume: it opens nothing, and a new plan replaces it.
    if (envelope?.request.mode === 'create' && envelope.version !== 2) throw new Error('CREATE_PLAN_OUTDATED');
    const spec = envelope ? envelope.request : request({...input, ...(config.dir ? {dir: config.dir} : {})});
    if (envelope && config.dir && config.dir !== (spec.mode === 'create' ? spec.layers[0].dir : spec.dir)) throw new Error('PLAN_DIRECTORY_MISMATCH');
    if (envelope && spec.mode !== 'field') {
      for (const {repo, to} of spec.mode === 'create' ? spec.layers : [spec]) {
        if (sha(repo, to) !== to) throw new Error('COMMIT_CHANGED');
        release(repo, to);
      }
      if (spec.mode === 'create' && zipHash(spec.zip) !== spec.zipHash) throw new Error('ZIP_CHANGED');
    }
    // Each new layer with its code plan and its DATA, read again at the commit against the hashes the approval binds.
    const layers = envelope && spec.mode === 'create' ? spec.layers.map((layer, index) => {
      const data = layerData(layer);
      const approved = envelope.layers[index];
      if (data && (digest(data.theme) !== approved.dataHash || data.fieldsHash !== approved.fieldsHash)) throw new Error('DATA_THEME_CHANGED');
      return {name: layer.name, geometry: layer.geometry, code: envelope.codes[approved.code], data};
    }) : null;
    // A DATA swap rereads its theme and FIELDS at the commit, and the approval binds their hashes.
    const source = spec.mode === 'data' ? dataSource(spec.repo, spec.to, spec.theme, spec.reset) : null;
    if (envelope && source && (source.themeHash !== envelope.data?.themeHash || source.fieldsHash !== envelope.data?.fieldsHash)) throw new Error('DATA_THEME_CHANGED');
    task = await openSpace(runtime, 'SE publish ' + digest({folder}).slice(0, 16), spec.profile);
    const page = task.page('p1');
    const checkpoint = checkpointAt(checkpointFile);
    const options = runtime.options ?? {}; // A test's shorter deadlines.
    const persist = value => privateJSON(checkpointFile, value);
    if (config.action === 'plan' && spec.mode === 'field') {
      stage = 'PLAN_FIELD';
      await page.goto(spec.editor);
      const {field} = await planField(page, spec, options);
      envelope = {version: 1, request: spec, editor: spec.editor, field};
      privateJSON(envelopeFile, envelope, true);
      await task.finish({keep: []});
      return {ok: true, state: 'planned', plan: envelopeFile, approval: digest(envelope), mode: 'field', editor: spec.editor, ...field, saveCount: 1};
    }
    if (config.action === 'plan' && spec.mode === 'data') {
      stage = 'PLAN_DATA';
      await page.goto(spec.editor);
      const {data, summary} = await planData(page, spec, source);
      envelope = {version: 1, request: spec, editor: spec.editor, data};
      privateJSON(envelopeFile, envelope, true);
      await task.finish({keep: []});
      return {ok: true, state: 'planned', plan: envelopeFile, approval: digest(envelope), mode: 'data', editor: spec.editor, ...summary, saveCount: 1};
    }
    if (config.action === 'plan') {
      stage = 'PLAN_SOURCE';
      if (spec.mode === 'create') {
        // A test hands its own default widget over; the entry point reads StreamElements' public bundle.
        envelope = await planCreate(spec, folder, runtime.defaultWidget ?? defaultWidget);
        stage = 'DASHBOARD';
        await clearDashboard(page, spec, options);
        privateJSON(envelopeFile, envelope, true);
        await task.finish({keep: []});
        return {ok: true, state: 'planned', mode: 'create', plan: envelopeFile, approval: digest(envelope), product: spec.product, name: spec.name,
          layers: spec.layers.map(({name, to, dir, geometry: box, data}, index) => ({name, commit: to, dir, geometry: box,
            data: data && Object.keys(data), changedTabs: changedTabs(envelope.codes[envelope.layers[index].code])})),
          zipHash: spec.zipHash, destination: spec.destination.text, noteBinding: spec.noteBinding, saveCount: 1};
      }
      if (spec.layers.some(plainObject)) {
        envelope = planUpdate(spec, folder);
        await navigateEditor(page, spec.editor, {beforeWrite: true});
        stage = 'PLAN_BASELINE';
        envelope.baseline = await baseline(page, envelope);
        requireAtFrom(envelope);
        const data = await planDefaults(page, envelope, options);
        if (data.defaults) envelope.defaults = data.defaults;
        privateJSON(envelopeFile, envelope, true);
        await task.finish({keep: []});
        return {ok: true, state: 'planned', plan: envelopeFile, approval: digest(envelope), from: spec.from, to: spec.to,
          layers: updatedLayers(envelope).map((layer, index) => ({...layer, ...defaultLists(envelope.codes[envelope.layers[index].code])})),
          ...storedAnswer(data, spec.replaceDefaults), ...leftOutLayers(envelope.baseline), product: spec.product, editor: spec.editor, noteBinding: spec.noteBinding, saveCount: 1};
      }
      const code = plan({repo: spec.repo, from: spec.from, to: spec.to, dir: spec.dir, out: join(folder, 'upload')});
      await navigateEditor(page, spec.editor, {beforeWrite: true});
      stage = 'PLAN_BASELINE';
      envelope = {version: 1, request: spec, editor: spec.editor, code, layers: spec.layers};
      envelope.baseline = await baseline(page, envelope);
      const data = await planDefaults(page, envelope, options);
      if (data.defaults) envelope.defaults = data.defaults;
      privateJSON(envelopeFile, envelope, true);
      await task.finish({keep: []});
      return {ok: true, state: 'planned', plan: envelopeFile, approval: digest(envelope), from: code.from, to: code.to, layers: spec.layers, product: spec.product, editor: spec.editor, changedTabs: changedTabs(code),
        ...defaultLists(code), ...storedAnswer(data, spec.replaceDefaults), noteBinding: spec.noteBinding, saveCount: 1};
    }
    stage = 'APPLY';
    if (spec.mode === 'create') {
      const done = await publishCreate({task, page, envelope, layers, checkpoint, persist, folder, verify: config.action === 'verify', at: (step) => { stage = step; }, options});
      await task.finish({keep: []});
      return done;
    }
    if (spec.mode === 'update') await navigateEditor(page, envelope.editor, {beforeWrite: checkpoint.phase === 'planned' && config.action === 'apply'});
    else await page.goto(envelope.editor);
    if (spec.mode === 'field') {
      const done = config.action === 'verify' ? await verifyField(page, envelope, checkpoint, persist) : await applyField(page, envelope, checkpoint, persist, options);
      await task.finish({keep: []});
      return done;
    }
    if (spec.mode === 'data') {
      stage = config.action === 'verify' ? 'VERIFY_DATA' : 'APPLY_DATA';
      const done = config.action === 'verify' ? await verifyData(page, envelope, checkpoint, persist, source) : await applyData(page, envelope, checkpoint, persist, source);
      await task.finish({keep: []});
      return done;
    }
    const eachLayer = {...(envelope.codes ? {layers: updatedLayers(envelope)} : {}),
      ...(envelope.defaults ? {replacedDefaults: envelope.defaults.map(({layer, replace}) => ({layer, keys: replace}))} : {})};
    if (config.action === 'verify') {
      // A Save whose acknowledgement was lost is reconciled here: the four hashes per layer read back exactly move a
      // save-intent checkpoint to verified, with those hashes, and nothing clicks Save.
      const reconciledSave = await reconcile(page, envelope, checkpoint, persist);
      await task.finish({keep: []});
      return {ok: true, state: 'verified-without-save', hashes: reconciledSave.hashes, ...eachLayer, ...(envelope.codes ? {leftOut: reconciledSave.leftOut} : {})};
    }
    const result = await applyTransaction(page, envelope, checkpoint, persist);
    await task.finish({keep: []});
    return {...result, ...eachLayer};
  } catch (error) {
    if (stage === 'EXPORT') return {ok: false, state: 'stopped', stage, error: 'EXPORT_INCOMPLETE', taskSpaceId: task?.spaceId, ...profileStop(error)};
    // Keep the task's pages for diagnosis, never close someone else's tabs or dismiss a dialog.
    return {ok: false, state: 'stopped', stage, taskSpaceId: task?.spaceId, error: /^[A-Z_]+$/.test(error.message) ? error.message : 'EGO_OR_UI_INCONCLUSIVE', ...(Array.isArray(error.keys) ? {keys: error.keys} : {}),
      ...(error.layerCommit ? {layerCommit: error.layerCommit} : {}), ...(error.next ? {next: error.next} : {}), ...(error.pageError === undefined ? {} : {pageError: error.pageError}), resume: 'Inspect checkpoint and task pages; do not repeat Save or create blindly.'};
  }
}
/**
 * Which stream carries the script's console.log is the ego-browser build's choice: older builds print it on stdout,
 * the current one on stderr (#73). The script prefixes its answer with a mark made for this run, and only a line with
 * that mark counts, from stdout first and then stderr: a page's console message or Ego's own output cannot pass for
 * the answer. No marked line means Ego is missing or the run was interrupted.
 */
export const answerMark = () => `SE_EGO_ANSWER_${randomBytes(16).toString('hex')}:`;
export function egoAnswer(run, mark) {
  for (const stream of [run?.stdout, run?.stderr]) {
    for (const line of String(stream ?? '').split('\n')) {
      const at = line.indexOf(mark);
      if (at < 0) continue;
      try {
        const value = JSON.parse(line.slice(at + mark.length));
        if (value && typeof value.ok === 'boolean') return value;
      } catch {}
    }
  }
  return null;
}
function entryPoint() {
  try { return Boolean(process.argv[1] && realpathSync(process.argv[1]) === modulePath); } catch { return false; }
}
if (entryPoint()) {
  const [action, ...args] = process.argv.slice(2);
  const option = (key) => args[args.indexOf(key) + 1];
  if (!['plan', 'apply', 'verify', 'export', 'private-test'].includes(action) || !args.includes('--input') || !args.includes('--out') || (['apply', 'verify'].includes(action) && !args.includes('--approve'))) {
    console.log('Usage: node se-editor-ego.mjs plan|apply|verify|export|private-test --input <request.json> --out <task-folder> [--dir <customer-build>] [--approve <plan-sha256>]');
    process.exit(2);
  }
  const config = {action, input: resolve(option('--input')), folder: resolve(option('--out')), dir: args.includes('--dir') ? option('--dir') : null, approve: args.includes('--approve') ? option('--approve') : null};
  if (action === 'plan') mkdirSync(config.folder, {recursive: true, mode: 0o700});
  if (action === 'private-test') {
    try { mkdirSync(config.folder, {mode: 0o700}); }
    catch { console.log(JSON.stringify({ok: false, error: 'NEW_PRIVATE_FOLDER_REQUIRED'})); process.exit(1); }
  }
  if (action === 'export') {
    try { mkdirSync(config.folder, {mode: 0o700}); }
    catch { console.log(JSON.stringify({ok: false, error: 'NEW_EXPORT_FOLDER_REQUIRED'})); process.exit(1); }
  }
  const mark = answerMark();
  const script = `const m = await import(${JSON.stringify(modulePath)}); console.log(${JSON.stringify(mark)} + JSON.stringify(await m.runEgo({taskSpace, profiles, listTaskSpaces}, ${JSON.stringify(config)})));`;
  let result;
  const lock = join(config.folder, 'operation.lock');
  try { mkdirSync(lock); } catch { console.log(JSON.stringify({ok: false, error: 'OPERATION_LOCKED_RECONCILE'})); process.exit(1); }
  try { result = spawnSync('ego-browser', ['nodejs'], {input: script, encoding: 'utf8', maxBuffer: 1024 * 1024}); }
  finally { rmdirSync(lock); }
  // Do not forward Ego diagnostics: URLs, console messages or field content must not enter agent context.
  const answer = egoAnswer(result, mark);
  if (answer) privateJSON(join(config.folder, 'result.json'), answer, action === 'export' || action === 'private-test');
  console.log(JSON.stringify(answer || {ok: false, error: 'EGO_UNAVAILABLE_OR_INTERRUPTED', state: 'inspect-task-before-retry'}));
  process.exit(answer?.ok ? 0 : 1);
}
