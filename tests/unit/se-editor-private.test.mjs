import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {createContext, runInContext} from 'node:vm';
import test from 'node:test';
import {runEgo} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {egoRuntime} from '../fixtures/se-editor/ego-runtime.mjs';

// Fake Ego only. Execute the actual page callbacks, loader, layer list, plan and upload checks.
async function run(t, options = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'private-ego-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const input = join(folder, 'request.json');
  const editor = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
  writeFileSync(input, JSON.stringify({mode: 'private-test', widget: folder, editor,
    editorSource: 'current-note', steps: options.steps, events: options.steps ? undefined : ['gift', 'cheer'], profile: options.profile}));
  for (const [file, text] of Object.entries({'index.html': '<p/>', 'style.css': '', 'script.js': 'secret',
    'fields.json': '{"volume":{"label":"Volume","value":40}}'})) writeFileSync(join(folder, file), text);
  const actions = [];
  const files = new Map();
  const axes = {width: '100', height: '100', left: '5', top: '6'};
  const url = 'blob:https://streamelements.com/test';
  let names = ['A', 'B'];
  let menu = false, hovered = false, applied = false;
  const shown = {getClientRects: () => [{}]};
  const document = {
    visibilityState: 'visible',
    createElement: () => ({style: {}, setAttribute() {}, remove() { files.delete(this.id); }}),
    body: {appendChild(el) { files.set(el.id, el); return el; }},
    getElementById: (id) => files.get(id),
    querySelector: (selector) => selector.includes('Undo') ? {disabled: true} : null,
    querySelectorAll(selector) {
      if (selector.includes('Overlay name')) return [{value: options.name ?? 'Teste'}];
      if (selector.includes('dropdown-menu-checkbox-item')) return menu ? [{...shown, innerText: 'Preview LIVE on stream',
        getAttribute: () => hovered && options.live ? 'true' : 'false'}] : [];
      if (selector.includes('Select widget')) return names.map((textContent) => ({hasAttribute: () => textContent === 'Temp', querySelector: () => ({textContent})}));
      if (selector === 'iframe') {
        const old = options.preexisting ? [{src: url}] : [];
        return applied ? [...old, {src: options.preexisting ? 'blob:new' : url}] : old;
      }
      if (selector === 'button') return [{...shown, textContent: 'Save'}];
      if (selector === '[role="menuitem"]') return [{querySelector: () => ({textContent: 'Custom widget'})}];
      return [];
    }
  };
  const context = createContext({document, location: new URL(editor), TextEncoder, crypto});
  const evaluate = async (fn, arg) => {
    if (arg?.axis === 'data-se-editor-axis') return {...axes};
    if (typeof fn === 'string') return runInContext(fn, context);
    const answer = await runInContext('(' + fn + ')', context)(arg);
    if (arg?.method === 'seEditorLoad') {
      const api = context.seEditor;
      const ok = (value) => JSON.stringify({ok: true, ...value});
      api.exportLayer = () => ok({tabs: applied ? {...api.state.files, ...(options.changed ? {js: 'bad'} : {})}
        : {fields: '{}', js: '', html: '', css: ''}});
      api.open = (name) => ok({ok: name === 'Temp'});
      api.apply = () => { applied = true; return ok(options.refusal); };
      api.setField = (...args) => { actions.push(args); return ok(); };
      api.core.canvasState = () => ({js: {NEW: options.ambiguous ? 2 : 1}, each: [{js: 'NEW'}]});
      api.done = () => ok();
      api.labels = () => ok({labels: options.missing ? [] : [{text: 'Volume', status: 'whole'}]});
    }
    return answer;
  };
  const page = {
    goto() {}, waitForSelector() {}, evaluate,
    async waitForFunction(fn, arg) { assert.ok(await evaluate(fn, arg)); },
    setInputFiles(selector, paths) {
      actions.push(selector);
      files.get(selector.slice(1)).files = paths.map((path) => ({name: basename(path), text: () => readFileSync(path, 'utf8')}));
    },
    click(selector) {
      actions.push(selector);
      menu = selector.includes('Emulate');
      if (selector.includes('Custom widget')) names.unshift('Temp');
    },
    hover() { hovered = true; },
    keyboard: {press() { menu = false; }},
    fill(selector, value) {
      const key = selector.match(/data-se-editor-axis="(\w+)"/)?.[1];
      if (key) axes[key] = value;
      actions.push(key ? [key, value] : 'fill');
    },
    press(selector, key) { assert.equal(key, 'Tab'); },
    cdp(method, params) {
      if (method === 'Page.getFrameTree') return {frameTree: {childFrames: [{frame: {id: 'temp', url}}]}};
      if (method === 'Page.createIsolatedWorld') {
        assert.equal(params.frameId, 'temp');
        return {executionContextId: 7};
      }
      assert.equal(method, 'Runtime.evaluate');
      assert.equal(params.contextId, 7);
      const frame = createContext({location: {href: url}, document: {readyState: 'complete'}, CustomEvent,
        window: {dispatchEvent(event) {
          actions.push([event.type, event.detail.listener, event.detail.event.data.text]);
          return true;
        }}});
      return {result: {value: runInContext(params.expression, frame)}};
    },
    reload() { actions.push('reload'); names = options.reordered ? ['B', 'A'] : ['A', 'B']; hovered = false; menu = false; }
  };
  const ego = egoRuntime(() => ({page: () => page, finish: () => actions.push('finish')}));
  const result = await runEgo(ego, {action: 'private-test', folder, input});
  assert.doesNotMatch(JSON.stringify(result), /secret|01234567/);
  return {result, actions, opened: ego.opened};
}

