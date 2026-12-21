/** A fresh task tab is disposable. Never close another tab, click Save, or remove a layer by name. */
import {readFileSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {LAYOUTS, TABS, changedLabels, tabHash} from './se-editor-plan.mjs';
import {call, editorURL, labels, load, ready, requireOK, target} from './se-editor-transaction.mjs';

export const editorSources = ['current-note', 'owner', 'editor'];
const events = new Map([
  ['gift', ['Subscriber event', 'Gift']], ['subscriber', ['Subscriber event', '1']],
  ['cheer', ['Cheer event', '1k']], ['tip', ['Tip event', '$10']]
]);

export function privateRequest(input) {
  if (!editorSources.includes(input.editorSource)
    || typeof input.widget !== 'string' || !input.widget.trim()
    || !Array.isArray(input.events) || !input.events.length || input.events.length > 20
    || !input.events.every((key) => events.has(key))) throw new Error('INVALID_PRIVATE_REQUEST');
  return {mode: 'private-test', editor: editorURL(input.editor), editorSource: input.editorSource,
    widget: realpathSync(input.widget), events: input.events};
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
  let fields;
  for (const key of TABS) {
    const file = layouts[0][key];
    const path = join(root, file);
    const text = readFileSync(path, 'utf8');
    if (key === 'fields') fields = JSON.parse(text);
    tabs[key] = {file, new: tabHash(key, text)};
    upload.push(path);
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('INVALID_FIELDS');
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
  for (const method of ['evaluate', 'setInputFiles', 'click', 'focus', 'hover', 'fill', 'reload', 'waitForFunction', 'waitForSelector']) {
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
async function install(page, before, code) {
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
  requireOK(await call(page, 'seEditor.apply'), 'PRIVATE_WRITE_REFUSED');
  requireOK(await call(page, 'seEditor.done'), 'PRIVATE_DONE_FAILED');
  const tabs = await read();
  const hashes = Object.fromEntries(TABS.map((key) => [key, tabHash(key, tabs[key])]));
  if (TABS.some((key) => hashes[key] !== code.tabs[key].new)) throw new Error('PRIVATE_READBACK_MISMATCH');
  const measured = (await labels(page, [name]))[name].labels;
  if (JSON.stringify(measured.map((entry) => entry.text)) !== JSON.stringify(code.labels)) throw new Error('PRIVATE_FIELDS_MISSING');
  return {hashes, fieldsChecked: measured.length};
}

export async function privateTest(raw, spec, report) {
  const code = localWidget(spec.widget);
  await raw.goto(spec.editor);
  const page = guarded(raw, spec.editor);
  const before = await baseline(raw, page);
  report.layerCount = before.length;
  report.restored = false;
  try {
    Object.assign(report, await install(page, before, code));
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
