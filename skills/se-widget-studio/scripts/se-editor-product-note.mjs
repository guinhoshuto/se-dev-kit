/** Local note planning only. The browser never imports vault content or calls the vault writer. */
import {readFileSync, readdirSync, existsSync, realpathSync} from 'node:fs';
import {resolve, relative, basename, extname, sep} from 'node:path';
import {createHash} from 'node:crypto';
import {editorURL, digest} from './se-editor-transaction.mjs';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const name = (text) => text.normalize('NFC').trim().toLocaleLowerCase('en-US');
function inside(root, path) {
  const absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith(sep)) throw new Error('NOTE_PATH_OUTSIDE_SCOPE');
  const existing = existsSync(absolute) ? absolute : resolve(absolute, '..');
  const real = realpathSync(existing);
  const check = relative(realpathSync(root), real);
  if (check === '..' || check.startsWith('..' + sep) || check.startsWith(sep)) throw new Error('NOTE_SYMLINK_OUTSIDE_SCOPE');
  return absolute;
}
export function frontmatter(text) {
  const match = /^(---\r?\n)([\s\S]*?)(^---[ \t]*\r?$)/m.exec(text);
  if (!match || match.index !== 0) throw new Error('NOTE_FRONTMATTER_REQUIRED');
  const values = {};
  const lines = match[2].split(/\r?\n/);
  for (const line of lines) {
    const field = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (!field) continue;
    if (Object.hasOwn(values, field[1])) throw new Error('NOTE_DUPLICATE_FIELD');
    values[field[1]] = field[2];
  }
  return {values, prefix: match[0], close: match.index + match[1].length + match[2].length, newline: match[1].endsWith('\r\n') ? '\r\n' : '\n'};
}
function scalar(value = '') {
  const text = value.trim();
  if (/^(?:null|~|''|""|#.*)?$/.test(text)) return '';
  if (text.startsWith('"')) {
    try { const v = JSON.parse(text); if (typeof v === 'string') return v; } catch {}
    throw new Error('NOTE_SCALAR_UNSUPPORTED');
  }
  if (text.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(text)) throw new Error('NOTE_SCALAR_UNSUPPORTED');
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[|>&*!\[\]{}]/.test(text)) throw new Error('NOTE_SCALAR_UNSUPPORTED');
  return text.replace(/[ \t]+#.*$/, '').trim();
}
export function noteLink(text) {
  const {values} = frontmatter(text);
  const value = scalar(values.se_link);
  return value ? editorURL(value).replace(/\/$/, '') : '';
}
function candidates(root, scope, product, repository) {
  const folder = inside(root, scope);
  return readdirSync(folder, {withFileTypes: true}).filter((e) => e.isFile() && extname(e.name) === '.md').map((e) => {
    const path = inside(root, resolve(folder, e.name));
    const title = basename(path, '.md');
    if (name(title) === name(product)) return {path, title};
    // A known repository can reveal an existing product with another title; require reconciliation rather than duplicating it.
    if (repository) {
      const text = readFileSync(path, 'utf8');
      try { if (scalar(frontmatter(text).values.repo) === repository) return {path, title}; } catch { /* unrelated note */ }
    }
    return null;
  }).filter(Boolean);
}
export function planNote({vault, scope, product, repository, draft}) {
  const root = realpathSync(vault);
  const matches = candidates(root, scope, product, repository);
  if (matches.length > 1) throw new Error('NOTE_CANONICAL_AMBIGUOUS');
  const common = {version: 1, vault: root, scope, product, repository};
  if (matches.length) {
    const found = matches[0];
    if (name(found.title) !== name(product)) throw new Error('PRODUCT_TITLE_RECONCILE');
    const text = readFileSync(found.path, 'utf8');
    return {...common, path: relative(root, found.path), action: noteLink(text) ? 'reuse' : 'fill-link', link: noteLink(text), sourceHash: hash(text)};
  }
  if (!draft) throw new Error('PRODUCT_PROPOSAL_REQUIRED');
  const path = inside(root, draft.path);
  if (relative(resolve(root, scope), resolve(path, '..')) !== '' || name(basename(path, '.md')) !== name(product) || extname(path) !== '.md') throw new Error('PRODUCT_TITLE_OR_DESTINATION_RECONCILE');
  const text = draft.content;
  if (typeof text !== 'string') throw new Error('PRODUCT_PROPOSAL_REQUIRED');
  const {values} = frontmatter(text);
  if (scalar(values.tags) !== 'SE_Widget' || !['backlog', 'ongoing', 'live'].includes(scalar(values.status)) || !scalar(values.description)
      || !/\[\[[^\]\n]+\]\]/.test(text) || !text.includes('## Specs') || !text.includes('## TODO') || noteLink(text)
      || Object.hasOwn(values, 'vertical') || (scalar(values.status) === 'live' && !scalar(values.listing_url))) throw new Error('PRODUCT_PROPOSAL_NEEDS_PRODUTO');
  return {...common, path: relative(root, path), action: 'create-note', content: text, sourceHash: hash(text)};
}
export function noteBinding(plan) {
  return {version: 1, product: plan.product, path: plan.path, action: plan.action, proposalHash: digest(plan)};
}
export function verifyReceipt(receipt, publication, note) {
  const request = publication.request;
  if (receipt?.version !== 1 || receipt.kind !== 'se-editor-publication' || receipt.planDigest !== digest(publication)
      || receipt.product !== note.product || receipt.noteProposalHash !== digest(note) || digest(request.noteBinding) !== digest(noteBinding(note))
      || receipt.to !== request.to || receipt.zipHash !== request.zipHash || digest(receipt.geometry) !== digest(request.geometry)
      || receipt.verified?.name !== true || receipt.verified?.geometry !== true || receipt.verified?.tabs !== true
      || !['html', 'css', 'js', 'fields'].every((tab) => receipt.hashes?.[tab] === publication.code.tabs[tab].new)) throw new Error('PUBLICATION_RECEIPT_INVALID');
  return editorURL(receipt.editor).replace(/\/$/, '');
}
/** Re-read only the planned product's scoped candidates and exact field. Emit a CAS plan for the existing vault writer. */
export function vaultEditPlan(note, receipt, publication) {
  const editor = verifyReceipt(receipt, publication, note);
  const root = realpathSync(note.vault);
  const matches = candidates(root, note.scope, note.product, note.repository);
  if (matches.length > 1 || (matches.length === 1 && relative(root, matches[0].path) !== note.path)) throw new Error('NOTE_CANONICAL_CHANGED');
  const path = inside(root, note.path);
  if (!existsSync(path)) {
    if (note.action !== 'create-note') throw new Error('NOTE_DISAPPEARED');
    const content = replaceLink(note.content, editor);
    return {edicoes: [{arquivo: note.path, novo: true, conteudo: content}]};
  }
  const text = readFileSync(path, 'utf8');
  const current = noteLink(text);
  if (current === editor) return {edicoes: [], state: 'already-linked'};
  if (current) throw new Error('NOTE_LINK_CHANGED_RECONCILE');
  const changed = replaceLink(text, editor);
  const prefix = frontmatter(text).prefix;
  return {edicoes: [{arquivo: note.path, sha: hash(text), de: prefix, para: frontmatter(changed).prefix}]};
}
function replaceLink(text, editor) {
  const fm = frontmatter(text);
  const prefix = Object.hasOwn(fm.values, 'se_link')
    ? fm.prefix.replace(/^se_link:[^\r\n]*(\r?)$/m, 'se_link: ' + editor + '$1')
    : fm.prefix.slice(0, fm.close) + 'se_link: ' + editor + fm.newline + fm.prefix.slice(fm.close);
  return prefix + text.slice(fm.prefix.length);
}
