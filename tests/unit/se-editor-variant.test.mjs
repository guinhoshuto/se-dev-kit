import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, chmodSync, symlinkSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync, spawnSync} from 'node:child_process';
import {tabHash} from '../../skills/se-widget-studio/scripts/se-editor-plan.mjs';

// A customer build in its own overlay had no documented update: the publish command stops on the product note's
// storefront link, and the reference never said what to do next (#90). These tests run the request and the commands as
// the reference prints them, so its text cannot drift from the runner.
const skill = resolve(import.meta.dirname, '../../skills/se-widget-studio');
const reference = readFileSync(join(skill, 'references/se-editor-ego.md'), 'utf8');
const section = (title) => {
  const found = reference.split(/^(?=## )/m).find((part) => part.startsWith(`## ${title}\n`));
  assert.ok(found, `references/se-editor-ego.md has no section "${title}"`);
  return found;
};
const blocks = (text, language) => [...text.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].filter(([, tag]) => tag === language).map(([, , body]) => body);
/** Replaces each `<placeholder>`, and refuses one the fixture does not know. */
const fill = (text, values) => text.replace(/<([^<>\n]+)>/g, (whole, name) => {
  assert.ok(Object.hasOwn(values, name), `the Customer variant section has an unknown placeholder ${whole}`);
  return values[name];
});

const CUSTOMER_ID = '1123456789abcdef01234567';
const CUSTOMER = `https://streamelements.com/overlay/${CUSTOMER_ID}/editor`;
const STOREFRONT = 'https://streamelements.com/overlay/0123456789abcdef01234567/editor';
const LAYER = 'Customer widget';
const DIR = 'customers/fixture';
const FILES = {html: 'index.html', css: 'style.css', js: 'script.js', fields: 'fields.json'};
const TABS = Object.keys(FILES);
// Both builds change the same two tabs, so a plan that read the storefront's build would still be a valid plan.
const build = (owner, version) => ({
  html: `<div class="${owner}"></div>\n`,
  css: `.${owner} { order: ${version}; }\n`,
  js: `const build = '${owner} ${version}';\n`,
  fields: JSON.stringify({title: {type: 'text', label: 'Title', value: owner}}, null, 2) + '\n'
});

/** The overlay editor as the runner sees it, kept in a file between its processes. Only Save writes to `saved`. */
function fakeEditor({state, persist, tabHash, readFileSync}) {
  let url, shown, layer, plan, uploads;
  const found = (tab) => {
    const hash = tabHash(tab, shown[layer][tab]);
    const status = hash === plan.tabs[tab].new ? 'NEW' : hash === plan.tabs[tab].old ? 'OLD' : 'DIFFERENT';
    return `${status} ${hash.slice(0, 12)}`;
  };
  const methods = {
    'seEditor.use': (value) => { plan = value; return {ok: true}; },
    'seEditor.ready': () => ({ok: true, hidden: false, rows: 1, missing: [], save: 1}),
    'seEditor.open': (name) => { layer = name; return {ok: Object.hasOwn(shown, name)}; },
    'seEditor.scan': () => {
      const tabs = Object.fromEntries(Object.keys(plan.tabs).map((tab) => [tab, found(tab)]));
      return {ok: !Object.values(tabs).some((value) => value.startsWith('DIFFERENT')), tabs};
    },
    'seEditor.apply': () => {
      for (const [tab, {file}] of Object.entries(plan.tabs)) shown[layer][tab] = readFileSync(uploads.find((path) => path.endsWith('/' + file)), 'utf8');
      return {ok: true};
    },
    'seEditor.labels': () => ({ok: true, panel: {overflow: false}, labels: []})
  };
  return {
    goto: async (next) => { url = next; state.opened.push(next); persist(); shown = structuredClone(state.saved); },
    setInputFiles: async (selector, paths) => { if (selector === '#se-editor-update-files') uploads = paths; },
    evaluate: async (fn, argument) => {
      if (typeof fn === 'string') return JSON.stringify({ok: true});
      if (argument?.method) return JSON.stringify(methods[argument.method]?.(argument.argument) ?? {ok: true});
      const body = String(fn);
      if (body.includes('createTreeWalker')) return {put: true, saved: true};
      if (body.includes('__seEditorSave')) { state.saves += 1; state.saved = structuredClone(shown); persist(); return {ok: true}; }
      if (body.includes('document.readyState')) return 'editor';
      if (body.includes('location.origin')) return url;
      throw new Error('unexpected evaluate');
    }
  };
}

/**
 * A widget repository with a storefront build at its root and a customer build in DIR, two commits on a local origin
 * that is not fetched yet, the customer's overlay on the first commit, and the documented request, filled in.
 */
function fixture(t) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'se-ego-variant-')));
  t.after(() => rmSync(folder, {recursive: true, force: true}));
  const repo = join(folder, 'repo'), origin = join(folder, 'origin.git'), bin = join(folder, 'bin');
  for (const path of [join(repo, DIR), bin]) mkdirSync(path, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {encoding: 'utf8'}).trim();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  git('init', '-q'); git('config', 'maintenance.auto', 'false'); git('remote', 'add', 'origin', origin);
  const [from, to] = [1, 2].map((version) => {
    for (const [owner, dir] of [['storefront', '.'], ['customer', DIR]]) {
      for (const [tab, text] of Object.entries(build(owner, version))) writeFileSync(join(repo, dir, FILES[tab]), text);
    }
    git('add', '.'); git('commit', '-qm', `version ${version}`);
    return git('rev-parse', 'HEAD');
  });
  git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  git('update-ref', '-d', 'refs/remotes/origin/main');

  const stateFile = join(folder, 'editor.json');
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const setState = (value) => writeFileSync(stateFile, JSON.stringify(value));
  setState({launches: 0, saves: 0, opened: [], saved: {[LAYER]: build('customer', 1)}});
  const runner = join(folder, 'fake-ego.mjs');
  writeFileSync(runner, `import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {egoRuntime} from ${JSON.stringify(new URL('../fixtures/se-editor/ego-runtime.mjs', import.meta.url).href)};
import {tabHash} from ${JSON.stringify(pathToFileURL(join(skill, 'scripts/se-editor-plan.mjs')).href)};
${fakeEditor.toString()}
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const persist = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
state.launches += 1; persist();
const page = fakeEditor({state, persist, tabHash, readFileSync});
const ego = egoRuntime(() => ({page: () => page}));
for (const name of ['taskSpace', 'profiles', 'listTaskSpaces']) globalThis[name] = ego[name];
const script = ${JSON.stringify(join(folder, 'script.mjs'))};
writeFileSync(script, readFileSync(0, 'utf8'));
await import(pathToFileURL(script).href);
`);
  writeFileSync(join(bin, 'ego-browser'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner)}\n`);
  chmodSync(join(bin, 'ego-browser'), 0o755);
  symlinkSync(process.execPath, join(bin, 'node'));
  const env = {...process.env, PATH: bin + ':' + process.env.PATH};

  const values = {
    skill, task: folder, 'canonical product title': 'Fixture', 'absolute widget repo': repo, 'customer build folder': DIR,
    'commit now in the customer overlay': from, 'released commit': to, 'customer overlay ID': CUSTOMER_ID, 'exact layer name': LAYER
  };
  const documented = blocks(section('Customer variant'), 'json');
  assert.equal(documented.length, 1, 'the Customer variant section has one request example');
  const request = join(folder, 'request.json');
  writeFileSync(request, fill(documented[0], values));
  /** Runs the documented commands up to the first one `until` accepts, or all; answers by action, `jq` for the plan's read. */
  const commands = blocks(section('Customer variant'), 'sh').flatMap((block) => block.trim().split('\n'));
  let next = 0;
  const answers = {};
  const run = (until = () => false) => {
    while (next < commands.length) {
      const command = commands[next++];
      const action = command.match(/^node <skill>\/scripts\/se-editor-ego\.mjs (\w+) /)?.[1] ?? command.split(' ')[0];
      const done = spawnSync('/bin/sh', ['-c', fill(command, {...values, 'approval printed by plan': answers.plan?.approval})], {encoding: 'utf8', env});
      answers[action] = done.stdout.trim() ? JSON.parse(done.stdout) : null;
      if (until(action)) break;
      assert.equal(done.status, 0, `${command}\n${done.stdout}${done.stderr}`);
    }
    return answers;
  };
  return {folder, from, to, request, env, state, setState, run};
}

test('the documented request and commands plan, save once and verify the customer build in its own overlay', (t) => {
  const f = fixture(t);
  const customer = {old: build('customer', 1), new: build('customer', 2)};
  const hashes = Object.fromEntries(TABS.map((tab) => [tab, tabHash(tab, customer.new[tab])]));
  f.run((action) => action === 'jq');
  assert.equal(f.state().saves, 0, 'nothing is saved before the approval');
  const {plan, jq, apply, verify} = f.run();
  assert.ok(plan && jq && apply && verify, 'the section gives the plan, its read, apply and verify');
  assert.deepEqual([plan.state, plan.editor, plan.changedTabs, plan.saveCount], ['planned', CUSTOMER, ['css', 'js'], 1]);
  for (const tab of TABS) assert.equal(readFileSync(join(f.folder, 'variant/upload', FILES[tab]), 'utf8'), customer.new[tab], tab);
  // What the reader checks before the approval: a changed tab reads OLD, an unchanged one NEW.
  const status = (tab) => `${plan.changedTabs.includes(tab) ? 'OLD' : 'NEW'} ${tabHash(tab, customer.old[tab]).slice(0, 12)}`;
  assert.deepEqual(jq, {editor: CUSTOMER, dir: DIR, from: f.from, to: f.to, layers: [LAYER],
    baseline: {[LAYER]: Object.fromEntries(TABS.map((tab) => [tab, status(tab)]))}, new: hashes});
  assert.deepEqual([apply.state, apply.matched], ['saved-and-reopened', {[LAYER]: hashes}]);
  assert.deepEqual([verify.state, verify.hashes[LAYER]], ['verified-without-save', Object.fromEntries(TABS.map((tab) => [tab, `NEW ${hashes[tab].slice(0, 12)}`]))]);
  const {saves, saved, opened} = f.state();
  assert.equal(saves, 1, 'one Save in all, none from verify');
  assert.deepEqual(saved, {[LAYER]: customer.new});
  assert.deepEqual([...new Set(opened)], [CUSTOMER]);
});

test('an overlay changed between the plan and apply stops the documented apply with no Save', (t) => {
  const f = fixture(t);
  f.run((action) => action === 'jq');
  const changed = f.state();
  changed.saved[LAYER].css = build('customer', 2).css;
  f.setState(changed);
  const {apply} = f.run((action) => action === 'apply');
  assert.deepEqual([apply.ok, apply.error], [false, 'BASELINE_CHANGED']);
  assert.equal(f.state().saves, 0);
  assert.deepEqual(f.state().saved, changed.saved);
});

test('the publish command stops the same request on the storefront link, with no browser and the note unchanged', (t) => {
  const f = fixture(t);
  const scope = 'Projects/Fixture/SE Widgets', note = join(f.folder, 'vault', scope, 'Fixture.md');
  mkdirSync(dirname(note), {recursive: true});
  const content = `---\ntags: SE_Widget\ndescription: A fixture with a customer build\nstatus: live\nrepo: ${join(f.folder, 'repo')}\nse_link: ${STOREFRONT}\nlisting_url: https://example.com/fixture\nlisting_files:\n---\n## DUMP\n[[Fixture source]]\n## Specs\nA timer.\n## TODO\n`;
  writeFileSync(note, content);
  const out = join(f.folder, 'publication');
  const run = spawnSync(process.execPath, [join(skill, 'scripts/se-editor-publish.mjs'), 'plan', '--input', f.request, '--vault', join(f.folder, 'vault'), '--scope', scope, '--out', out], {encoding: 'utf8', env: f.env});
  const printed = JSON.parse(run.stdout);
  assert.deepEqual([run.status, printed.ok, printed.error], [1, false, 'NOTE_EDITOR_DIFFERS_RECONCILE'], run.stdout);
  assert.equal(f.state().launches, 0);
  assert.equal(readFileSync(note, 'utf8'), content);
  for (const file of ['request.json', 'note-plan.json', 'plan.json']) assert.ok(!existsSync(join(out, file)), file);
});

test('SKILL.md, Update, the product note section and the failure list lead to the customer variant steps', () => {
  const variant = section('Customer variant');
  for (const rule of [
    'never edit `se_link`, and never change `product`, `noteRepository` or `--scope`',
    'owner approval box shows the product and customer build folder, editor URL, layers, source and destination commits, changed tabs and one Save.'
  ]) assert.ok(variant.includes(rule), `the Customer variant section never says: ${rule}`);
  const link = '[Customer variant](#customer-variant)';
  for (const title of ['Update', 'Product note and shared approval']) assert.ok(section(title).includes(link), `${title} never links ${link}`);
  const failure = section('Failures and resumption').split('\n').find((line) => line.startsWith('- `NOTE_EDITOR_DIFFERS_RECONCILE`'));
  assert.ok(failure?.includes(link), `the failure list has no NOTE_EDITOR_DIFFERS_RECONCILE entry with ${link}`);
  assert.ok(readFileSync(join(skill, 'SKILL.md'), 'utf8').includes('(references/se-editor-ego.md#customer-variant)'), 'SKILL.md never links the section');
});
