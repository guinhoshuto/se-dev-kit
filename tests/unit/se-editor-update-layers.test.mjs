import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request, runEgo} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {egoRuntime} from '../fixtures/se-editor/ego-runtime.mjs';
import {tabHash} from '../../skills/se-widget-studio/scripts/se-editor-plan.mjs';
import {digest, privateJSON} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';

// One update for the layers of different widgets of one overlay (#121): `layers: [{name, dir}]`, one code plan per folder,
// one Save, and every layer left out read back. The page scripts are answered here by an in-memory editor; the same
// flow on the real scripts is tests/integration/se-editor-update-layers.test.mjs.
const EDITOR = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
const FILES = {html: 'index.html', css: 'style.css', js: 'script.js', fields: 'fields.json'};
const TABS = Object.keys(FILES);
/** A widget's code at each commit: only the JS changes, and with `label` the FIELDS gain a field too. */
const widget = (kind, version, label) => ({html: `<b>${kind}</b>\n`, css: `.${kind} {}\n`, js: `${kind}(${version});\n`,
  fields: JSON.stringify({size: {type: 'number', label: 'Size', value: 1}, ...(label && version === 2 ? {added: {type: 'text', label, value: ''}} : {})}, null, 2) + '\n'});
const KINDS = {'widgets/chat': ['chat', 'Chat speed'], 'widgets/alerts': ['alerts', 'Alert sound'], 'widgets/latest': ['latest']};
const codeOf = (dir, version) => widget(KINDS[dir][0], version, KINDS[dir][1]);

function repository(t) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'se-update-layers-')));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const repo = join(folder, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {encoding: 'utf8'}).trim();
  mkdirSync(repo); git('init', '-q');
  const commit = (version) => {
    for (const [dir, code] of [...Object.keys(KINDS).map((dir) => [dir, codeOf(dir, version)]), ['widgets/same', widget('same', 1)]]) {
      mkdirSync(join(repo, dir), {recursive: true});
      for (const tab of TABS) writeFileSync(join(repo, dir, FILES[tab]), code[tab]);
    }
    git('add', '-A'); git('commit', '-qm', 'widgets ' + version);
    return git('rev-parse', 'HEAD');
  };
  const from = commit(1), to = commit(2);
  git('update-ref', 'refs/remotes/origin/main', to);
  let runs = 0;
  return {repo, from, to, git, spec: (layers, extra = {}) => ({mode: 'update', product: 'Fixture', repo, from, to, editor: EDITOR, layers, ...extra}),
    task: () => { const path = join(folder, 'task-' + (runs += 1)); mkdirSync(path); return path; }};
}

/**
 * The overlay's layers in memory, saved and shown. Selecting a layer closes the Layers section, whose list then leaves the
 * page until showLayers opens it; the page holds one code plan at a time. `before(method, shown)` runs ahead of every call
 * (`save` for the Save click) and may change what the page shows; `saving` changes what the server keeps.
 */
