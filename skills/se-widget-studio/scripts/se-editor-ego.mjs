#!/usr/bin/env node
/** Short entry point. Data stays in local JSON files; Ego receives paths, never widget text in agent context. */
import {createHash, randomBytes} from 'node:crypto';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync, rmdirSync} from 'node:fs';
import {resolve, join, posix} from 'node:path';
import {fileURLToPath} from 'node:url';
import {plan, tabHash} from './se-editor-plan.mjs';
import {editorSources, privateRequest, privateTest} from './se-editor-private.mjs';
import {defaultWidget} from './se-editor-default.mjs';
import {call, load, ready, applyTransaction, planField, applyField, verifyField, planData, applyData, verifyData, observe, editorURL, digest, privateJSON, readJSON, checkpointAt, requireOK, confirmed, reconcile, target} from './se-editor-transaction.mjs';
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
function themePath(value) {
  if (typeof value !== 'string' || !value.endsWith('.json') || value.startsWith('/') || value.includes('\\') || value.includes('\0')
    || posix.normalize(value) !== value || value.split('/').some((part) => ['', '.', '..'].includes(part))) throw new Error('INVALID_DATA_REQUEST');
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
  const fieldsText = fieldsBytes.toString('utf8');
  let parsed, fields;
  try { parsed = JSON.parse(themeText); } catch { throw new Error('DATA_THEME_INVALID'); }
  try { fields = JSON.parse(fieldsText); } catch { throw new Error('DATA_FIELDS_INVALID'); }
  if (!plainObject(parsed)) throw new Error('DATA_THEME_INVALID');
  if (!plainObject(fields)) throw new Error('DATA_FIELDS_INVALID');
  if (Object.keys(parsed).some((key) => !Object.hasOwn(fields, key))) throw new Error('DATA_THEME_KEY_NOT_IN_FIELDS');
  if (reset.some((key) => !Object.hasOwn(fields, key) || Object.hasOwn(parsed, key))) throw new Error('INVALID_DATA_REQUEST');
  const defaults = Object.fromEntries(Object.entries(fields).map(([key, entry]) => [key,
    plainObject(entry) && Object.hasOwn(entry, 'value') ? {has: true, value: entry.value} : {has: false}]));
  return {themeText, theme: parsed, defaults, themeHash: createHash('sha256').update(themeBytes).digest('hex'), fieldsHash: tabHash('fields', fieldsText)};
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
export function request(value) {
  if (value?.mode === 'private-test') return privateRequest(value);
  if (value?.mode === 'export') return {mode: 'export', editor: editorURL(value.editor)};
  if (value?.mode === 'field') return fieldRequest(value);
  if (value?.mode === 'data') return dataRequest(value);
  if (!['update', 'create'].includes(value.mode) || !value.repo || !value.to || !value.product) throw new Error('INVALID_REQUEST');
  if (!Array.isArray(value.layers) || !value.layers.length || value.layers.some((v) => typeof v !== 'string' || !v.trim())
    || new Set(value.layers).size !== value.layers.length) throw new Error('INVALID_LAYER_NAMES');
  const result = {...value, repo: realpathSync(value.repo)};
  result.to = sha(result.repo, value.to);
  release(result.repo, result.to);
  if (value.mode === 'update') {
    result.editor = editorURL(value.editor);
    result.from = sha(result.repo, value.from);
  } else {
    if (!value.noteBinding || value.noteBinding.product !== value.product || !/^[a-f0-9]{64}$/.test(value.noteBinding.proposalHash)) throw new Error('PRODUCT_NOTE_PLAN_REQUIRED');
    if (value.dir) throw new Error('CREATE_REQUIRES_ROOT_LAYOUT');
    editorURL(value.defaultPage);
    if (!value.zip || !value.destination?.selector || !value.destination?.text || !value.defaultPage
      || value.name !== '[WIDGET] ' + value.product || value.layers.length !== 1) throw new Error('CREATE_IDENTITY_REQUIRED');
    for (const key of ['width', 'height', 'left', 'top']) {
      if (!Number.isSafeInteger(value.geometry?.[key]) || value.geometry[key] < (['width','height'].includes(key) ? 1 : 0)) throw new Error('EXPLICIT_GEOMETRY_REQUIRED');
    }
    result.zip = resolve(value.zip);
    result.zipHash = createHash('sha256').update(readFileSync(result.zip)).digest('hex');
  }
  return result;
}
// Explicit recovery of a named editor only. Never navigate away from a possibly unsaved layer.
async function resumeNamed(task, page, envelope, checkpoint, mark) {
  const {editor} = checkpoint, {request: spec} = envelope;
  const binding = digest({editor, plan: digest(envelope)});
  if (checkpoint.phase !== 'configure-intent' || checkpoint.baseline || checkpoint.receiptHash ||
      spec.layers.length !== 1 ||
      spec.layers[0] !== 'Custom widget') throw new Error('NAMED_CHECKPOINT_MISMATCH');
  await nameOverlay(page, spec.name, false, editor);
  const dashboards = (await task.tabs()).filter(t => t.openedBy === 'agent' && t.url === 'https://streamelements.com/dashboard/overlays');
  if (dashboards.length !== 1) throw new Error('NAMED_DASHBOARD_REQUIRED');
  const dashboard = task.page(dashboards[0].label);
  await destination(dashboard, spec.destination);
  requireOK(await dashboard.evaluate(({editor, name}) => {
    const links = [...document.links].filter(a => a.textContent.trim() === 'Edit' && a.pathname.endsWith('/editor'));
    const cards = links.map(a => ({url: a.origin + a.pathname, lines: a.parentElement.parentElement.parentElement.innerText.split('\n')}));
    const named = cards.filter(c => c.lines.includes(name));
    return {ok: named.length === 1 && named[0].url === editor && named[0].lines.some(t => t.startsWith('1080p')) &&
      cards.filter(c => c.url === editor).length === 1};
  }, {editor, name: spec.name}), 'NAMED_CARD_MISMATCH');
  const empty = (menu = false) => page.evaluate(menu => {
    const dialogs = [...document.querySelectorAll('[role=dialog], dialog[open]')];
    if (menu ? dialogs.length !== 1 || document.getElementById(dialogs[0].getAttribute('aria-labelledby'))?.innerText !== 'Add widget'
      : dialogs.length !== 0) return false;
    return document.body.innerText.includes('Start building your stream by adding a widget') &&
    document.querySelector('[aria-label="Undo (ctrl+z)"]')?.disabled === true &&
      !document.querySelector('iframe, [data-editor-action="Select widget"]');
  }, menu);
  if (!checkpoint.named) {
    if (!await empty()) throw new Error('NAMED_EDITOR_NOT_EMPTY');
    checkpoint.named = {binding, steps: []};
  }
  if (!checkpoint.named.steps.includes('ADD_INTENT')) {
    for (const [step, role] of [['MENU', 'button[name="Add Widget"]'], ['CATEGORY', 'menuitem[name="Static / Custom"]'],
      ['ADD_INTENT', 'menuitem[name="Custom widget Build custom widgets using HTML, CSS and JavaScript"]']]) {
      await target(page, editor);
      await page.waitForSelector('loc=role:' + role, {timeout: 5000});
      if (!await empty(step !== 'MENU')) throw new Error('NAMED_EDITOR_NOT_EMPTY');
      mark(step);
      await page.click('loc=role:' + role);
    }
  }
  mark('CHECK_LAYER');
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 1 &&
    !document.body.innerText.includes('Start building your stream by adding a widget'), undefined, {timeout: 10000});
  await target(page, editor);
  await load(page, envelope.code);
  await ready(page, spec.layers);
  requireOK(await page.evaluate(() => {
    const rows = [...document.querySelectorAll('li[data-editor-action="Select widget"]')];
    return {ok: rows.length === 1 && rows[0].hasAttribute('data-selected') &&
      rows[0].querySelector(':scope > span')?.textContent.trim() === 'Custom widget' && document.querySelectorAll('iframe').length === 1};
  }), 'NAMED_LAYER_MISMATCH');
  mark('GEOMETRY');
  await geometry(page, spec.geometry, true);
  await geometry(page, spec.geometry, false);
  checkpoint.phase = 'configured';
  mark('CONFIGURED');
}

