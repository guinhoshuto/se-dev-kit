import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request, runEgo} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {layerCommit, plan as codePlan, tabHash} from '../../skills/se-widget-studio/scripts/se-editor-plan.mjs';
import {digest, privateJSON} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
import {egoRuntime} from '../fixtures/se-editor/ego-runtime.mjs';

// An update whose code changes a default (#105): the plan lists it with what each layer's DATA holds, `replaceDefaults`
// moves the values still at the old default in the same Save, and a layer at another commit is named. The page is an
// in-memory editor here; the same flow on the real page scripts is tests/integration/se-editor-update-defaults.test.mjs.
const EDITOR = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
const FILES = {html: 'index.html', css: 'style.css', js: 'script.js', fields: 'fields.json'};
const TABS = Object.keys(FILES);
const OLD = 'OLDTEXT {name}', NEW = 'NEWTEXT {name}';
const field = (label, value) => ({type: 'text', label, ...(value === undefined ? {} : {value})});
const widget = (js, fields) => ({html: '<b></b>\n', css: 'b {}\n', js: `${js}\n`, fields: JSON.stringify(fields, null, 2) + '\n'});
const before = widget('run(1);', {alert: field('Alert', OLD), title: field('Title', 'Hi'), gone: field('Gone', 'x')});
const after = widget('run(2);', {alert: field('Alert', NEW), title: field('Title', 'Hi'), added: field('Added', 'fresh')});

/** A widget repository with one commit per entry of `versions` ({folder: code}); the last one is on origin. */
function repository(t, versions, files = FILES) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'se-update-defaults-')));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const repo = join(folder, 'repo');
  // Each commit is a minute after the last: two in one second have no order, and the newest match would be either.
  let minutes = 0;
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, GIT_COMMITTER_DATE: new Date(Date.UTC(2026, 11, 24) + minutes * 60_000).toISOString()}}).trim();
  mkdirSync(repo); git('init', '-q', '-b', 'main');
  const commit = (folders, subject = 'widget') => {
    for (const [dir, code] of Object.entries(folders)) {
      mkdirSync(join(repo, dir), {recursive: true});
      for (const tab of TABS) writeFileSync(join(repo, dir, files[tab]), code[tab]);
    }
    minutes += 1;
    git('add', '-A'); git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  const commits = versions.map((folders, index) => commit(folders, `version ${index + 1}`));
  git('update-ref', 'refs/remotes/origin/main', commits.at(-1));
  let runs = 0;
  return {repo, git, commit, commits, from: commits[0], to: commits.at(-1), next: () => join(folder, 'task-' + (runs += 1)),
    spec: (layers, extra = {}) => ({mode: 'update', product: 'Fixture', repo, from: commits[0], to: commits.at(-1), editor: EDITOR, layers, ...extra})};
}

/**
 * The overlay's layers in memory: `shown` in the page, `saved` on the server. `ahead(method, shown)` runs before every
 * page call and may change what the page shows; `saving(saved)` changes what the server keeps of a Save.
 */
