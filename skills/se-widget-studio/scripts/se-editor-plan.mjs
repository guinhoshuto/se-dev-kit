#!/usr/bin/env node
/**
 * Plans the update of a sold widget's overlay in the real StreamElements overlay editor
 * (references/se-editor-update.md): reads the widget's HTML, CSS, JS, and FIELDS at the commit the overlay has and at
 * the commit it moves to, writes the new files into a new folder for the browser tool's file upload, and prints the
 * JSON plan that `seEditor.use()` takes in the page.
 *
 * Each tab is expected by its SHA-256. FIELDS hash as parsed JSON (`JSON.stringify(JSON.parse(text))`), as the page
 * script does: StreamElements reformats FIELDS when it saves, while HTML, CSS, and JS come back byte for byte. The
 * plan's `labels` are the FIELDS labels that are new or changed, for the label check before Save. `changedDefaults` are
 * the keys of both commits whose default (`value`) changed, and `newFields` the keys only the new commit has.
 *
 * The canvas shows a widget's JS and CSS with each `{{field}}` placeholder filled with the field's value, and a single-brace
 * `{field}` too when `field` is a FIELDS key, so a JS or CSS tab whose code at a commit has placeholders also carries that
 * commit's template: the literal pieces between the placeholders, each as its first characters, length, and SHA-256.
 * The page recognizes the commit in the canvas by those pieces in order, whatever the values between them.
 *
 * Usage: se-editor-plan.mjs --repo <widget repository> --from <commit> [--to <commit>] [--dir <subfolder>] --out <new folder>
 * --to defaults to HEAD. --out must not exist; it is never replaced. Reads committed files only, never the working tree.
 * --repo is the repository's top folder; below it the plan refuses. --dir reads the widget from that subfolder of the
 * repository (a customer build), at both commits, which stay commits of the repository itself.
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, realpathSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// The two layouts the Studio detects (src/config/load.ts), each tab with its file at the repository root, or in --dir.
export const LAYOUTS = [
  {html: 'widget.html', css: 'widget.css', js: 'widget.js', fields: 'widget.json'},
  {html: 'index.html', css: 'style.css', js: 'script.js', fields: 'fields.json'}
];
export const TABS = ['html', 'css', 'js', 'fields'];
// The tabs the canvas check reads. StreamElements fills {{field}}, and {field} when field is a FIELDS key: se-dreamychat's
// `${fontColor}` showed as `$rgb(242, 242, 242)` (2026-10-27). A placeholder here is anything between {{ and }} with no
// brace inside, or a FIELDS key of either commit in single braces, wider than what StreamElements fills: a value it
// filled in never has to match code, and code taken for a placeholder only loosens the match.
export const CANVAS_TABS = ['js', 'css'];
export const PLACEHOLDER = /\{\{[^{}]*\}\}/;
export const HEAD = 32;
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The hash the page script compares a tab by: FIELDS as parsed JSON, the others as the exact text. */
export function tabHash(tab, text) {
  return sha256(tab === 'fields' ? JSON.stringify(JSON.parse(text)) : text);
}

/** The literal pieces of `text` between its placeholders, `{{…}}` and `{key}` for each of `keys`; undefined without one. */
export function template(text, keys = []) {
  const single = keys.length ? `|\\{\\s*(?:${keys.map(literal).join('|')})\\s*\\}` : '';
  const pieces = text.split(new RegExp(PLACEHOLDER.source + single));
  if (pieces.length < 2) return undefined;
  return pieces.map((piece) => ({head: piece.slice(0, HEAD), length: piece.length, sha256: sha256(piece)}));
}

/** The FIELDS labels of `next` that `previous` does not have under the same key. */
function changedTargets(previous, next) {
  const targets = [];
  for (const [key, field] of Object.entries(next)) {
    if (!field || typeof field.label !== 'string' || !field.label.trim()) continue;
    const old = previous[key];
    if (old?.label === field.label && old.group === field.group && old.type === field.type) continue;
    targets.push({key, text: field.label, group: field.group ?? '', type: field.type ?? ''});
  }
  return targets;
}

const distinctLabels = (targets) => [...new Set(targets.map(({text}) => text))];
export function changedLabels(previous, next) {
  return distinctLabels(changedTargets(previous, next));
}

/**
 * What `next` changes in the values a widget starts from: the keys of both whose default differs, compared as JSON, and the
 * keys only `next` has. An entry with no `value` has no default, which differs from any, `null` included, and is left out.
 */
