/** A fresh task tab is disposable. Never close another tab, click Save, or remove a layer by name. */
import {readFileSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {LAYOUTS, TABS, changedLabels, tabHash, template} from './se-editor-plan.mjs';
import {call, callWith, geometry, selectLayer, editorURL, labels, load, ready, requireOK, target} from './se-editor-transaction.mjs';

export const editorSources = ['current-note', 'owner', 'editor'];
const events = new Map([
  ['gift', ['Subscriber event', 'Gift']], ['subscriber', ['Subscriber event', '1']],
  ['cheer', ['Cheer event', '1k']], ['tip', ['Tip event', '$10']]
]);

function validStep(step) {
  const text = value => typeof value === 'string' && value.length <= 2000;
  const dimension = value => Number.isInteger(value) && value > 0 && value <= 16384;
  switch (step?.type) {
    case 'field': return text(step.label) && step.label.trim() && (text(step.value) || Number.isFinite(step.value));
    case 'resize': return dimension(step.width) && dimension(step.height);
    case 'chat': return text(step.text) && step.text.trim();
    default: return false;
  }
}

export function privateRequest(input) {
  const steps = input.steps === undefined ? [] : input.steps;
  const emulations = input.events === undefined ? [] : input.events;
  if (!editorSources.includes(input.editorSource)
    || typeof input.widget !== 'string' || !input.widget.trim()
    || !Array.isArray(emulations) || emulations.length > 20 || !emulations.every(key => events.has(key))
    || !Array.isArray(steps) || steps.length > 20 || !steps.every(validStep)
    || !(emulations.length || steps.length)) throw new Error('INVALID_PRIVATE_REQUEST');
  return {mode: 'private-test', editor: editorURL(input.editor), editorSource: input.editorSource,
    widget: realpathSync(input.widget), events: emulations, steps};
}

function localWidget(root) {
  // Resolve only the four known filenames. Never send a symlink target to the file picker.
  const layouts = LAYOUTS.filter((layout) => TABS.every((key) => {
    const path = join(root, layout[key]);
    try { return realpathSync(path) === path; } catch { return false; }
  }));
  if (layouts.length !== 1) throw new Error('PRIVATE_WIDGET_LAYOUT_REQUIRED');
  const upload = [];
  const tabs = {};
  let fields, js;
  for (const key of TABS) {
    const file = layouts[0][key];
    const path = join(root, file);
    const text = readFileSync(path, 'utf8');
    if (key === 'js') js = text;
    if (key === 'fields') fields = JSON.parse(text);
    tabs[key] = {file, new: tabHash(key, text)};
    upload.push(path);
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('INVALID_FIELDS');
  const pieces = template(js, Object.keys(fields));
  if (pieces) tabs.js.templates = {new: pieces};
  return {version: 1, tabs, labels: changedLabels({}, fields), upload};
}

const emulate = 'loc=role:button[name="Emulate"]';
const item = (name) => `loc=role:menuitem[name="${name}"]`;
async function previewOff(page) {
  requireOK(await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-slot="dropdown-menu-checkbox-item"]')]
      .filter((row) => row.getClientRects().length && /^preview live on stream$/i.test(row.innerText.trim()));
    return {ok: rows.length === 1 && rows[0].getAttribute('aria-checked') === 'false'};
  }), 'PREVIEW_LIVE_NOT_CONFIRMED_OFF');
}
async function closeMenu(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await page.evaluate(() => ![...document.querySelectorAll('[data-slot="dropdown-menu-checkbox-item"]')]
      .some((row) => row.getClientRects().length))) return;
    await page.escape();
    try {
      await page.waitForFunction(() => ![...document.querySelectorAll('[data-slot="dropdown-menu-checkbox-item"]')]
        .some((row) => row.getClientRects().length), undefined, {timeout: 600});
      return;
    } catch { /* Escape can close just a submenu. */ }
  }
  throw new Error('EMULATE_MENU_STILL_OPEN');
}
async function exercise(page, key) {
  const [group, choice] = events.get(key);
  await page.click(emulate);
  await previewOff(page);
  await page.hover(item(group));
  try { await page.waitForSelector(item(choice), {timeout: 1800}); }
  catch {
    await page.focus(item(group));
    await page.arrowRight();
    await page.waitForSelector(item(choice), {timeout: 2000});
  }
  await previewOff(page);
  await page.click(item(choice));
  await closeMenu(page);
}

