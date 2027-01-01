import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {dryRun, runGate} from '../../scripts/gate.mjs';

const reference = 'skills/se-widget-studio/references/';
const editor = 'tests/unit/se-editor-reference.test.mjs';
const agents = 'tests/unit/agents-gate-launch.test.mjs';
const launch = 'tests/unit/launch-timeout-wait.mutations.json';
const other = {file: 'scripts/run-tests.mjs', test: 'tests/unit/run-tests.test.mjs'};
const plan = (...mutations) => JSON.stringify({mutations});

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'sws-markdown-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', ...args], {cwd: root, encoding: 'utf8'}).trim();
  const commit = files => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), {recursive: true});
      writeFileSync(join(root, file), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', '--short', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit({'.gitignore': '.cache/\n', [agents]: '', [launch]: plan(other), 'engine.mjs': 'old'});
  git('checkout', '-qb', 'wip/test');
  const dry = () => {
    const lines = [];
    dryRun({root, log: line => lines.push(line)});
    return lines.join('\n');
  };
  const run = async (output = '') => {
    const steps = [];
    const code = await runGate({root, log() {}, run: async step => {
      steps.push(step);
      return {code: 0, output};
    }});
    return {code, steps};
  };
  return {root, git, commit, dry, run};
}

test('a reference runs its readers alone, but a code rename to Markdown keeps the full gate', async t => {
  const {commit, dry, git, run} = checkout(t);
  commit({[reference + 'known-limits.md']: 'text'});
  assert.match(dry(), /skill-sections\.test\.mjs/);
  assert.doesNotMatch(dry(), /typecheck|npm test|build|verify:bundle|agents-gate/);
  const {steps} = await run();
  assert.deepEqual(steps.map(step => step.name), ['Markdown readers']);
  assert.ok(steps[0].args.includes('tests/unit/skill-checkout-path.test.mjs'));
  commit({'code.mjs': 'new'});
  assert.match(dry(), /typecheck.*npm test.*build.*verify:bundle/s);
  git('rm', '-q', 'code.mjs');
  git('mv', 'engine.mjs', 'engine.md');
  commit({});
  assert.match(dry(), /typecheck.*npm test.*build.*verify:bundle/s);
});

test('unread Markdown passes with an explicit zero-step summary', async t => {
  const {root, commit, run} = checkout(t);
  const sha = commit({'docs/note.md': 'text'});
  assert.deepEqual(await run(), {code: 0, steps: []});
  assert.match(readFileSync(join(root, '.cache/gate', sha, 'summary.txt'), 'utf8'), /No test reads.*No test step.*passed: 0 step/s);
});

test('the editor references select their unit readers and plan, but unrelated tests or code require all steps', t => {
  const {commit, dry} = checkout(t);
  commit({[reference + 'se-editor-ego.md']: 'a', [reference + 'se-editor-update.md']: 'b', [editor]: 'test',
    'tests/unit/se-editor-reference.mutations.json': plan({file: reference + 'se-editor-ego.md', test: editor})});
  const preview = dry();
  for (const file of [editor, 'skill-sections.test.mjs', 'se-editor-plan.test.mjs', 'se-editor-variant.test.mjs',
    'se-editor-reference.mutations.json']) assert.ok(preview.includes(file), preview);
  assert.doesNotMatch(preview, /typecheck|npm test|build|verify:bundle/);
  commit({'tests/unit/unrelated.test.mjs': ''});
  assert.match(dry(), /typecheck/);
  commit({'engine.mjs': 'new'});
  assert.match(dry(), /verify:bundle/);
});

test('a green first parent covers branch code across a merge and only untouched unrelated mutations drop out', async t => {
  const {root, git, commit, dry, run} = checkout(t);
  const green = commit({'engine.mjs': 'new'});
  assert.equal((await run()).code, 0);
  git('checkout', '-q', 'main');
  const related = {file: 'AGENTS.md', test: agents};
  commit({'AGENTS.md': 'a', 'README.md': 'b', [agents]: 'test', [launch]: plan(other, related)});
  git('checkout', '-q', 'wip/test');
  git('merge', '-q', '--no-edit', 'main');
  const preview = dry();
  for (const path of [green, agents, 'gate.test.mjs', 'readme-pitfalls.test.mjs', launch]) assert.ok(preview.includes(path), preview);
  assert.doesNotMatch(preview, /typecheck|npm test|build|verify:bundle/);
  const {steps} = await run();
  assert.equal(steps.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(join(root, steps[1].args.at(-1)), 'utf8')), [related]);
  commit({'AGENTS.md': 'c', [launch]: plan({...other, from: 'changed'}, related)});
  assert.match(dry(), /typecheck/);
});

test('an uncovered ancestor cannot exempt a code change from the full gate', async t => {
  const {commit, run, dry} = checkout(t);
  commit({'engine.mjs': 'new'});
  assert.equal((await run('NOT COVERED: integration. No browser.')).code, 3);
  commit({'docs/note.md': 'text'});
  assert.match(dry(), /typecheck.*npm test.*build.*verify:bundle/s);
});