export function defaultChanges(previous, next) {
  const given = (entry, name) => entry && typeof entry === 'object' && Object.hasOwn(entry, 'value') ? {[name]: entry.value} : {};
  const changedDefaults = [];
  const newFields = [];
  for (const [key, field] of Object.entries(next)) {
    const label = typeof field?.label === 'string' ? field.label : '';
    if (!Object.hasOwn(previous, key)) {
      newFields.push({key, label, ...given(field, 'value')});
      continue;
    }
    if (JSON.stringify(given(previous[key], 'value')) === JSON.stringify(given(field, 'value'))) continue;
    changedDefaults.push({key, label, ...given(previous[key], 'old'), ...given(field, 'new')});
  }
  return {changedDefaults, newFields};
}

function git(repo, args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], {maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  } catch (error) {
    throw new Error(`git ${args.join(' ')}: ${String(error.stderr || error.message).trim()}`);
  }
}

function commit(repo, rev) {
  try {
    return git(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).toString().trim();
  } catch {
    throw new Error(`${rev} is not a commit of ${repo}.`);
  }
}

/**
 * `ls-tree <commit>` lists the folder Git runs in, while `show <commit>:<file>` reads from the commit's root wherever it
 * runs: below the top folder, the layout check would pass on the subfolder's files and the plan would read the root's.
 */
function refuseSubfolder(repo) {
  const prefix = git(repo, ['rev-parse', '--show-prefix']).toString().trim();
  if (prefix) {
    throw new Error(`--repo ${repo} is the subfolder ${prefix} of its repository. Give --repo the repository's top folder, `
      + `and --dir ${prefix.slice(0, -1)} for the widget in that subfolder.`);
  }
}

/** `--dir` as a path in a commit's tree, from its root; Git would read a leading `./` from the working directory. */
function subfolder(dir) {
  const parts = dir.split('/').filter((part) => part && part !== '.');
  if (dir.startsWith('/') || !parts.length || parts.includes('..')) {
    throw new Error(`--dir ${dir} is not a subfolder of the repository: give its path from the repository root.`);
  }
  return parts.join('/');
}

function layoutAt(repo, sha, dir) {
  let listing;
  try {
    listing = git(repo, ['ls-tree', '--name-only', dir ? `${sha}:${dir}` : sha]);
  } catch (error) {
    throw dir ? new Error(`${sha.slice(0, 7)} has no folder ${dir}/.`) : error;
  }
  const names = new Set(listing.toString().split('\n'));
  const complete = LAYOUTS.filter((layout) => TABS.every((tab) => names.has(layout[tab])));
  if (complete.length !== 1) {
    throw new Error(`${sha.slice(0, 7)} has ${complete.length ? 'both' : 'neither'} widget.html/widget.css/widget.js/widget.json `
      + `and index.html/style.css/script.js/fields.json ${dir ? `in ${dir}/` : 'at the repository root'}.`);
  }
  return complete[0];
}

function text(repo, sha, file) {
  const bytes = git(repo, ['show', `${sha}:${file}`]);
  const decoded = bytes.toString('utf8');
  // The page reads uploads with File.text() and the editor holds strings: a BOM or invalid UTF-8 would not round-trip.
  if (decoded.charCodeAt(0) === 0xfeff) throw new Error(`${file} at ${sha.slice(0, 7)} starts with a byte order mark.`);
  if (!Buffer.from(decoded, 'utf8').equals(bytes)) throw new Error(`${file} at ${sha.slice(0, 7)} is not valid UTF-8.`);
  return decoded;
}