function overlay(layers) {
  let saved = structuredClone(layers), shown = structuredClone(layers);
  let listOpen = false, open = null, plan = null, files = null, uploaded = [];
  const state = {saveClicks: 0, visits: 0, calls: [], before: () => {}, saving: () => {}, saved: () => saved, change: (edit) => edit(saved)};
  const text = (tab, layer) => tab === 'data' ? JSON.stringify(layer.data) : layer[tab];
  const reads = (tab, layer) => {
    const hash = tabHash(tab, layer[tab]);
    return `${hash === plan.tabs[tab].new ? 'NEW' : hash === plan.tabs[tab].old ? 'OLD' : 'OTHER'} ${hash.slice(0, 12)}`;
  };
  const methods = {
    seEditorLoad: () => ({ok: true}),
    'seEditor.use': (given) => { plan = given; files = null; return {ok: true}; },
    'seEditor.ready': (names) => (listOpen ? {ok: true} : {ok: false, hidden: false, rows: 0, missing: names, save: 1, closed: true}),
    'seEditor.showLayers': () => { listOpen = true; return {ok: true, clicked: true}; },
    'seEditor.layers': () => (listOpen ? {ok: true, layers: shown.map(({name}) => name)} : {ok: false}),
    'seEditor.canvas': () => ({widgets: shown.length}),
    'seEditor.open': (name) => {
      const found = shown.filter((layer) => layer.name === name);
      if (open || found.length !== 1) return {ok: false};
      [open] = found; listOpen = false;
      return {ok: true};
    },
    'seEditor.scan': () => {
      const tabs = Object.fromEntries(TABS.map((tab) => [tab, reads(tab, open)]));
      return {ok: Object.values(tabs).every((read) => !read.startsWith('OTHER')), tabs};
    },
    'seEditor.attach': () => ({ok: true}),
    'seEditor.files': () => {
      files = Object.fromEntries(TABS.map((tab) => [tab, readFileSync(uploaded.find((path) => path.endsWith('/' + plan.tabs[tab].file)), 'utf8')]));
      return {ok: TABS.every((tab) => tabHash(tab, files[tab]) === plan.tabs[tab].new)};
    },
    'seEditor.apply': () => {
      if (!files || TABS.some((tab) => reads(tab, open).startsWith('OTHER'))) return {ok: false};
      for (const tab of TABS) if (reads(tab, open).startsWith('OLD')) open[tab] = files[tab];
      return {ok: true};
    },
    'seEditor.done': () => { state.last = open; open = null; return {ok: true}; },
    'seEditor.labels': () => ({ok: true, panel: {overflow: false}, labels: plan.labels.map((label) => ({text: label,
      status: Object.values(JSON.parse(state.last.fields)).some((field) => field.label === label) ? 'whole' : 'not found'}))}),
    'seEditor.hashLayer': ({index, names}) => {
      if (open || JSON.stringify(names) !== JSON.stringify(shown.map(({name}) => name))) return {ok: false};
      listOpen = false;
      if (shown[index].plain) return {ok: true, custom: false};
      return {ok: true, custom: true, hashes: Object.fromEntries([...TABS, 'data'].map((tab) => [tab, createHash('sha256').update(text(tab, shown[index])).digest('hex')]))};
    }
  };
  const page = {
    goto: async (url) => { assert.equal(url, EDITOR); state.visits += 1; shown = structuredClone(saved); open = null; listOpen = false; },
    setInputFiles: async (_, paths) => { uploaded = paths; },
    evaluate: async (fn, argument) => {
      if (typeof fn === 'string') return JSON.stringify({ok: true});
      if (argument?.method) {
        state.calls.push(argument.method); state.before(argument.method, shown);
        return JSON.stringify(methods[argument.method](argument.argument));
      }
      const body = String(fn);
      if (body.includes('document.readyState')) return 'editor';
      if (body.includes('location.origin')) return EDITOR;
      if (body.includes('createTreeWalker')) return {put: true, saved: false};
      assert.ok(body.includes('__seEditorSave'), 'unexpected evaluate');
      state.saveClicks += 1; saved = structuredClone(shown); state.saving(saved);
      return {ok: true};
    }
  };
  return Object.assign(state, {page});
}
const layer = (name, dir, extra = {}) => ({name, ...codeOf(dir, 1), data: {size: name.length}, ...extra});
const OUT = [layer('Timer', 'widgets/latest', {js: 'timer();\n', data: {goal: 7}}), layer('Frame', 'widgets/chat'), layer('Frame', 'widgets/alerts'), {name: 'Image', plain: true}];
/** Four layers of three widgets, in no order of folder, among four left out: a custom widget, two of one name, and an image. */
const layers = () => [OUT[0], layer('Chat', 'widgets/chat'), layer('Follower', 'widgets/latest'), OUT[1], layer('Alerts', 'widgets/alerts'), OUT[2], OUT[3], layer('Cheer', 'widgets/latest')];
const ASKED = [{name: 'Follower', dir: 'widgets/latest'}, {name: 'Chat', dir: 'widgets/chat'}, {name: 'Cheer', dir: 'widgets/latest'}, {name: 'Alerts', dir: 'widgets/alerts'}];