function overlay(layers) {
  let saved = structuredClone(layers), shown = structuredClone(layers);
  let open = null, plan = null, uploaded = [];
  const state = {saves: 0, calls: [], ahead: () => {}, saving: () => {}, saved: () => saved, data: () => saved.map(({data}) => data)};
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const reads = (tab) => {
    const hash = tabHash(tab, open[tab]);
    return `${hash === plan.tabs[tab].new ? 'NEW' : hash === plan.tabs[tab].old ? 'OLD' : 'OTHER'} ${hash.slice(0, 12)}`;
  };
  const sum = (text) => createHash('sha256').update(text).digest('hex');
  const methods = {
    seEditorLoad: () => ({ok: true}),
    'seEditor.use': (given) => { plan = given; return {ok: true}; },
    'seEditor.ready': () => ({ok: true}),
    'seEditor.layers': () => ({ok: true, layers: shown.map(({name}) => name)}),
    'seEditor.canvas': () => ({widgets: shown.length}),
    'seEditor.open': (name) => {
      assert.equal(open, null, 'a code editor is already open');
      open = shown.find((layer) => layer.name === name);
      return {ok: Boolean(open)};
    },
    'seEditor.scan': () => {
      const tabs = Object.fromEntries(TABS.map((tab) => [tab, reads(tab)]));
      return {ok: Object.values(tabs).every((read) => !read.startsWith('OTHER')), tabs};
    },
    'seEditor.attach': () => ({ok: true}),
    'seEditor.files': () => ({ok: true}),
    'seEditor.apply': () => {
      for (const tab of TABS) open[tab] = readFileSync(uploaded.find((path) => path.endsWith('/' + plan.tabs[tab].file)), 'utf8');
      return {ok: true};
    },
    'seEditor.done': () => { open = null; return {ok: true}; },
    'seEditor.labels': () => ({ok: true, panel: {overflow: false}, labels: plan.labels.map((text) => ({text, status: 'whole'}))}),
    'seEditor.hashLayer': ({index}) => ({ok: true, custom: true, hashes: {data: sum(JSON.stringify(shown[index].data))}}),
    'seEditor.readDefaults': ({changed, fields, rest, replace}) => {
      if (typeof open.data === 'string') return {ok: false, json: false};
      const stored = changed.map((entry) => {
        const is = !(entry.key in open.data) ? 'missing' : 'old' in entry && same(open.data[entry.key], entry.old) ? 'old default' : same(open.data[entry.key], entry.new) ? 'new default' : 'edited';
        return {key: entry.key, stored: is, action: replace && is === 'old default' && 'new' in entry ? 'replace' : 'keep'};
      });
      const moved = stored.filter(({action}) => action === 'replace').map(({key}) => key);
      const keys = rest ?? Object.keys(open.data).filter((key) => fields.includes(key) && !moved.includes(key));
      return {ok: true, stored, rest: {keys, hash: sum(JSON.stringify(keys.map((key) => open.data[key] ?? null)))}};
    },
    'seEditor.writeDefaults': ({changed}) => {
      for (const entry of changed) open.data[entry.key] = entry.new;
      return {ok: true};
    }
  };
  state.page = {
    goto: async () => { shown = structuredClone(saved); open = null; },
    setInputFiles: async (_, paths) => { uploaded = paths; },
    evaluate: async (fn, argument) => {
      if (typeof fn === 'string') return JSON.stringify({ok: true});
      if (argument?.method) {
        state.calls.push(argument.method); state.ahead(argument.method, shown);
        return JSON.stringify(methods[argument.method](argument.argument));
      }
      const body = String(fn);
      if (body.includes('document.readyState')) return 'editor';
      if (body.includes('location.origin')) return EDITOR;
      if (body.includes('createTreeWalker')) return {put: true, saved: false};
      assert.ok(body.includes('__seEditorSave'), 'unexpected evaluate');
      state.saves += 1; saved = structuredClone(shown); state.saving(saved);
      return {ok: true};
    }
  };
  return state;
}
const layer = (name, data, code = before) => ({name, ...code, data});

/** One task folder on `editor`: its plan, its apply and verify with the plan's approval, and its files. */
async function planned(source, editor, spec) {
  const folder = source.next();
  mkdirSync(folder);
  privateJSON(join(folder, 'request.json'), spec);
  const run = (action, approve) => runEgo(egoRuntime(() => ({spaceId: 1, page: () => editor.page})), {action, input: join(folder, 'request.json'), folder, approve});
  const plan = await run('plan');
  const file = (name) => join(folder, name);
  return {plan, text: () => readFileSync(file('plan.json'), 'utf8'), envelope: () => JSON.parse(readFileSync(file('plan.json'), 'utf8')), rewrite: (value) => privateJSON(file('plan.json'), value),
    phase: () => existsSync(file('checkpoint.json')) ? JSON.parse(readFileSync(file('checkpoint.json'), 'utf8')).phase : 'none',
    apply: (approve = plan.approval) => run('apply', approve), verify: () => run('verify', plan.approval)};
}
const stop = ({ok, error, keys}) => [ok, error, keys];
const CHANGED = [{key: 'alert', label: 'Alert', old: OLD, new: NEW}];

test('the code plan lists each key whose default changed and each new field, and nothing when there is neither', (t) => {
  const fields = (entries) => widget('run(1);', entries);
  const source = repository(t, [
    {'': fields({same: field('Same', {b: 1}), moved: field('Moved', 1), zero: field('Zero', 0), none: field('None'), bare: field('Bare'), lost: field('Lost', 'x'), gone: field('Gone', 2)})},
    {'': fields({same: field('Same again', {b: 1}), moved: field('Moved', '1'), zero: field('Zero', null), none: field('None', null), bare: field('Bare'), lost: field('Lost'), fresh: field('Fresh', false), plain: {type: 'hidden'}})},
    {'': {...fields({same: field('Same', {b: 1})}), js: 'run(3);\n'}}, {'': {...fields({same: field('Same', {b: 1})}), js: 'run(4);\n'}}
  ]);
  const [one, two, three, four] = source.commits;
  const lists = ({changedDefaults, newFields}) => ({changedDefaults, newFields});
  assert.deepEqual(lists(codePlan({repo: source.repo, from: one, to: two, out: source.next()})), {
    changedDefaults: [{key: 'moved', label: 'Moved', old: 1, new: '1'}, {key: 'zero', label: 'Zero', old: 0, new: null}, {key: 'none', label: 'None', new: null}, {key: 'lost', label: 'Lost', old: 'x'}],
    newFields: [{key: 'fresh', label: 'Fresh', value: false}, {key: 'plain', label: ''}]});
  assert.deepEqual(lists(codePlan({repo: source.repo, from: three, to: four, out: source.next()})), {changedDefaults: [], newFields: []});
});

