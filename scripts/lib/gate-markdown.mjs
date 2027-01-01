import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

const skill = 'skills/se-widget-studio/';
const unit = name => `tests/unit/${name}.test.mjs`;

// Keep this list beside the gate, including readers that walk the references directory.
function readersFor(root, files) {
  const readers = new Set();
  const add = (...names) => names.forEach(name => readers.add(unit(name)));
  if (files.includes('AGENTS.md')) {
    add('gate');
    for (const file of readdirSync(join(root, 'tests/unit'))) {
      if (/^agents-.*\.test\.mjs$/.test(file)) readers.add(`tests/unit/${file}`);
    }
  }
  if (files.includes('README.md')) add('agents-mutation-plans', 'readme-pitfalls');
  const index = files.includes(skill + 'SKILL.md');
  const reference = name => files.includes(skill + 'references/' + name + '.md');
  if (files.some(file => file.startsWith(skill))) add('skill-sections');
  if (index || files.some(file => file.startsWith(skill + 'references/'))) add('skill-checkout-path');
  if (index || reference('se-editor-ego') || reference('se-editor-update')) add('se-editor-reference');
  if (index || reference('se-editor-ego')) add('se-editor-variant');
  if (reference('se-editor-update')) add('se-editor-plan');
  if (reference('studio-workflow')) add('motion-verdict');
  if (index || reference('studio-workflow')) readers.add('tests/web/skill-client-stop.test.ts');
  if (index) readers.add('tests/web/skill-installer.test.ts');
  return [...readers].sort();
}

function mutations(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed) ? parsed : parsed.mutations;
  if (!Array.isArray(list) || !list.length) throw new Error('Invalid mutation plan');
  return list;
}

// A mixed plan can contain unrelated engine tests requiring dist/ (#103). Only omit entries
// identical on both sides. Any unrelated edit sends the whole branch through the full gate.
function readerPlan(root, plan, readers, before) {
  const list = mutations(readFileSync(join(root, plan), 'utf8'));
  const related = entry => readers.includes(entry.test);
  const unrelated = entries => JSON.stringify(entries.filter(entry => !related(entry)));
  const selected = list.filter(related);
  if (!selected.length || selected.some(entry => entry.file.startsWith('src/'))) return;
  if (unrelated(list) !== unrelated(before ? mutations(before) : [])) return;
  return {plan, selected, total: list.length};
}

export function markdownScope({root, git, from, label}) {
  const changes = git(root, ['diff', '--no-renames', '--name-status', '-z', from, 'HEAD']).split('\0');
  const files = [], plans = [], tests = [];
  for (let i = 0; i < changes.length - 1; i += 2) {
    const status = changes[i], file = changes[i + 1];
    if (file.endsWith('.md')) files.push(file);
    else if (!['A', 'M'].includes(status)) return;
    else if (/^tests\/unit\/[^/]+\.test\.mjs$/.test(file)) tests.push(file);
    else if (/^tests\/unit\/[^/]+\.mutations\.json$/.test(file)) plans.push({file, status});
    else return;
  }
  if (!files.length) return;
  const readers = readersFor(root, files);
  if (!tests.every(test => readers.includes(test))) return;
  const matches = [];
  for (const {file, status} of plans) {
    let match;
    try {
      match = readerPlan(root, file, readers, status === 'M' ? git(root, ['show', from + ':' + file]) : undefined);
    } catch {return;} // Let the full gate diagnose malformed plans.
    if (!match) return;
    matches.push(match);
  }
  const reason = `Only Markdown${tests.length || plans.length ? ' and related unit tests or plans' : ''} changed since ${label}. ` +
    (readers.length ? 'Running only the readers and their mutations.' : 'No test reads the changed Markdown. No test step.');
  return {readers, matches, reason};
}
