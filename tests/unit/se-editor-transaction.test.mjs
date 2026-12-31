import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {confirmed, ready, reconcile, labels, fieldLabel, observe, digest, privateJSON, saveConfirmed, listed, navigateEditor, underLoad} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
import {runEgo} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {egoRuntime} from '../fixtures/se-editor/ego-runtime.mjs';

const EDITOR = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
const TABS = ['html', 'css', 'js', 'fields'];
const HASH = {html: 'a'.repeat(64), css: 'b'.repeat(64), js: 'c'.repeat(64), fields: 'd'.repeat(64)};
const code = {tabs: Object.fromEntries(TABS.map((tab) => [tab, {file: tab, old: 'e'.repeat(64), new: HASH[tab]}])), upload: []};
const fresh = () => Object.fromEntries(TABS.map((tab) => [tab, `NEW ${HASH[tab].slice(0, 12)}`]));
const READY = {ok: true, hidden: false, rows: 1, missing: [], save: 1};

/** A page that answers the page scripts' calls by name, the way page.evaluate returns their JSON strings. */
function fakePage({answers = {}, scans = {}} = {}) {
  const calls = [];
  let layer;
  const answer = (method, argument) => {
    calls.push(method);
    if (answers[method]) return answers[method](argument);
    if (method === 'seEditor.ready') return READY;
    if (method === 'seEditor.open') { layer = argument; return {ok: true}; }
    if (method === 'seEditor.scan') return {ok: true, tabs: scans[layer]};
    return {ok: true};
  };
  return {
    calls,
    goto: async () => {},
    setInputFiles: async () => {},
    evaluate: async (fn, argument) => {
      if (typeof fn === 'string') return JSON.stringify({ok: true});
      if (argument?.method) return JSON.stringify(answer(argument.method, argument.argument));
      return EDITOR;
    }
  };
}

test('confirmed() needs every tab of every layer to read exactly the new short hash', () => {
  const matched = confirmed({a: fresh(), b: fresh()}, code);
  assert.deepEqual(matched, {a: HASH, b: HASH});
  assert.equal(confirmed({a: {...fresh(), css: `NEW ${'f'.repeat(12)}`}}, code), null, 'one tab off by its short hash');
  assert.equal(confirmed({a: {...fresh(), js: `NEW ${HASH.js.slice(0, 11)}`}}, code), null, 'a shorter hash is not the hash');
  assert.equal(confirmed({a: fresh()}, code, ['a', 'b']), null, 'a layer that was not read');
  assert.equal(confirmed({a: {...fresh(), html: `OLD ${'e'.repeat(12)}`}}, code), null);
  assert.equal(confirmed({a: {...fresh(), fields: 'UNVERIFIABLE'}}, code), null);
  assert.equal(confirmed({}, code), null, 'no layer read proves nothing');
});

test('ready() polls the page from Node until the editor shows its list and Save', async () => {
  let polls = 0;
  const page = fakePage({answers: {'seEditor.ready': () => (++polls > 3 ? READY : {ok: false, hidden: false, rows: 0, missing: ['a'], save: 0})}});
  assert.deepEqual(await ready(page, ['a'], {readyMs: 5_000, intervalMs: 1}), READY);
  assert.equal(polls, 4);
});

test('ready() ends as a missing layer when the list shows without the name, else as not ready', async () => {
  const listed = fakePage({answers: {'seEditor.ready': () => ({ok: false, hidden: false, rows: 2, missing: ['a'], save: 1})}});
  await assert.rejects(ready(listed, ['a'], {readyMs: 20, intervalMs: 5}), /^Error: LAYER_MISSING_OR_AMBIGUOUS$/);
  const empty = fakePage({answers: {'seEditor.ready': () => ({ok: false, hidden: false, rows: 0, missing: ['a'], save: 0})}});
  await assert.rejects(ready(empty, ['a'], {readyMs: 20, intervalMs: 5}), /^Error: EDITOR_NOT_READY$/);
});