test('replaceDefaults is a boolean or absent', (t) => {
  const source = repository(t, [{'': before}, {'': after}]);
  for (const value of ['true', 1, null, {}]) assert.throws(() => request(source.spec(['Chat'], {replaceDefaults: value})), /^Error: INVALID_REQUEST$/, String(value));
  for (const value of [true, false]) assert.equal(request(source.spec(['Chat'], {replaceDefaults: value})).replaceDefaults, value);
});

test('a plan with a changed default says which default each layer holds, warns of each value that stays, and keeps the values in the page', async (t) => {
  const source = repository(t, [{'': before}, {'': after}]);
  const layers = [layer('Old', {alert: OLD, title: 'SECRET1'}), layer('New', {alert: NEW}), layer('Mine', {alert: 'SECRET2'}), layer('Bare', {title: 'Hi'})];
  const editor = overlay(layers);
  const work = await planned(source, editor, source.spec(layers.map(({name}) => name)));
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  assert.deepEqual([work.plan.changedDefaults, work.plan.newFields], [CHANGED, [{key: 'added', label: 'Added', value: 'fresh'}]]);
  const states = (action) => [['Old', 'old default', action], ['New', 'new default', 'keep'], ['Mine', 'edited', 'keep'], ['Bare', 'missing', 'keep']].map(([name, stored, each]) => ({layer: name, key: 'alert', stored, action: each}));
  assert.deepEqual(work.plan.storedDefaults, states('keep'));
  assert.match(work.plan.warning, /DATA keeps the previous value/);
  assert.match(work.plan.next, /plan again into a new folder with "replaceDefaults": true.*`export`.*`data`/);
  assert.equal(work.envelope().defaults, undefined, 'without replaceDefaults the approval binds no DATA');
  assert.doesNotMatch(JSON.stringify(work.plan) + work.text(), /SECRET/);

  const replacing = await planned(source, editor, source.spec(layers.map(({name}) => name), {replaceDefaults: true}));
  assert.deepEqual(replacing.plan.storedDefaults, states('replace'));
  assert.match(replacing.plan.next, /`export`.*`data`/);
  assert.doesNotMatch(replacing.plan.next, /replaceDefaults/, 'what is left is not for a second plan of the same kind');
  assert.deepEqual(replacing.envelope().defaults.map(({layer: name, replace, rest}) => [name, replace, rest.keys]), [['Old', ['alert'], ['title']], ['New', [], ['alert']], ['Mine', [], ['alert']], ['Bare', [], ['title']]]);
  assert.doesNotMatch(JSON.stringify(replacing.plan) + replacing.text(), /SECRET/);

  const settled = overlay([layer('New', {alert: NEW})]);
  const quiet = (await planned(source, settled, source.spec(['New']))).plan;
  assert.deepEqual([quiet.storedDefaults.length, quiet.warning, quiet.next], [1, undefined, undefined]);
  assert.deepEqual(stop((await planned(source, overlay([layer('Old', 'not json')]), source.spec(['Old']))).plan), [false, 'DATA_NOT_JSON', ['Old']]);
});

test('with no changed default the plan opens no DATA and says nothing of it, replaceDefaults or not', async (t) => {
  const source = repository(t, [{'': before}, {'': {...before, js: 'run(2);\n'}}]);
  for (const extra of [{}, {replaceDefaults: true}]) {
    const editor = overlay([layer('Chat', {alert: OLD})]);
    const work = await planned(source, editor, source.spec(['Chat'], extra));
    assert.deepEqual([work.plan.changedDefaults, work.plan.newFields], [[], []], JSON.stringify(work.plan));
    for (const name of ['storedDefaults', 'warning', 'next']) assert.equal(Object.hasOwn(work.plan, name), false, name);
    assert.equal((await work.apply()).state, 'saved-and-reopened');
    assert.equal(editor.calls.some((call) => /Defaults$/.test(call)), false);
  }
});