test('private test rejects a stale address before input', async (t) => {
  const {result, actions} = await run(t, {name: 'Teste product'});
  assert.deepEqual(actions, []);
  assert.equal(result.error, 'TESTE_REQUIRED');
  assert.equal(result.editorSource, 'current-note');
});
test('private test checks Preview live again after hover and discards the edit on failure', async (t) => {
  const {result, actions} = await run(t, {live: true});
  assert.equal(result.error, 'PREVIEW_LIVE_NOT_CONFIRMED_OFF');
  assert.equal(result.restored, true);
  assert.ok(!actions.some((action) => action.includes('Gift')));
});
test('private test checks four tabs and fields before events', async (t) => {
  for (const [option, error] of [['changed', 'PRIVATE_READBACK_MISMATCH'], ['missing', 'PRIVATE_FIELDS_MISSING']]) {
    const {result} = await run(t, {[option]: true});
    assert.equal(result.error, error);
    assert.equal(result.restored, true);
    assert.deepEqual(result.emulated, []);
  }
});
test('private test requires the ordered baseline after reload', async (t) => {
  const {result} = await run(t, {reordered: true});
  assert.equal(result.error, 'PRIVATE_RESTORE_MISMATCH');
  assert.equal(result.restored, false);
});
test('private test reports verified restoration with no Save', async (t) => {
  const {result, actions} = await run(t);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.emulated, ['gift', 'cheer']);
  assert.deepEqual(Object.keys(result.hashes), ['html', 'css', 'js', 'fields']);
  assert.equal(result.fieldsChecked, 1);
  assert.equal(result.saveCount, 0);
  assert.equal(result.restored, true);
  assert.ok(!actions.some((action) => action.includes('Save')));
  assert.deepEqual(actions.filter((action) => action.startsWith('loc=role:menuitem[name=')),
    ['loc=role:menuitem[name="Gift"]', 'loc=role:menuitem[name="1k"]']);
  assert.deepEqual(actions.slice(-4), ['reload', 'loc=role:button[name="Emulate"]', '#se-editor-load', 'finish']);
});
test('private test opens its space in the default profile, or in the one the request names', async (t) => {
  for (const [profile, expected] of [[undefined, 'Default'], ['Profile 1', 'Profile 1']]) {
    const {result, opened} = await run(t, {profile});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(opened.map(([, used]) => used), [expected]);
    assert.match(opened[0][0], /^SE private [a-f0-9]{24}$/);
  }
});

test('private test reports only allowlisted refusal details', async t => {
  const {result} = await run(t, {refusal: {ok: false, refusedTabs: ['js', 'secret'], error: 'secret',
    tabs: {html: 'written', css: 'secret', fields: 'secret'}, restored: {css: 'restored', js: 'NOT RESTORED'}}});
  assert.equal(result.error, 'PRIVATE_WRITE_REFUSED');
  assert.deepEqual(result.refusedTabs, ['js']);
  assert.deepEqual(result.tabStates, {html: 'written', css: 'restored', js: 'not restored', fields: 'not written'});
  assert.equal(result.restored, true);
});

test('private test runs ordered steps on just the temporary layer without Save', async t => {
  const steps = [{type: 'field', label: 'Volume', value: 50}, {type: 'resize', width: 800, height: 600},
    {type: 'chat', text: 'secret "hello"'}];
  const {result, actions} = await run(t, {steps});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(actions.filter(Array.isArray), [['Volume', '50', 'Temp'], ['width', '800'], ['height', '600'],
    ['onEventReceived', 'message', 'secret "hello"']]);
  assert.deepEqual(result.completedSteps, ['field', 'resize', 'chat']);
  assert.equal(result.saveCount, 0);
  assert.ok(!actions.some(action => action.includes('Save')));
  assert.equal(result.restored, true);
  assert.ok(actions.includes('reload'));
  const refused = await run(t, {steps, ambiguous: true});
  assert.equal(refused.result.error, 'PRIVATE_CHAT_TARGET_UNCONFIRMED');
  assert.equal(refused.result.restored, true);
  assert.deepEqual(refused.result.completedSteps, ['field', 'resize']);
  const old = await run(t, {steps, preexisting: true});
  assert.equal(old.result.error, 'PRIVATE_CHAT_TARGET_UNCONFIRMED');
  assert.equal(old.result.restored, true);
  const invalid = await run(t, {steps: [{type: 'resize', width: 0, height: 600}]});
  assert.equal(invalid.result.error, 'INVALID_PRIVATE_REQUEST');
  assert.deepEqual(invalid.actions, []);
});