// On 2026-12-07 the editor loaded with its Layers section closed, and the wait ended at once with the layer unlisted (#76).
test('ready() opens a closed Layers section once and waits until the names asked are listed', async () => {
  const CLOSED = {ok: false, hidden: false, rows: 0, missing: ['a'], save: 1, closed: true};
  const clicks = (page) => page.calls.filter((method) => method === 'seEditor.showLayers').length;
  // Opened, the section lists its rows a few polls later.
  let opened = false;
  let polls = 0;
  const page = fakePage({answers: {
    'seEditor.ready': () => (!opened ? CLOSED : ++polls > 2 ? READY : {...CLOSED, closed: false}),
    'seEditor.showLayers': () => { opened = true; return {ok: true, clicked: true}; }
  }});
  assert.deepEqual(await ready(page, ['a'], {readyMs: 5_000, intervalMs: 1}), READY);
  assert.equal(clicks(page), 1);
  // Opened, a list without the name ends as a missing layer.
  let shown = false;
  const absent = fakePage({answers: {
    'seEditor.ready': () => (shown ? {...CLOSED, rows: 1, closed: false} : CLOSED),
    'seEditor.showLayers': () => { shown = true; return {ok: true, clicked: true}; }
  }});
  await assert.rejects(ready(absent, ['a'], {readyMs: 30, intervalMs: 1}), /^Error: LAYER_MISSING_OR_AMBIGUOUS$/);
  // A section the click does not open is never clicked again: a second click could close it.
  const stuck = fakePage({answers: {'seEditor.ready': () => CLOSED, 'seEditor.showLayers': () => ({ok: true, clicked: true})}});
  await assert.rejects(ready(stuck, ['a'], {readyMs: 30, intervalMs: 1}), /^Error: EDITOR_NOT_READY$/);
  assert.equal(clicks(stuck), 1);
  // Nothing is clicked with no name asked, or in a background tab.
  const unnamed = fakePage({answers: {'seEditor.ready': () => ({...CLOSED, missing: [], save: 0})}});
  await assert.rejects(ready(unnamed, [], {readyMs: 20, intervalMs: 1}), /^Error: EDITOR_NOT_READY$/);
  assert.equal(clicks(unnamed), 0);
  const background = fakePage({answers: {'seEditor.ready': () => ({...CLOSED, hidden: true})}});
  await assert.rejects(ready(background, ['a'], {readyMs: 20, intervalMs: 1}), /^Error: EDITOR_NOT_READY$/);
  assert.equal(clicks(background), 0);
});

test('listed() never reads a closed Layers section as an empty list: it opens it once and reads the rows', async () => {
  let open = false;
  const page = fakePage({answers: {
    'seEditor.ready': () => ({closed: !open, hidden: false}),
    'seEditor.showLayers': () => { open = true; return {ok: true, clicked: true}; }
  }});
  const rows = [{name: 'a', selected: true}];
  const {evaluate} = page;
  page.evaluate = async (fn, argument) => (argument === undefined && typeof fn === 'function' ? (open ? rows : []) : evaluate(fn, argument));
  const quick = {layersMs: 30, intervalMs: 1};
  assert.deepEqual(await listed(page, () => true, 'LIST', quick), rows);
  await assert.rejects(listed(page, (now) => now.length === 2, 'LIST', quick), /^Error: LIST$/);
  assert.equal(page.calls.filter((method) => method === 'seEditor.showLayers').length, 1);
  const background = fakePage({answers: {'seEditor.ready': () => ({closed: true, hidden: true})}});
  await assert.rejects(listed(background, () => true, 'LIST', quick), /^Error: EDITOR_NOT_READY$/);
  assert.ok(!background.calls.includes('seEditor.showLayers'));
});

test('observe() waits for the editor before it opens any layer', async () => {
  const page = fakePage({scans: {a: fresh()}});
  await observe(page, code, ['a']);
  assert.ok(page.calls.indexOf('seEditor.ready') > -1 && page.calls.indexOf('seEditor.ready') < page.calls.indexOf('seEditor.open'), page.calls.join());
});