function parseFields(file, sha, source) {
  try {
    const parsed = JSON.parse(source);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw new Error(`${file} at ${sha.slice(0, 7)} is not a JSON object.`);
}

/**
 * The commit whose four files a layer's tabs hold, for a layer at neither commit of its plan: `tabs` is what the page's
 * scan() reported, each tab's status and the first 12 hex digits of its hash. Every commit of any ref that touches one of
 * the files is compared, in either layout, each blob hashed once. The newest match wins, one reachable from `to` first.
 * A tab with no hash was not read, and then nothing can be said of the commits.
 */
export function layerCommit({repo, dir, to, tabs}) {
  const hashes = TABS.map((tab) => / ([0-9a-f]{12})$/.exec(tabs?.[tab] ?? '')?.[1]);
  const unread = TABS.filter((_, index) => !hashes[index]);
  if (unread.length) return {commit: null, searched: 0, reason: `The layer could not be compared with the repository's commits: no single code was read in ${unread.join(', ')}.`};
  const inside = dir ? `${subfolder(dir)}/` : '';
  const layouts = LAYOUTS.map((layout) => TABS.map((tab) => inside + layout[tab]));
  const commits = git(repo, ['--literal-pathspecs', '-c', 'log.showSignature=false', 'log', '--all', '--full-history', '--format=%H%x00%cI%x00%s', '--', ...layouts.flat()])
    .toString().split('\n').filter(Boolean).map((line) => line.split('\0'));
  const names = commits.flatMap(([sha]) => layouts.flat().map((path) => `${sha}:${path}\n`)).join('');
  const blobs = execFileSync('git', ['-C', repo, 'cat-file', '--batch-check'], {input: names, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe']})
    .toString().split('\n').map((line) => /^([0-9a-f]+) blob \d+$/.exec(line)?.[1]);
  const seen = new Map();
  const holds = (blob, tab, hash) => {
    if (!blob) return false;
    const key = `${tab} ${blob}`;
    if (!seen.has(key)) {
      let found;
      try { found = tabHash(tab, git(repo, ['cat-file', 'blob', blob]).toString('utf8')).slice(0, 12); } catch { /* FIELDS that do not parse. */ }
      seen.set(key, found);
    }
    return seen.get(key) === hash;
  };
  const width = layouts.flat().length;
  const matches = commits.filter((_, at) => layouts.some((_paths, layout) => TABS.every((tab, index) => (
    holds(blobs[at * width + layout * TABS.length + index], tab, hashes[index])))));
  if (!matches.length) {
    return {commit: null, searched: commits.length, reason: `None of the ${commits.length} fetched commits that touch the widget's files ${inside ? `in ${inside} ` : ''}`
      + 'has the code of this layer: it was edited by hand, or its commit was not fetched.'};
  }
  const reachable = new Set(git(repo, ['rev-list', to]).toString().split('\n'));
  const [commit, date, subject] = matches.find(([sha]) => reachable.has(sha)) ?? matches[0];
  return {commit, date, subject};
}

/** Writes the `to` files into `out` (a new folder) and returns the plan. */
export function plan({repo, from, to = 'HEAD', dir, out}) {
  if (!repo || !from || !out) throw new Error('--repo, --from, and --out are required.');
  const root = resolve(repo);
  refuseSubfolder(root);
  const inside = dir === undefined ? '' : subfolder(dir);
  const old = commit(root, from);
  const next = commit(root, to);
  if (old === next) throw new Error(`--from and --to are the same commit, ${old.slice(0, 7)}.`);
  const layout = layoutAt(root, next, inside);
  const previousLayout = layoutAt(root, old, inside);
  if (TABS.some((tab) => previousLayout[tab] !== layout[tab])) throw new Error('The widget layout changed between the two commits.');

  const tabs = {};
  const sources = {};
  const previous = {};
  let fields;
  for (const tab of TABS) {
    const file = layout[tab];
    const path = inside ? `${inside}/${file}` : file;
    previous[tab] = text(root, old, path);
    sources[tab] = text(root, next, path);
    if (tab === 'fields') fields = [parseFields(path, old, previous[tab]), parseFields(path, next, sources[tab])];
    tabs[tab] = {file, old: tabHash(tab, previous[tab]), new: tabHash(tab, sources[tab])};
  }
  const keys = [...new Set(fields.flatMap((entries) => Object.keys(entries)))];
  for (const tab of CANVAS_TABS) {
    const templates = Object.fromEntries([['old', template(previous[tab], keys)], ['new', template(sources[tab], keys)]]
      .filter(([, pieces]) => pieces));
    if (Object.keys(templates).length) tabs[tab].templates = templates;
  }
  if (TABS.every((tab) => tabs[tab].old === tabs[tab].new)) {
    throw new Error(`No code tab changes ${inside ? `in ${inside}/ ` : ''}between ${old.slice(0, 7)} and ${next.slice(0, 7)}.`);
  }
  const labelTargets = changedTargets(...fields);
  const labels = distinctLabels(labelTargets);

  const folder = resolve(out);
  mkdirSync(folder); // throws when it exists: never replaced
  const upload = TABS.map((tab) => {
    const path = join(folder, layout[tab]);
    writeFileSync(path, sources[tab], {flag: 'wx'});
    return path;
  });
  return {version: 1, from: old, to: next, tabs, labels, labelTargets, upload, ...defaultChanges(...fields)};
}

function argument(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value.`);
  return value;
}

// Node resolves symlinks for the ESM entry point, so import.meta.url is the real path while argv[1] keeps the linked
// path an installed skill is invoked through (~/.claude/skills/se-widget-studio). Compare real paths.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help')) {
    console.log('Usage: se-editor-plan.mjs --repo <widget repository> --from <commit> [--to <commit>] [--dir <subfolder>] --out <new folder>\n'
      + 'Writes the --to commit\'s HTML, CSS, JS, and FIELDS into --out (a new folder) and prints the JSON plan for '
      + 'seEditor.use() in the StreamElements overlay editor. --to defaults to HEAD. --repo is the repository\'s top '
      + 'folder. --dir reads the widget from that subfolder of the repository, at both commits.');
    process.exit(args.length ? 0 : 2);
  }
  try {
    const result = plan({repo: argument(args, '--repo'), from: argument(args, '--from'), to: argument(args, '--to'), dir: argument(args, '--dir'), out: argument(args, '--out')});
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`se-editor-plan: ${error.message}`);
    process.exit(1);
  }
}