test('layers by folder take the lists of their own folder, and replaceDefaults moves each one in the one Save', async (t) => {
  const plain = {...before, js: 'other(1);\n'};
  const source = repository(t, [{alerts: before, chat: plain}, {alerts: after, chat: {...plain, js: 'other(2);\n'}}]);
  const editor = overlay([layer('Alerts', {alert: OLD, title: 'mine', gone: 'x'}), layer('Chat', {alert: OLD}, plain), layer('Out', {alert: OLD})]);
  const work = await planned(source, editor, source.spec([{name: 'Chat', dir: 'chat'}, {name: 'Alerts', dir: 'alerts'}], {replaceDefaults: true}));
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  assert.deepEqual(work.plan.layers.map(({name, changedDefaults, newFields}) => [name, changedDefaults, newFields.map(({key}) => key)]), [['Chat', [], []], ['Alerts', CHANGED, ['added']]]);
  assert.deepEqual(work.plan.storedDefaults, [{layer: 'Alerts', key: 'alert', stored: 'old default', action: 'replace'}]);
  assert.equal(Object.hasOwn(work.plan, 'changedDefaults'), false, 'the lists belong to each layer');
  const replacedDefaults = [{layer: 'Chat', keys: []}, {layer: 'Alerts', keys: ['alert']}];
  const result = await work.apply();
  assert.deepEqual([result.state, result.replacedDefaults, editor.saves, work.phase()], ['saved-and-reopened', replacedDefaults, 1, 'verified'], JSON.stringify(result));
  assert.deepEqual(editor.data(), [{alert: NEW, title: 'mine', gone: 'x'}, {alert: OLD}, {alert: OLD}]);
  assert.deepEqual([(await work.apply()).state, (await work.verify()).replacedDefaults, editor.saves], ['already-applied', replacedDefaults, 1]);
});

test('code already at `to` with DATA at the old default is not applied: the names form writes the DATA and saves once', async (t) => {
  const source = repository(t, [{'': before}, {'': after}]);
  const editor = overlay([layer('Chat', {alert: OLD, title: 'mine'}, after)]);
  const work = await planned(source, editor, source.spec(['Chat'], {replaceDefaults: true}));
  assert.deepEqual(stop(await work.verify()), [false, 'PERSISTENCE_INCONCLUSIVE_NO_RETRY', undefined]);
  assert.equal((await work.apply()).state, 'saved-and-reopened');
  assert.deepEqual([editor.saves, editor.data()], [1, [{alert: NEW, title: 'mine'}]]);
  // The real editor is known to keep DATA written in a layer opened again after its code's Done, as a create does.
  const written = editor.calls.indexOf('seEditor.writeDefaults');
  assert.deepEqual(editor.calls.slice(written - 3, written + 2).map((name) => name.replace('seEditor.', '')).filter((name) => name !== 'codeEditorOpen'),
    ['apply', 'done', 'open', 'writeDefaults', 'done']);
});

test('DATA that changed since the plan stops before any write, and DATA that is not the result stops before and after Save', async (t) => {
  const source = repository(t, [{'': before}, {'': after}]);
  const start = async (ahead) => {
    const editor = overlay([layer('Chat', {alert: OLD, title: 'mine'})]);
    const work = await planned(source, editor, source.spec(['Chat'], {replaceDefaults: true}));
    assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
    editor.calls.length = 0;
    ahead(editor);
    return {...work, editor};
  };
  for (const change of [{alert: 'typed'}, {alert: NEW}, {title: 'typed'}]) {
    const {editor, apply} = await start((given) => { Object.assign(given.saved()[0].data, change); });
    assert.deepEqual(stop(await apply()), [false, 'BASELINE_CHANGED', ['Chat: data']], JSON.stringify(change));
    assert.deepEqual([editor.saves, editor.calls.includes('seEditor.apply')], [0, false], 'nothing was written');
  }

  const cut = (key, value) => (given) => { given.ahead = (method, shown) => { if (method === 'seEditor.labels') shown[0].data[key] = value; }; };
  for (const [key, keys] of [['alert', ['Chat: data alert']], ['title', ['Chat: data']]]) {
    const {editor, apply, phase} = await start(cut(key, 'other'));
    assert.deepEqual(stop(await apply()), [false, 'DEFAULTS_PRESAVE_MISMATCH', keys]);
    assert.deepEqual([editor.saves, phase()], [0, 'none']);
  }

  const lost = await start((given) => { given.saving = (saved) => { saved[0].data.alert = OLD; }; });
  const unsaved = [false, 'DEFAULTS_NOT_SAVED_NO_RETRY', ['Chat: data alert']];
  assert.deepEqual(stop(await lost.apply()), unsaved);
  assert.deepEqual([lost.editor.saves, lost.phase()], [1, 'save-intent']);
  assert.deepEqual([stop(await lost.verify()), stop(await lost.apply())], [unsaved, unsaved], 'the code alone does not settle the save intent');
  assert.deepEqual([lost.editor.saves, lost.phase()], [1, 'save-intent']);
  lost.editor.saved()[0].data.alert = NEW;
  assert.deepEqual([(await lost.verify()).ok, lost.phase()], [true, 'verified']);
});