// On 2026-12-05 the transaction navigated right after its Save click, and the navigation aborted the save (#72).
/** A page whose probes answer these values in turn (the last one again), throwing an Error given as a value. */
function probes(...answers) {
  let polls = 0;
  return {
    polls: () => polls,
    evaluate: async () => {
      const answer = answers[Math.min(polls++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer;
    }
  };
}
const NONE = {put: false, saved: false};

test('saveConfirmed() polls after the Save click until the overlay PUT answered 200 or "Saved!" shows', async () => {
  const put = probes(NONE, NONE, {put: true, saved: false});
  assert.deepEqual(await saveConfirmed(put, {confirmMs: 5_000, intervalMs: 1}), {put: true, saved: false});
  assert.equal(put.polls(), 3);
  // A page busy for a moment is asked again.
  const saved = probes(new Error('EGO_PAGE_UNRESPONSIVE'), {put: false, saved: true});
  assert.deepEqual(await saveConfirmed(saved, {confirmMs: 5_000, intervalMs: 1}), {put: false, saved: true});
  assert.equal(saved.polls(), 2);
});

test('saveConfirmed() ends with neither as an unconfirmed Save, having only read the page', async () => {
  // The page has nothing but evaluate: a navigation or a click would throw another error.
  const page = probes(NONE);
  await assert.rejects(saveConfirmed(page, {confirmMs: 30, intervalMs: 1}), /^Error: SAVE_NOT_CONFIRMED_NO_RETRY$/);
  assert.ok(page.polls() > 1, 'it asked again until the time ran out');
});

test('reconcile() records the four hashes of a lost Save acknowledgement, and never clicks Save', async () => {
  const page = fakePage({scans: {a: fresh()}});
  const checkpoint = {phase: 'save-intent'};
  const persisted = [];
  const result = await reconcile(page, {editor: EDITOR, code, layers: ['a']}, checkpoint, (value) => persisted.push(structuredClone(value)));
  assert.deepEqual(result.matched, {a: HASH});
  assert.deepEqual(persisted, [{phase: 'verified', hashes: {a: HASH}}]);
  const stale = fakePage({scans: {a: {...fresh(), js: `OLD ${'e'.repeat(12)}`}}});
  const waiting = {phase: 'save-intent'};
  await assert.rejects(reconcile(stale, {editor: EDITOR, code, layers: ['a']}, waiting, () => assert.fail('nothing to persist')), /PERSISTENCE_INCONCLUSIVE_NO_RETRY/);
  assert.deepEqual(waiting, {phase: 'save-intent'});
});

test('labels() opens a closed group only before Save, and stops when it does not close again', async () => {
  const closed = {ok: true, panel: {overflow: false}, labels: [{text: 'Hide after', status: 'closed group, fits'}]};
  const measure = (restored) => () => ({ok: true, text: 'Hide after', status: 'whole', clicked: true, restored});
  const restoredPage = fakePage({answers: {'seEditor.labels': () => closed, 'seEditor.measureInGroup': measure(true)}});
  const before = await labels(restoredPage, ['a']);
  assert.deepEqual(before.a.labels, [{text: 'Hide after', status: 'whole', width: undefined, room: undefined, group: 'restored'}]);
  const stuck = fakePage({answers: {'seEditor.labels': () => closed, 'seEditor.measureInGroup': measure(false)}});
  await assert.rejects(labels(stuck, ['a']), /GROUP_NOT_RESTORED/);
  const refused = fakePage({answers: {'seEditor.labels': () => closed, 'seEditor.measureInGroup': () => ({ok: false, clicked: false})}});
  await assert.rejects(labels(refused, ['a']), /LABEL_NEEDS_VISIBLE_MEASUREMENT/);
  const after = fakePage({answers: {'seEditor.labels': () => closed, 'seEditor.measureInGroup': () => assert.fail('no toggle after Save')}});
  assert.equal((await labels(after, ['a'], {toggle: false, before})).a.labels[0].measuredBeforeSave, true);
  await assert.rejects(labels(after, ['a'], {toggle: false}), /LABEL_NEEDS_VISIBLE_MEASUREMENT/);
  await assert.rejects(labels(after, ['b'], {toggle: false, before}), /LABEL_NEEDS_VISIBLE_MEASUREMENT/, 'another layer\'s measurement');
});

// On 2026-12-27 a label was read after Done closed the dialog and before the editor drew the layer's panel again: `not
// found`, though the widget had it (#115).
const PANEL = {panel: {overflow: false}};
const reading = (...entries) => ({ok: true, ...PANEL, labels: entries.map(([text, status]) => ({text, status}))});
/** Answers these values in turn, the last one again, and counts the times it was asked. */
function turns(...answers) {
  const answer = () => answers[Math.min(answer.asked++, answers.length - 1)];
  answer.asked = 0;
  return answer;
}
const QUICK = {labelsMs: 5_000, intervalMs: 1};
const SHORT = {labelsMs: 30, intervalMs: 1};
const stops = (code, ...keys) => (error) => {
  assert.equal(error.message, code);
  assert.deepEqual(error.keys, keys);
  return true;
};

test('labels() reads again while the panel is not drawn or a label is not found, before Save and after it', async () => {
  for (const toggle of [true, false]) {
    const read = turns({ok: false, error: 'private text'}, reading(['Speed', 'whole'], ['Size', 'not found']), reading(['Speed', 'whole'], ['Size', 'whole']));
    const measured = await labels(fakePage({answers: {'seEditor.labels': read}}), ['a'], {...QUICK, toggle});
    assert.deepEqual(measured.a.labels.map(({status}) => status), ['whole', 'whole']);
    assert.equal(read.asked, 3);
  }
  const read = turns(reading(['Speed', 'not found']), reading(['Speed', 'whole']));
  assert.deepEqual(await fieldLabel(fakePage({answers: {'seEditor.labels': read}}), 'a', 'Speed', QUICK), {text: 'Speed', status: 'whole'});
});

test('labels() stops at the first read on a cut or ambiguous label or an overflow, and names it in keys', async () => {
  const cases = [
    [reading(['Speed', 'cut']), 'a: "Speed" cut'],
    [reading(['Speed', 'ambiguous']), 'a: "Speed" ambiguous'],
    [{...reading(['Speed', 'whole']), panel: {overflow: true}}, 'a: panel overflow']
  ];
  for (const [answer, key] of cases) {
    for (const run of [(page) => labels(page, ['a'], SHORT), (page) => fieldLabel(page, 'a', 'Speed', SHORT)]) {
      const read = turns(answer);
      await assert.rejects(run(fakePage({answers: {'seEditor.labels': read}})), stops('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', key));
      assert.equal(read.asked, 1, key);
    }
  }
});

test('labels() asks for a label that never comes until the time runs out, and never repeats a page error', async () => {
  for (const [answer, key] of [[reading(['Speed', 'not found']), 'a: "Speed" not found'], [{ok: false, error: 'private text'}, 'a: no field panel']]) {
    for (const run of [(page) => labels(page, ['a'], SHORT), (page) => fieldLabel(page, 'a', 'Speed', SHORT)]) {
      const read = turns(answer);
      await assert.rejects(run(fakePage({answers: {'seEditor.labels': read}})), stops('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', key));
      assert.ok(read.asked > 1, 'it asked again');
    }
  }
});

test('labels() asks again for a closed-group label only while nothing was clicked and the page did not find it', async () => {
  const absent = {ok: false, status: 'not found', clicked: false};
  const run = (measure, options) => labels(fakePage({answers: {
    'seEditor.labels': () => reading(['Hide after', 'closed group, fits']), 'seEditor.measureInGroup': measure
  }}), ['a'], options);
  const late = turns(absent, absent, {ok: true, status: 'whole', clicked: true, restored: true});
  assert.equal((await run(late, QUICK)).a.labels[0].group, 'restored');
  assert.equal(late.asked, 3);
  const never = turns(absent);
  await assert.rejects(run(never, SHORT), stops('LABEL_NEEDS_VISIBLE_MEASUREMENT', 'a: "Hide after" not found'));
  assert.ok(never.asked > 1);
  const once = [
    [{ok: false, status: 'not found', clicked: true, restored: true}, stops('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', 'a: "Hide after" not found')],
    [{ok: false, status: 'cut', clicked: true, restored: true}, stops('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', 'a: "Hide after" cut')],
    [{ok: false, status: 'whole', clicked: true, restored: true}, stops('LABEL_MISSING_CUT_OR_PANEL_OVERFLOW', 'a: panel overflow')],
    [{ok: false, clicked: true, restored: true}, stops('LABEL_NEEDS_VISIBLE_MEASUREMENT', 'a: "Hide after" closed group, fits')],
    [{ok: false, status: 'not found', clicked: true, restored: false}, /^Error: GROUP_NOT_RESTORED$/],
    [{ok: false, status: 'ambiguous', clicked: false}, stops('LABEL_NEEDS_VISIBLE_MEASUREMENT', 'a: "Hide after" ambiguous')],
    [{ok: false, clicked: false, error: 'private text'}, stops('LABEL_NEEDS_VISIBLE_MEASUREMENT', 'a: "Hide after" closed group, fits')]
  ];
  for (const [answer, expected] of once) {
    const measure = turns(answer);
    await assert.rejects(run(measure, SHORT), expected);
    assert.equal(measure.asked, 1, JSON.stringify(answer));
  }
  // After Save nothing is toggled, and the stop still names the label.
  await assert.rejects(run(() => assert.fail('no toggle after Save'), {...SHORT, toggle: false}), stops('LABEL_NEEDS_VISIBLE_MEASUREMENT', 'a: "Hide after" closed group, fits'));
});

test('Ego verify reconciles a save-intent checkpoint from the persisted hashes without Save', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'se-ego-verify-'));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {encoding: 'utf8'}).trim();
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'fixture');
  const to = git('rev-parse', 'HEAD'); git('update-ref', 'refs/remotes/origin/main', to);
  const spec = {mode: 'update', product: 'Fixture', repo: folder, to, from: to, editor: EDITOR, layers: ['a']};
  const envelope = {version: 1, request: spec, editor: EDITOR, code, layers: ['a']};
  privateJSON(join(folder, 'plan.json'), envelope);
  privateJSON(join(folder, 'checkpoint.json'), {phase: 'save-intent'});
  const page = fakePage({scans: {a: fresh()}});
  const runtime = egoRuntime(() => ({page: () => page}));
  const result = await runEgo(runtime, {action: 'verify', input: join(folder, 'plan.json'), folder, approve: digest(envelope)});
  assert.equal(result.state, 'verified-without-save', JSON.stringify(result));
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'checkpoint.json'), 'utf8')), {phase: 'verified', hashes: {a: HASH}});
});