/** One task folder of the publisher on `editor`: plan, apply and verify, and its checkpoint. */
function task(source, editor, spec) {
  const folder = source.task();
  privateJSON(join(folder, 'request.json'), spec);
  const run = (action, approve) => runEgo(egoRuntime(() => ({spaceId: 1, page: () => editor.page})),
    {action, input: join(folder, 'request.json'), folder, approve});
  return {folder, run, envelope: () => JSON.parse(readFileSync(join(folder, 'plan.json'), 'utf8')),
    phase: () => existsSync(join(folder, 'checkpoint.json')) ? JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8')).phase : 'none'};
}
async function planned(source, editor, spec) {
  const work = task(source, editor, spec);
  const plan = await work.run('plan');
  assert.equal(plan.ok, true, JSON.stringify(plan));
  return {...work, plan, apply: () => work.run('apply', plan.approval), verify: () => work.run('verify', plan.approval)};
}
const stop = ({ok, error, keys}) => [ok, error, keys];

test('an update takes layer names, with one folder beside them, or a folder in each layer, never both', (t) => {
  const {repo, from, to, spec} = repository(t);
  assert.deepEqual(request(spec(['Chat'], {dir: 'widgets/chat'})), {...spec(['Chat'], {dir: 'widgets/chat'}), repo, from, to});
  assert.deepEqual(request(spec([{name: 'Chat', dir: 'widgets/chat'}, {name: 'Root'}])).layers, [{name: 'Chat', dir: 'widgets/chat'}, {name: 'Root'}]);
  const refused = (layers, code, extra) => assert.throws(() => request(spec(layers, extra)), new RegExp(`^Error: ${code}$`), JSON.stringify(layers));
  refused([{name: 'Chat'}], 'UPDATE_LAYER_FORMS_MIXED', {dir: 'widgets/chat'});
  refused([{name: 'Chat'}, 'Alerts'], 'UPDATE_LAYER_FORMS_MIXED');
  for (const wrong of [{name: 'Chat', repo}, {name: 'Chat', dir: '../chat'}, {name: 'Chat', dir: ''}, {name: 'Chat', dir: 3}]) refused([wrong], 'INVALID_LAYER_REQUEST');
  refused([{name: 'Chat'}, null], 'INVALID_LAYER_REQUEST');
  for (const names of [[' '], ['Chat '], [undefined], ['Chat', 'Chat']]) refused(names.map((name) => ({name})), 'INVALID_LAYER_NAMES');
  refused([], 'INVALID_LAYER_NAMES');
});

test('layers of three widgets are written each from its own folder with one Save, and the layers left out are read back', async (t) => {
  const source = repository(t);
  const editor = overlay(layers());
  const {plan, ...work} = await planned(source, editor, source.spec(ASKED));
  const each = [
    {name: 'Follower', commit: source.to, dir: 'widgets/latest', changedTabs: ['js']}, {name: 'Chat', commit: source.to, dir: 'widgets/chat', changedTabs: ['js', 'fields']},
    {name: 'Cheer', commit: source.to, dir: 'widgets/latest', changedTabs: ['js']}, {name: 'Alerts', commit: source.to, dir: 'widgets/alerts', changedTabs: ['js', 'fields']}];
  const out = [['Timer', true], ['Frame', true], ['Frame', true], ['Image', false]].map(([name, custom]) => ({name, custom}));
  const envelope = work.envelope();
  assert.deepEqual(plan, {ok: true, state: 'planned', plan: join(work.folder, 'plan.json'), approval: digest(envelope), from: source.from, to: source.to,
    layers: each.map((entry) => ({...entry, changedDefaults: [], newFields: entry.changedTabs.includes('fields') ? [{key: 'added', label: KINDS[entry.dir][1], value: ''}] : []})),
    leftOut: out, product: 'Fixture', editor: EDITOR, noteBinding: undefined, saveCount: 1});
  assert.deepEqual([Object.keys(envelope), envelope.version, Object.keys(envelope.codes)], [['version', 'request', 'editor', 'codes', 'layers', 'baseline'], 2, ['code-1', 'code-2', 'code-3']]);
  assert.deepEqual(envelope.layers.map(({code}) => code), ['code-1', 'code-2', 'code-1', 'code-3']);
  assert.deepEqual(envelope.baseline.leftOut.map(({index, layer: name, hashes}) => [index, name, hashes && Object.keys(hashes)]),
    [[0, 'Timer', [...TABS, 'data']], [3, 'Frame', [...TABS, 'data']], [5, 'Frame', [...TABS, 'data']], [6, 'Image', null]]);
  assert.equal(editor.saveClicks, 0);

  const result = await work.apply();
  assert.equal(result.state, 'saved-and-reopened', JSON.stringify(result));
  assert.deepEqual([result.layers, result.leftOut, editor.saveClicks, work.phase()], [each, out, 1, 'verified']);
  const asked = Object.fromEntries(ASKED.map(({name, dir}) => [name, dir]));
  assert.deepEqual(editor.saved(), layers().map((was) => (asked[was.name] ? {...was, ...codeOf(asked[was.name], 2)} : was)));
  // Before Save and after it, each layer's new labels are those of its own plan.
  for (const measured of [result.labels, result.savedLabels]) {
    assert.deepEqual(Object.fromEntries(Object.entries(measured).map(([name, {labels}]) => [name, labels.map(({text, status}) => `${text} ${status}`)])),
      {Follower: [], Cheer: [], Chat: ['Chat speed whole'], Alerts: ['Alert sound whole']});
  }
  const again = await work.apply();
  assert.deepEqual([again.state, again.layers, again.leftOut], ['already-applied', each, out]);
  const verified = await work.verify();
  assert.deepEqual([verified.state, verified.layers, verified.leftOut], ['verified-without-save', each, out]);
  assert.equal(editor.saveClicks, 1);
});

test('a plan stops on a layer that is not at `from`, and on a folder with nothing to change', async (t) => {
  const source = repository(t);
  const plans = async (edit, asked = ASKED) => {
    const editor = overlay(layers());
    editor.change(edit);
    const work = task(source, editor, source.spec(asked));
    const result = await work.run('plan');
    assert.deepEqual([editor.saveClicks, existsSync(join(work.folder, 'plan.json'))], [0, false]);
    return {answer: stop(result), visits: editor.visits};
  };
  const named = (saved, name) => saved.find((entry) => entry.name === name);
  const foreign = await plans((saved) => { named(saved, 'Alerts').css = 'mine\n'; named(saved, 'Alerts').js = 'mine\n'; });
  assert.deepEqual(foreign.answer, [false, 'CODE_DIVERGED', ['Alerts: css OTHER', 'Alerts: js OTHER']]);
  // One layer wholly at `to`, another at `to` in one tab only: neither would write what the approval lists.
  const ahead = await plans((saved) => { Object.assign(named(saved, 'Chat'), codeOf('widgets/chat', 2)); named(saved, 'Alerts').js = codeOf('widgets/alerts', 2).js; });
  assert.deepEqual(ahead.answer, [false, 'LAYER_NOT_AT_FROM', ['Chat: js NEW', 'Chat: fields NEW', 'Alerts: js NEW']]);
  const nothing = () => {};
  assert.deepEqual(await plans(nothing, [...ASKED, {name: 'Timer', dir: 'widgets/same'}]), {answer: [false, 'UPDATE_CODE_PLAN_REFUSED', ['widgets/same']], visits: 0});
  assert.deepEqual(await plans(nothing, [{name: 'Timer'}]), {answer: [false, 'UPDATE_CODE_PLAN_REFUSED', ['repository root']], visits: 0});
});

test('what changes between the plan and the apply stops it before it writes', async (t) => {
  const source = repository(t);
  for (const [edit, code, keys] of [
    [(saved) => { saved[0].data.goal = 8; }, 'BASELINE_CHANGED', ['Timer: data']],
    [(saved) => { saved[5].css = 'mine\n'; saved[5].fields = '{}'; }, 'BASELINE_CHANGED', ['Frame: css', 'Frame: fields']],
    [(saved) => { saved[6].name = 'Picture'; }, 'BASELINE_CHANGED', ['layer list']],
    // Moved past a layer that is updated: the ones left out keep their order among themselves.
    [(saved) => { saved.splice(1, 0, saved.shift()); }, 'BASELINE_CHANGED', ['layer list']],
    [(saved) => { Object.assign(saved[1], codeOf('widgets/chat', 2)); }, 'BASELINE_CHANGED', undefined],
    [(saved) => { saved[1].js = 'mine\n'; }, 'CODE_DIVERGED', ['Chat: js OTHER']]
  ]) {
    const editor = overlay(layers());
    const work = await planned(source, editor, source.spec(ASKED));
    editor.change(edit);
    const seen = structuredClone(editor.saved());
    assert.deepEqual(stop(await work.apply()), [false, code, keys]);
    assert.deepEqual([editor.saved(), editor.saveClicks, editor.calls.includes('seEditor.attach'), work.phase()], [seen, 0, false, 'none']);
  }
});

test('an upload changed since the plan, and a layer that lost its new code, stop the update before Save', async (t) => {
  const source = repository(t);
  const editor = overlay(layers());
  const work = await planned(source, editor, source.spec(ASKED));
  // Written on the last layer, the first one shows its old code again.
  editor.before = (method, shown) => {
    if (method === 'seEditor.apply') editor.applied = (editor.applied ?? 0) + 1;
    if (method === 'seEditor.done' && editor.applied === ASKED.length) Object.assign(shown[2], codeOf('widgets/latest', 1));
  };
  assert.deepEqual(stop(await work.apply()), [false, 'PRE_SAVE_HASH_MISMATCH', undefined]);
  editor.before = () => {};
  editor.calls.length = 0;
  // The second folder's upload: the first folder's layers are not written either.
  const upload = work.envelope().codes['code-2'].upload.find((path) => readFileSync(path, 'utf8') === codeOf('widgets/chat', 2).js);
  writeFileSync(upload, 'mine();\n');
  assert.deepEqual(stop(await work.apply()), [false, 'UPLOAD_HASH_MISMATCH', undefined]);
  assert.deepEqual([editor.calls.includes('seEditor.apply'), editor.saveClicks, work.phase()], [false, 0, 'none']);
});

test('a Save that kept one layer at its old code is never clicked again', async (t) => {
  const source = repository(t);
  const editor = overlay(layers());
  const work = await planned(source, editor, source.spec(ASKED));
  editor.saving = (saved) => { Object.assign(saved[4], codeOf('widgets/alerts', 1)); };
  assert.deepEqual(stop(await work.apply()), [false, 'PERSISTENCE_INCONCLUSIVE_NO_RETRY', undefined]);
  assert.deepEqual(stop(await work.apply()), [false, 'SAVE_UNCERTAIN_RECONCILE_NO_RETRY', undefined]);
  assert.deepEqual(stop(await work.verify()), [false, 'PERSISTENCE_INCONCLUSIVE_NO_RETRY', undefined]);
  assert.deepEqual([editor.saveClicks, work.phase()], [1, 'save-intent']);
});

test('a layer left out that changes before Save stops it, and one the Save changes is never recorded as verified', async (t) => {
  const source = repository(t);
  const editor = overlay(layers());
  const work = await planned(source, editor, source.spec(ASKED));
  // While the first selected layer is written, the page shows another DATA for a layer nobody asked to change.
  editor.before = (method, shown) => { if (method === 'seEditor.apply') shown[0].data.goal = 8; };
  assert.deepEqual(stop(await work.apply()), [false, 'LEFT_OUT_LAYER_CHANGED', ['Timer: data']]);
  assert.deepEqual([editor.saveClicks, work.phase()], [0, 'none']);
  assert.deepEqual(editor.saved(), layers());

  // One that cannot be read (here the layer list moved) is named, and nothing is saved.
  editor.before = (method, shown) => { if (method === 'seEditor.hashLayer') shown[0].name = 'Clock'; };
  assert.deepEqual(stop(await work.apply()), [false, 'LEFT_OUT_LAYER_UNREADABLE', ['Timer']]);
  assert.deepEqual([editor.saveClicks, work.phase()], [0, 'none']);

  editor.before = () => {};
  editor.saving = (saved) => { saved[3].html = ''; };
  const lost = [false, 'LEFT_OUT_LAYER_CHANGED_NO_RETRY', ['Frame: html']];
  assert.deepEqual(stop(await work.apply()), lost);
  assert.deepEqual([editor.saveClicks, work.phase()], [1, 'save-intent']);
  // Every selected layer holds the new code, and still neither call records the update.
  assert.deepEqual([stop(await work.apply()), stop(await work.verify())], [lost, lost]);
  assert.deepEqual([editor.saveClicks, work.phase()], [1, 'save-intent']);
  editor.change((saved) => { saved[3].html = layers()[3].html; });
  assert.equal((await work.verify()).state, 'verified-without-save');
  assert.deepEqual([editor.saveClicks, work.phase()], [1, 'verified']);
});

test('the names form keeps its envelope and its answers, and reads no layer it leaves out', async (t) => {
  const source = repository(t);
  const editor = overlay(layers());
  const {plan, ...work} = await planned(source, editor, source.spec(['Cheer', 'Follower'], {dir: 'widgets/latest'}));
  const envelope = work.envelope();
  assert.deepEqual([Object.keys(envelope), envelope.version, envelope.layers, Object.keys(envelope.baseline)],
    [['version', 'request', 'editor', 'code', 'layers', 'baseline'], 1, ['Cheer', 'Follower'], ['scans', 'canvas']]);
  assert.deepEqual(Object.keys(plan), ['ok', 'state', 'plan', 'approval', 'from', 'to', 'layers', 'product', 'editor', 'changedTabs', 'changedDefaults', 'newFields', 'noteBinding', 'saveCount']);
  editor.change((saved) => { saved[0].data.goal = 8; });
  const result = await work.apply();
  assert.deepEqual([result.state, Object.keys(result)], ['saved-and-reopened', ['ok', 'state', 'confirmation', 'hashes', 'matched', 'labels', 'savedLabels']]);
  assert.deepEqual(Object.keys(await work.apply()), ['ok', 'state', 'hashes', 'matched']);
  assert.deepEqual(Object.keys(await work.verify()), ['ok', 'state', 'hashes']);
  assert.deepEqual([editor.saveClicks, editor.calls.includes('seEditor.hashLayer')], [1, false]);
});