// Recheck both the URL and the exact name before each Ego interaction, including loader uploads and reload.
function guarded(raw, url) {
  const wrap = (fn) => async (...args) => {
    await target(raw, url);
    requireOK(await raw.evaluate(() => {
      const names = document.querySelectorAll('input[aria-label="Overlay name"]');
      return {ok: names.length === 1 && names[0].value === 'Teste'};
    }), 'TESTE_REQUIRED');
    return fn(...args);
  };
  const page = {escape: wrap(() => raw.keyboard.press('Escape')), arrowRight: wrap(() => raw.keyboard.press('ArrowRight'))};
  for (const method of ['evaluate', 'cdp', 'press', 'setInputFiles', 'click', 'focus', 'hover', 'fill', 'reload', 'waitForFunction', 'waitForSelector']) {
    page[method] = wrap((...args) => raw[method](...args));
  }
  return page;
}

async function list(page, minimum) {
  requireOK(await call(page, 'seEditor.showLayers'), 'LAYERS_CLOSED');
  await page.waitForFunction((count) => JSON.parse(globalThis.seEditor.layers()).layers?.length >= count,
    minimum, {timeout: 10000});
  return requireOK(await call(page, 'seEditor.layers'), 'LAYERS_UNAVAILABLE').layers;
}
async function baseline(raw, page) {
  await raw.waitForFunction(() => Boolean(document.querySelectorAll('input[aria-label="Overlay name"]')[0]?.value),
    undefined, {timeout: 20000});
  await page.waitForFunction(() => document.querySelector('[aria-label^="Undo"]')?.disabled === true,
    undefined, {timeout: 15000});
  await page.click(emulate);
  await previewOff(page);
  await closeMenu(page);
  await load(page);
  await ready(page, []);
  return list(page, 1);
}
async function install(page, before, code, report) {
  await page.click('loc=role:button[name="Add widget"]');
  await page.fill('input[aria-label="Search widgets"]', 'Custom widget');
  await page.waitForFunction(() => [...document.querySelectorAll('[role="menuitem"]')]
    .filter((el) => el.querySelector('span.font-bold')?.textContent.trim().toLowerCase() === 'custom widget').length === 1,
    undefined, {timeout: 6500});
  await page.click('loc=role:menuitem[name*="Custom widget"]');
  const names = await list(page, before.length + 1);
  const index = names.findIndex((name) => !before.includes(name));
  const name = names[index];
  if (!name || JSON.stringify(names.toSpliced(index, 1)) !== JSON.stringify(before)) throw new Error('TEMP_LAYER_AMBIGUOUS');
  const read = async () => requireOK(await call(page, 'seEditor.exportLayer', {index, names}), 'PRIVATE_READ_FAILED').tabs;
  const original = await read();
  for (const key of TABS) code.tabs[key].old = tabHash(key, original[key]);
  requireOK(await call(page, 'seEditor.use', code), 'PRIVATE_PLAN_REFUSED');
  requireOK(await call(page, 'seEditor.attach'), 'PRIVATE_UPLOAD_REFUSED');
  await page.setInputFiles('#se-editor-update-files', code.upload);
  requireOK(await call(page, 'seEditor.files'), 'PRIVATE_UPLOAD_MISMATCH');
  requireOK(await call(page, 'seEditor.open', name), 'PRIVATE_OPEN_FAILED');
  const applied = await call(page, 'seEditor.apply');
  if (!applied?.ok) {
    // Never forward page errors, hashes or arbitrary keys from a refused write.
    report.refusedTabs = TABS.filter(key => Array.isArray(applied?.refusedTabs) && applied.refusedTabs.includes(key));
    report.tabStates = Object.fromEntries(TABS.map(key => {
      const rollback = applied?.restored?.[key];
      if (rollback === 'restored') return [key, 'restored'];
      if (rollback === 'NOT RESTORED') return [key, 'not restored'];
      return [key, applied?.tabs?.[key] === 'written' ? 'written' : 'not written'];
    }));
    throw new Error('PRIVATE_WRITE_REFUSED');
  }
  requireOK(await call(page, 'seEditor.done'), 'PRIVATE_DONE_FAILED');
  const tabs = await read();
  const hashes = Object.fromEntries(TABS.map((key) => [key, tabHash(key, tabs[key])]));
  if (TABS.some((key) => hashes[key] !== code.tabs[key].new)) throw new Error('PRIVATE_READBACK_MISMATCH');
  const measured = (await labels(page, [name]))[name].labels;
  if (JSON.stringify(measured.map((entry) => entry.text)) !== JSON.stringify(code.labels)) throw new Error('PRIVATE_FIELDS_MISSING');
  Object.assign(report, {hashes, fieldsChecked: measured.length});
  return name;
}