test('group measurements are bound to the field key, group and type after Save', async () => {
  const target = {key: 'test', text: 'Show', group: 'Test', type: 'button'};
  const panel = (field) => ({panel: {overflow: false}, labels: [{text: field.text, target: field, status: 'closed group, fits'}]});
  const page = fakePage({answers: {
    'seEditor.labels': () => panel(target),
    'seEditor.measureInGroup': (asked) => {
      assert.deepEqual(asked, target);
      return {ok: true, clicked: true, restored: true, status: 'whole'};
    }
  }});
  const before = await labels(page, ['a']);
  assert.deepEqual(before.a.labels[0].target, target);
  for (const change of [{key: 'other'}, {group: 'Other'}, {type: 'text'}]) {
    const after = fakePage({answers: {'seEditor.labels': () => panel({...target, ...change})}});
    await assert.rejects(labels(after, ['a'], {toggle: false, before}), /LABEL_NEEDS_VISIBLE_MEASUREMENT/);
    assert.ok(!after.calls.includes('seEditor.measureInGroup'));
  }
});

test('editor navigation accepts a timeout only on the intended new editor and reloads a blank page once before writing', async () => {
  const navigate = async ({timeout, url = EDITOR, states, beforeWrite = false, reload = true}, expected, error) => {
    const calls = [];
    const visit = (name) => {
      calls.push(name);
      if (timeout) throw new Error(timeout);
    };
    const page = {
      goto: () => visit('goto'), reload: reload ? () => visit('reload') : undefined,
      evaluate: (fn) => {
        const state = states[calls.length - 1];
        return runInNewContext('(' + fn + ')()', {
          location: new URL(url), seEditor: state === 'previous' ? {} : undefined,
          document: {
            body: {innerText: state === 'blank' ? '' : 'Loading'}, readyState: 'complete', querySelector: () => null,
            querySelectorAll: () => state === 'editor' ? [{textContent: 'Save', getClientRects: () => [{}]}] : []
          }
        });
      }
    };
    const attempt = navigateEditor(page, EDITOR, {beforeWrite});
    if (error) await assert.rejects(attempt, error);
    else await attempt;
    assert.deepEqual(calls, expected);
  };
  const timeout = 'page.goto timed out';
  await navigate({timeout, states: ['editor']}, ['goto']);
  await navigate({timeout, states: ['editor'], url: EDITOR.replace('0123', 'ffff')}, ['goto'], /TARGET_CHANGED_OR_LOGIN/);
  await navigate({timeout, states: ['loading']}, ['goto'], /EDITOR_NOT_READY/);
  await navigate({timeout, states: ['previous']}, ['goto'], /EDITOR_NOT_READY/);
  await navigate({timeout: 'navigation refused', states: ['editor']}, ['goto'], /navigation refused/);
  await navigate({beforeWrite: true, states: ['blank', 'editor']}, ['goto', 'reload']);
  await navigate({beforeWrite: true, reload: false, states: ['blank', 'editor']}, ['goto', 'goto']);
  await navigate({beforeWrite: true, timeout, states: ['blank', 'blank', 'editor']}, ['goto', 'reload'], /EDITOR_NOT_READY/);
  await navigate({states: ['blank', 'editor']}, ['goto'], /EDITOR_NOT_READY/);
});

test('layer and control defaults grow with load per core and never shrink', () => {
  assert.equal(underLoad(5000, 1, 8), 5000);
  assert.equal(underLoad(5000, 24, 8), 15000);
  assert.equal(underLoad(10000, 200, 8), 250000);
  assert.equal(underLoad(10000, 9, 7), 12858);
});