test('a plan approved before the lists existed still applies', async (t) => {
  const source = repository(t, [{'': before}, {'': after}]);
  const editor = overlay([layer('Chat', {alert: OLD})]);
  const work = await planned(source, editor, source.spec(['Chat']));
  const {changedDefaults, newFields, ...code} = work.envelope().code;
  assert.deepEqual([changedDefaults, newFields.length], [CHANGED, 1]);
  const earlier = {...work.envelope(), code};
  work.rewrite(earlier);
  const result = await work.apply(digest(earlier));
  assert.deepEqual([result.state, Object.hasOwn(result, 'replacedDefaults'), editor.data()], ['saved-and-reopened', false, [{alert: OLD}]], JSON.stringify(result));
});

test('a layer at another commit stops the plan with that commit, one edited by hand with none, and one not read with neither', async (t) => {
  const middle = {...before, js: 'run(1.5);\n'};
  const source = repository(t, [{chat: before}, {chat: middle}, {chat: after}]);
  const diverged = async (code, layers, extra) => (await planned(source, overlay([layer('Chat', {}, code)]), source.spec(layers, extra))).plan;
  for (const [layers, extra] of [[[{name: 'Chat', dir: 'chat'}]], [['Chat'], {dir: 'chat'}]]) {
    const found = await diverged(middle, layers, extra);
    assert.deepEqual(stop(found), [false, 'CODE_DIVERGED', ['Chat: js OTHER']]);
    const {date, ...named} = found.layerCommit;
    assert.deepEqual(named, {layer: 'Chat', commit: source.commits[1], subject: 'version 2'});
    assert.match(date, /^\d{4}-\d\d-\d\dT/);
  }
  const edited = (await diverged({...middle, css: 'mine {}\n'}, ['Chat'], {dir: 'chat'})).layerCommit;
  assert.deepEqual([edited.layer, edited.commit, edited.searched], ['Chat', null, 3]);
  assert.match(edited.reason, /^None of the 3 .*edited by hand, or its commit was not fetched/);

  const tabs = Object.fromEntries(TABS.map((tab) => [tab, `OTHER ${tabHash(tab, middle[tab]).slice(0, 12)}`]));
  const look = (changes) => layerCommit({repo: source.repo, dir: 'chat', to: source.to, tabs: {...tabs, ...changes}});
  assert.equal(look({}).commit, source.commits[1]);
  for (const given of [{fields: 'OTHER (2 models)'}, {js: 'MISSING'}]) {
    const unread = look(given);
    assert.deepEqual([unread.commit, unread.searched], [null, 0]);
    assert.match(unread.reason, /could not be compared/);
    assert.doesNotMatch(unread.reason, /None of/);
  }
});

test('the commit search takes the newest match reachable from `to`, then any ref, in either layout', (t) => {
  const source = repository(t, [{'': before}, {'': {...before, js: 'run(7);\n'}}, {'': after}]);
  const tabsOf = (code) => Object.fromEntries(TABS.map((tab) => [tab, `OTHER ${tabHash(tab, code[tab]).slice(0, 12)}`]));
  const look = (code) => layerCommit({repo: source.repo, to: source.to, tabs: tabsOf(code)}).commit;
  source.git('checkout', '-q', '-b', 'side');
  const copy = source.commit({'': {...before, js: 'run(7);\n'}}, 'the same code again');
  const only = source.commit({'': {...before, js: 'run(8);\n'}}, 'only here');
  source.git('checkout', '-q', 'main');
  assert.equal(look({...before, js: 'run(7);\n'}), source.commits[1], `not ${copy}, which \`to\` does not reach`);
  assert.equal(look({...before, js: 'run(8);\n'}), only);

  const other = repository(t, [{'': before}, {'': after}], {html: 'widget.html', css: 'widget.css', js: 'widget.js', fields: 'widget.json'});
  assert.equal(layerCommit({repo: other.repo, to: other.to, tabs: tabsOf(before)}).commit, other.from);
});