async function exact(page, text) {
  const end = Date.now() + 5000;
  do {
    const state = await page.evaluate(text => {
      const found = [...document.querySelectorAll('button, [role="menuitem"], a, [data-editor-action="Position, size and style toggle expand state"]')]
        .filter(el => el.getClientRects().length && (el.textContent.trim() === text ||
          (text === 'Custom widget' && el.matches('[role="menuitem"]') &&
            el.textContent.trim() === 'Custom widgetBuild custom widgets using HTML, CSS and JavaScript')));
      if (!found.length) return 'wait';
      if (found.length !== 1 || found[0].disabled) return 'stop';
      if (text !== 'Position, size and style' || found[0].getAttribute('aria-expanded') !== 'true') found[0].click();
      return 'ok';
    }, text);
    if (state === 'ok') return;
    if (state === 'stop') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < end);
  throw new Error('UI_CONTROL_MISSING_OR_AMBIGUOUS');
}
async function destination(page, spec) {
  requireOK(await page.evaluate(({selector, text}) => {
    const found = [...document.querySelectorAll(selector)].filter((el) => el.getClientRects().length && el.textContent.trim() === text);
    return {ok: found.length === 1};
  }, spec), 'DESTINATION_NOT_CONFIRMED');
}
export async function geometry(page, spec, write) {
  await exact(page, 'Position, size and style');
  const panel = '[data-editor-action="Position, size and style toggle expand state"]';
  if (await page.evaluate(selector => Boolean(document.querySelector(selector)), panel)) {
    const probe = ({panel, desired}) => {
      const headers = document.querySelectorAll(panel);
      if (headers.length !== 1 || headers[0].getAttribute('aria-expanded') !== 'true') return false;
      const section = document.getElementById(headers[0].getAttribute('aria-controls'));
      return ['Width', 'Height', 'Left', 'Top'].every(label => {
        const inputs = document.querySelectorAll('input[aria-label="' + label + '"]');
        const input = inputs[0];
        return inputs.length === 1 && section?.contains(input) && input.type === 'text' && !input.readOnly &&
          !input.disabled && input.getClientRects().length > 0 && /^-?\d+$/.test(input.value) &&
          (!desired || Number(input.value) === desired[label.toLowerCase()]);
      });
    };
    await page.waitForFunction(probe, {panel}, {timeout: 5000});
    if (write) {
      for (const label of ['Width', 'Height', 'Left', 'Top']) {
        const selector = 'input[aria-label="' + label + '"]';
        if (!await page.evaluate(probe, {panel})) throw new Error('GEOMETRY_UNCONFIRMED');
        const value = String(spec[label.toLowerCase()]);
        if (await page.evaluate(sel => document.querySelector(sel).value, selector) === value) continue;
        await page.fill(selector, value);
        await page.press(selector, 'Tab');
      }
    }
    await page.waitForFunction(probe, {panel, desired: spec}, {timeout: 5000});
    return requireOK({ok: await page.evaluate(probe, {panel, desired: spec})}, 'GEOMETRY_UNCONFIRMED');
  }
  await page.waitForFunction(() => [...document.querySelectorAll('label')].some(el =>
    el.getClientRects().length && el.textContent.trim() === 'Width'), undefined, {timeout: 5000});
  const result = await page.evaluate(({spec, write}) => {
    const values = {};
    for (const label of ['Width', 'Height', 'Left', 'Top']) {
      const labels = [...document.querySelectorAll('label')].filter((el) => el.getClientRects().length && el.textContent.trim() === label);
      if (labels.length !== 1) return {ok: false};
      const input = document.getElementById(labels[0].htmlFor);
      if (!(input instanceof HTMLInputElement) || input.type === 'password') return {ok: false};
      const key = label.toLowerCase();
      if (write) {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, String(spec[key]));
        input.dispatchEvent(new Event('input', {bubbles: true})); input.dispatchEvent(new Event('change', {bubbles: true})); input.blur();
      }
      values[key] = Number(input.value);
    }
    return {ok: Object.keys(spec).every((key) => values[key] === spec[key]), values};
  }, {spec, write});
  return requireOK(result, 'GEOMETRY_UNCONFIRMED');
}
async function nameOverlay(page, name, write, editor) {
  const selector = 'input[aria-label="Overlay name"]';
  const visible = ({selector, expected}) => {
    const inputs = document.querySelectorAll(selector);
    return inputs.length === 1 && inputs[0].getClientRects().length > 0 && !inputs[0].disabled &&
      !inputs[0].readOnly && inputs[0].type === 'text' && inputs[0].value === expected;
  };
  try {
    await page.waitForFunction(visible, {selector, expected: write ? 'Unnamed overlay' : name}, {timeout: 15000});
    await target(page, editor);
    if (write) {
      await page.fill(selector, name);
      await page.press(selector, 'Enter');
      await page.waitForFunction(visible, {selector, expected: name}, {timeout: 5000});
      await target(page, editor);
    }
  } catch (error) {
    if (error.message === 'TARGET_CHANGED_OR_LOGIN') throw error;
    throw new Error('OVERLAY_NAME_UNCONFIRMED');
  }
}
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
        task = await runtime.taskSpace('SE private ' + randomBytes(12).toString('hex'));
        await privateTest(task.page('p1'), spec, report);
        await task.finish({keep: []});
        return {...report, ok: true, state: 'restored-without-save'};
      } catch (error) {
        return {...report, ok: false, state: 'stopped', taskSpaceId: task?.spaceId,
          error: /^[A-Z_]+$/.test(error.message) ? error.message : 'PRIVATE_TEST_INCONCLUSIVE'};
      }
    }
    if (config.action === 'export' || input.mode === 'export') {
      stage = 'EXPORT';
      if (config.action !== 'export' || input.mode !== 'export') throw new Error('EXPORT_ACTION_REQUIRED');
      const {editor} = request(input);
      task = await runtime.taskSpace('SE export ' + digest({folder}).slice(0, 16));
      const result = await exportWidgets(task.page('p1'), editor, folder);
      await task.finish({keep: []});
      return result;
    }
    const envelopeFile = join(folder, 'plan.json');
    const checkpointFile = join(folder, 'checkpoint.json');
    let envelope = config.action !== 'plan' ? readJSON(envelopeFile) : null;
    if (envelope && digest(envelope) !== config.approve) throw new Error('PLAN_APPROVAL_HASH_MISMATCH');
    const spec = envelope ? envelope.request : request({...input, ...(config.dir ? {dir: config.dir} : {})});
    if (envelope && config.dir && config.dir !== spec.dir) throw new Error('PLAN_DIRECTORY_MISMATCH');
    if (envelope && spec.mode !== 'field') {
      if (sha(spec.repo, spec.to) !== spec.to) throw new Error('COMMIT_CHANGED');
      release(spec.repo, spec.to);
      if (spec.mode === 'create' && createHash('sha256').update(readFileSync(spec.zip)).digest('hex') !== spec.zipHash) throw new Error('ZIP_CHANGED');
    }
    // A DATA swap rereads its theme and FIELDS at the commit, and the approval binds their hashes.
    const source = spec.mode === 'data' ? dataSource(spec.repo, spec.to, spec.theme, spec.reset) : null;
    if (envelope && source && (source.themeHash !== envelope.data?.themeHash || source.fieldsHash !== envelope.data?.fieldsHash)) throw new Error('DATA_THEME_CHANGED');
    task = await runtime.taskSpace('SE publish ' + digest({folder}).slice(0, 16));
    const page = task.page('p1');
    const checkpoint = checkpointAt(checkpointFile);
    const persist = value => {
      if (value.named && ['save-intent', 'verified'].includes(value.phase) && !value.named.steps.includes(value.phase)) {
        stage = value.phase;
        value.named.steps.push(stage);
      }
      privateJSON(checkpointFile, value);
    };
    if (checkpoint.named && checkpoint.named.binding !== digest({editor: checkpoint.editor, plan: digest(envelope)}))
      throw new Error('NAMED_CHECKPOINT_MISMATCH');
    if (config.named !== undefined && (config.action !== 'apply' || spec.mode !== 'create' ||
        !config.named || editorURL(config.named) !== checkpoint.editor || existsSync(join(folder, 'receipt.json'))))
      throw new Error('NAMED_EDITOR_MISMATCH');
    if (config.action === 'plan' && spec.mode === 'field') {
      stage = 'PLAN_FIELD';
      await page.goto(spec.editor);
      const {field} = await planField(page, spec);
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
      let source = spec.repo, from = spec.from;
      if (spec.mode === 'create') {
        const found = await defaultWidget({page: spec.defaultPage, out: join(folder, 'default')});
        source = found.repo; from = found.commit;
        git(source, 'fetch', '-q', '--no-tags', spec.repo, spec.to);
      }
      const code = plan({repo: source, from, to: spec.to, dir: spec.dir, out: join(folder, 'upload')});
      if (spec.mode === 'create') {
        await page.goto('https://streamelements.com/dashboard/overlays');
        await destination(page, spec.destination);
        requireOK(await page.evaluate((name) => ({ok: ![...document.querySelectorAll('a, span')].some((el) => el.textContent.trim() === name)}), spec.name), 'DUPLICATE_OVERLAY_RECONCILE');
        envelope = {version: 1, request: spec, code, layers: spec.layers};
      } else {
        await page.goto(spec.editor);
        stage = 'PLAN_BASELINE';
        envelope = {version: 1, request: spec, editor: spec.editor, code, layers: spec.layers};
        envelope.baseline = await observe(page, code, spec.layers);
      }
      privateJSON(envelopeFile, envelope, true);
      await task.finish({keep: []});
      return {ok: true, state: 'planned', plan: envelopeFile, approval: digest(envelope), from: code.from, to: code.to, layers: spec.layers, product: spec.product, editor: spec.editor, changedTabs: Object.keys(code.tabs).filter((tab) => code.tabs[tab].old !== code.tabs[tab].new), noteBinding: spec.noteBinding, create: spec.mode === 'create' ? {name: spec.name, geometry: spec.geometry, zipHash: spec.zipHash, destination: spec.destination.text} : undefined, saveCount: 1};
    }
    stage = 'APPLY';
    if (spec.mode === 'create') {
      if (checkpoint.phase === 'create-intent') throw new Error('CREATE_ID_UNCERTAIN_RECONCILE');
      if (!checkpoint.editor) {
        if (config.action === 'verify') throw new Error('CREATE_ID_REQUIRED_FOR_VERIFY');
        await page.goto('https://streamelements.com/dashboard/overlays');
        await destination(page, spec.destination);
        requireOK(await page.evaluate((name) => ({ok: ![...document.querySelectorAll('a, span')].some((el) => el.textContent.trim() === name)}), spec.name), 'DUPLICATE_OVERLAY_RECONCILE');
        // A noopener tab can escape the task. Navigate only its own dashboard page.
        stage = 'OPEN_CREATE';
        const href = await page.evaluate(() => {
          if (location.href !== 'https://streamelements.com/dashboard/overlays') return null;
          const links = [...document.querySelectorAll('button, [role="menuitem"], a')]
            .filter(el => el.getClientRects().length && el.textContent.trim() === 'New overlay');
          return links.length === 1 && links[0].tagName === 'A' && !links[0].disabled ? links[0].href : null;
        });
        if (href !== 'https://streamelements.com/overlay/new/editor?er=1') throw new Error('INVALID_CREATE_LINK');
        await page.goto(href);
        if (await page.evaluate(() => location.href) !== href) throw new Error('CREATE_TARGET_CHANGED');
        await page.waitForFunction(() => [...document.querySelectorAll('button, [role="menuitem"], a')]
          .some(el => el.getClientRects().length && el.textContent.trim() === 'Start' && !el.disabled));
        // Fence allocation before dispatch, including a lost response to the click.
        checkpoint.phase = 'create-intent'; persist(checkpoint);
        stage = 'START_CREATE';
        requireOK(await page.evaluate(expected => {
          const found = [...document.querySelectorAll('button, [role="menuitem"], a')]
            .filter(el => el.getClientRects().length && el.textContent.trim() === 'Start');
          if (location.href !== expected || found.length !== 1 || found[0].disabled) return {ok: false};
          found[0].click(); return {ok: true};
        }, href), 'UI_CONTROL_MISSING_OR_AMBIGUOUS');
        await page.waitForSelector('input[aria-label="Overlay name"]');
        const idURL = await page.evaluate(() => location.origin + location.pathname);
        checkpoint.editor = editorURL(idURL); checkpoint.phase = 'created'; persist(checkpoint);
        stage = 'APPLY';
        return await finishCreate(page);
      }
      function mark(step) {
        stage = step;
        if (checkpoint.named) { checkpoint.named.steps.push(step); persist(checkpoint); }
      }
      if (config.named !== undefined) {
        stage = 'NAMED_IDENTITY';
        await resumeNamed(task, page, envelope, checkpoint, mark);
      } else {
        if (checkpoint.named && (config.action !== 'verify' ||
            !['save-intent', 'verified', 'publication-verified'].includes(checkpoint.phase))) throw new Error('NAMED_RESUME_REQUIRED');
        await page.goto(checkpoint.editor);
      }
      return await finishCreate(page);
      async function finishCreate(created) {
        if (checkpoint.phase === 'configure-intent') throw new Error('CREATE_CONFIGURATION_UNCERTAIN_RECONCILE');
        if (checkpoint.phase === 'created') {
          if (config.action === 'verify') throw new Error('PUBLICATION_NOT_VERIFIED');
          checkpoint.phase = 'configure-intent'; persist(checkpoint);
          await nameOverlay(created, spec.name, true, checkpoint.editor);
          for (const text of ['Add Widget', 'Static / Custom', 'Custom widget']) await exact(created, text);
          await geometry(created, spec.geometry, true);
          checkpoint.phase = 'configured'; persist(checkpoint);
        }
        const operation = {...envelope, editor: checkpoint.editor};
        await target(created, checkpoint.editor);
        await nameOverlay(created, spec.name, false, checkpoint.editor);
        if (checkpoint.named) mark('READ_TABS');
        if (!checkpoint.baseline) { checkpoint.baseline = await observe(created, envelope.code, spec.layers); persist(checkpoint); }
        operation.baseline = checkpoint.baseline;
        let result;
        if (config.action === 'verify') {
          if (checkpoint.named && checkpoint.phase === 'save-intent') await reconcile(created, operation, checkpoint, persist);
          if (!['verified', 'publication-verified'].includes(checkpoint.phase)) throw new Error('PUBLICATION_NOT_VERIFIED');
          const observed = await observe(created, envelope.code, spec.layers);
          if (!confirmed(observed.scans, envelope.code, spec.layers)) throw new Error('PERSISTENCE_INCONCLUSIVE_NO_RETRY');
          result = {ok: true, state: 'verified-without-save', hashes: observed.scans};
        } else {
          if (checkpoint.named) mark('APPLY_TABS');
          result = await applyTransaction(created, operation, checkpoint, persist);
        }
        if (checkpoint.named) {
          if (result.confirmation) checkpoint.named.confirmation = result.confirmation;
          mark('CHECK_PUBLICATION');
        }
        await nameOverlay(created, spec.name, false, checkpoint.editor);
        await geometry(created, spec.geometry, false);
        await target(created, checkpoint.editor);
        const receipt = {version: 1, kind: 'se-editor-publication', planDigest: digest(envelope), product: spec.product,
          editor: checkpoint.editor, to: spec.to, zipHash: spec.zipHash, geometry: spec.geometry,
          hashes: Object.fromEntries(Object.entries(envelope.code.tabs).map(([tab, expected]) => [tab, expected.new])),
          verified: {name: true, geometry: true, tabs: true}, noteProposalHash: spec.noteBinding?.proposalHash};
        const receiptPath = join(folder, 'receipt.json');
        privateJSON(receiptPath, receipt);
        checkpoint.phase = 'publication-verified'; checkpoint.receiptHash = digest(receipt); persist(checkpoint);
        await task.finish({keep: []});
        return {...result, editor: checkpoint.editor, receipt: receiptPath, receiptHash: digest(receipt)};
      }
    }
    await page.goto(envelope.editor);
    if (spec.mode === 'field') {
      const done = config.action === 'verify' ? await verifyField(page, envelope, checkpoint, persist) : await applyField(page, envelope, checkpoint, persist);
      await task.finish({keep: []});
      return done;
    }
    if (spec.mode === 'data') {
      stage = config.action === 'verify' ? 'VERIFY_DATA' : 'APPLY_DATA';
      const done = config.action === 'verify' ? await verifyData(page, envelope, checkpoint, persist, source) : await applyData(page, envelope, checkpoint, persist, source);
      await task.finish({keep: []});
      return done;
    }
    if (config.action === 'verify') {
      // A Save whose acknowledgement was lost is reconciled here: the four hashes per layer read back exactly move a
      // save-intent checkpoint to verified, with those hashes, and nothing clicks Save.
      const reconciledSave = await reconcile(page, envelope, checkpoint, persist);
      await task.finish({keep: []});
      return {ok: true, state: 'verified-without-save', hashes: reconciledSave.hashes};
    }
    const result = await applyTransaction(page, envelope, checkpoint, persist);
    await task.finish({keep: []});
    return result;
  } catch (error) {
    if (stage === 'EXPORT') return {ok: false, state: 'stopped', stage, error: 'EXPORT_INCOMPLETE', taskSpaceId: task?.spaceId};
    // Keep the task's pages for diagnosis, never close someone else's tabs or dismiss a dialog.
    return {ok: false, state: 'stopped', stage, taskSpaceId: task?.spaceId, error: /^[A-Z_]+$/.test(error.message) ? error.message : 'EGO_OR_UI_INCONCLUSIVE', ...(Array.isArray(error.keys) ? {keys: error.keys} : {}), resume: 'Inspect checkpoint and task pages; do not repeat Save or create blindly.'};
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
  if (args.includes('--resume-named')) config.named = option('--resume-named') || '';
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
  const script = `const m = await import(${JSON.stringify(modulePath)}); console.log(${JSON.stringify(mark)} + JSON.stringify(await m.runEgo({taskSpace}, ${JSON.stringify(config)})));`;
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