// Match the installed script on the canvas, including field substitutions. Never broadcast to other layers.
async function chat(page, text, existing) {
  const url = await page.evaluate(async previous => {
    const urls = () => [...document.querySelectorAll('iframe')].map(el => el.src).filter(src => src.startsWith('blob:'));
    const before = urls();
    if (before.length !== previous.length + 1 || previous.some(src => !before.includes(src))) return null;
    const canvas = await globalThis.seEditor.core.canvasState();
    if (JSON.stringify(before) !== JSON.stringify(urls()) || canvas.js.NEW !== 1 || canvas.js.UNREADABLE) return null;
    return before[canvas.each.findIndex(entry => entry.js === 'NEW')];
  }, existing);
  if (!url || existing.includes(url)) throw new Error('PRIVATE_CHAT_TARGET_UNCONFIRMED');
  const {frameTree} = await page.cdp('Page.getFrameTree');
  const frames = frameTree.childFrames?.filter(child => child.frame.url === url);
  if (frames?.length !== 1) throw new Error('PRIVATE_CHAT_TARGET_UNCONFIRMED');
  const {executionContextId} = await page.cdp('Page.createIsolatedWorld', {frameId: frames[0].frame.id});
  if (!Number.isInteger(executionContextId)) throw new Error('PRIVATE_CHAT_TARGET_UNCONFIRMED');
  const detail = {listener: 'message', event: {data: {text, nick: 'tester', displayName: 'Tester',
    userId: '1', msgId: crypto.randomUUID(), tags: {}, badges: [], emotes: []}}};
  const answer = await page.cdp('Runtime.evaluate', {
    contextId: executionContextId, returnByValue: true,
    expression: `location.href === ${JSON.stringify(url)} && document.readyState === "complete" &&
      window.dispatchEvent(new CustomEvent("onEventReceived", {detail: ${JSON.stringify(detail)}}))`
  });
  if (answer.result?.value !== true) throw new Error('PRIVATE_CHAT_FAILED');
}

async function perform(page, name, step, existing) {
  await selectLayer(page, name);
  if (step.type === 'field') {
    requireOK(await callWith(page, 'seEditor.setField', [step.label, String(step.value), name]), 'PRIVATE_FIELD_REFUSED');
  } else if (step.type === 'resize') {
    await geometry(page, step, true, {sizeOnly: true});
  } else {
    await chat(page, step.text, existing);
  }
}

export async function privateTest(raw, spec, report) {
  const code = localWidget(spec.widget);
  await raw.goto(spec.editor);
  const page = guarded(raw, spec.editor);
  const before = await baseline(raw, page);
  report.layerCount = before.length;
  report.restored = false;
  try {
    const existing = spec.steps.some(step => step.type === 'chat')
      ? await page.evaluate(() => [...document.querySelectorAll('iframe')].map(frame => frame.src).filter(src => src.startsWith('blob:')))
      : [];
    const name = await install(page, before, code, report);
    report.completedSteps = [];
    for (const step of spec.steps) {
      await perform(page, name, step, existing);
      report.completedSteps.push(step.type);
    }
    for (const key of spec.events) {
      await exercise(page, key);
      report.emulated.push(key);
    }
  } finally {
    // Only discard edits in this dedicated tab, initially clean. A changed target blocks even this operation.
    await page.reload();
    const after = await baseline(raw, page);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('PRIVATE_RESTORE_MISMATCH');
    report.restored = true;
    report.previewLive = false;
  }
}
