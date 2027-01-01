#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {execFile, spawn} from 'node:child_process';
import {existsSync, realpathSync} from 'node:fs';
import {lstat, mkdir, readdir, readFile, realpath, writeFile} from 'node:fs/promises';
import {Socket} from 'node:net';
import {homedir, platform} from 'node:os';
import {basename, dirname, extname, isAbsolute, join, posix, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';

// The local Studio that `npm run serve` starts in the Studio checkout. The hosted deployment is paused.
export const DEFAULT_ORIGIN = 'http://127.0.0.1:4310';
const JSON_LIMIT = 4_000_000;
const UPLOAD_LIMIT = 10 * 1024 * 1024;
// The server's job budget and artifact limits (lib/limits.ts): a local Studio allows longer jobs and larger files.
export function originLimits(origin) {
  return isLoopback(origin) ? {jobMs: 125 * 60_000, artifact: 512 * 1024 * 1024} : {jobMs: 10 * 60_000, artifact: 100 * 1024 * 1024};
}
const ID = /^[a-zA-Z0-9_-]{1,100}$/;
const SAMPLE_SCHEME = 'sws-sample:';
// The Studio repository's sample-media manifest, reached when the skill runs from a checkout or a linked skill
// directory (Node resolves the entry point's real path). A copied skill has none and relies on the server check.
const SAMPLE_MANIFEST = resolve(dirname(fileURLToPath(import.meta.url)), '../../../sample-media/manifest.json');
// The same checkout's engine build, which --config uses to read a se-widget-studio.config.mjs as the local CLI does.
const ENGINE_DIST = resolve(dirname(fileURLToPath(import.meta.url)), '../../../dist');
// The global skill's link, whose real path is in the live checkout: its engine build answers the machine check for a
// client run from a checkout without one, such as a new worktree (SDK-58).
const LIVE_SKILL = join(homedir(), '.claude', 'skills', 'se-widget-studio');
// Per-revision catalog limit of the Studio API (lib/schema.ts).
const CATALOG_LIMIT = 48;
function fail(message) {throw new Error(message);}
function check(condition, message) {if (!condition) fail(message);}
function isLoopback(origin) {return ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(origin).hostname);}
function requestSignal(signal, timeoutMs = 60_000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Lets a request whose connection was reset reject instead of ending the process. Node's fetch marks a connection's type
 * of service just before it writes a request, in a socket event outside the promise it returns, and on macOS that call
 * throws EINVAL once the peer has reset the connection: `stop` died so, with a Node stack and no answer, when the Studio
 * it had signalled closed between the connection and the first bytes of the version poll (#107). The mark is best effort,
 * so its failure is dropped here, as Node itself does on Windows, and the write that follows reports the reset. Node
 * 24.22.3 (undici 7.30.2) does this itself; 22 has no such method.
 */
const markTypeOfService = Socket.prototype.setTypeOfService;
if (markTypeOfService) Socket.prototype.setTypeOfService = function setTypeOfService(value) {
  try {return markTypeOfService.call(this, value);} catch (error) {
    if (error?.syscall !== 'setTypeOfService') throw error;
    return this;
  }
};

const notRunning = origin => `No Studio is running at ${origin}. Start the local Studio in the Studio checkout with \`npm run serve\` (run \`npm run build\` first after a change to the checkout), keep it running in the background, and run this command again. Nothing was changed.`;
/** Whether a connection was refused or reset, as one to a Studio that is not running. */
const refused = error => ['ECONNREFUSED', 'ECONNRESET'].includes(error?.cause?.code ?? error?.code);

/**
 * fetch, with a refused loopback connection reported as a Studio that is not running. That error keeps the original
 * as its cause, so a poll of a job that already runs still tells a dropped connection from an answer.
 */
export async function studioFetch(url, init) {
  try {return await fetch(url, init);} catch (error) {
    if (isLoopback(url) && refused(error)) throw new Error(notRunning(new URL(url).origin), {cause: error});
    throw error;
  }
}

const CONNECTION_CODES = ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'ECONNABORTED'];
/**
 * The code of a refused or dropped connection, or `TimeoutError` for a request that ran out of time, found on the
 * error, its cause, or the cause's cause; undefined for anything else, such as an HTTP answer or invalid JSON.
 */
export function connectionError(error) {
  for (let item = error, depth = 0; item && depth < 3; item = item.cause, depth++) {
    if (item.name === 'TimeoutError') return 'TimeoutError';
    if (CONNECTION_CODES.includes(item.code)) return item.code;
  }
  return undefined;
}

class WorkerUserError extends Error {}

/**
 * Whether a Studio listens at a loopback origin: one request without a capability, which only a refused connection
 * fails. Any answer counts, and so does none within 10 s: a Studio slowed by a busy machine still runs, and the job
 * submission reports what else is wrong.
 */
export async function studioListens(origin, {timeoutMs = 10_000, requireWorkerUser = false, signal} = {}) {
  try {
    const response = await fetch(new URL('/api/v1/version', origin), {redirect: 'manual', signal: requestSignal(signal, timeoutMs)});
    // Older builds have no worker check. Only an explicit failure blocks a job.
    if (requireWorkerUser && response.ok) {
      if ((await response.json())?.workerUserOk === false) {
        throw new WorkerUserError('The local Studio worker could not resolve the OS user or home directory. Have the session that started the Studio stop it when idle and restart it from the Studio checkout with `npm run serve`.');
      }
    } else await response.body?.cancel().catch(() => {});
  } catch (error) {
    if (error instanceof WorkerUserError) throw error;
    if (refused(error)) return false;
  }
  return true;
}

const studioReady = (origin, signal) => studioListens(origin, {requireWorkerUser: true, signal});

export function normalizeOrigin(value) {
  let url;
  try {url = new URL(value);} catch {fail('Origin must be an absolute HTTP(S) URL.');}
  const loopback = isLoopback(url.origin);
  check(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'Origin must contain only a scheme and host.');
  check(url.protocol === 'https:' || (url.protocol === 'http:' && loopback), 'Remote Studio origins must use HTTPS.');
  return url.origin;
}

function parseFlags(args, allowed) {
  const result = {};
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    check(name?.startsWith('--') && allowed.has(name), `Unknown option ${name ?? ''}. Run with --help.`);
    check(!Object.hasOwn(result, name), `${name} may only appear once.`);
    const value = args[++index];
    check(value && !value.startsWith('--'), `${name} requires a value.`);
    result[name] = value;
  }
  return result;
}

function required(flags, name) {
  const value = flags[name];
  check(value, `${name} is required.`);
  return value;
}

async function exists(path) {
  try {const value = await lstat(path); return value.isFile();} catch (error) {if (error?.code === 'ENOENT') return false; throw error;}
}

async function safeSource(root, name) {
  const actual = await realpath(resolve(root, name));
  const rel = relative(root, actual);
  check(rel && !rel.startsWith('..') && !isAbsolute(rel), `Source file escapes the widget root: ${name}`);
  const info = await lstat(actual);
  check(info.isFile() && !info.isSymbolicLink() && info.size <= JSON_LIMIT, `Source must be a bounded regular file: ${name}`);
  return readFile(actual, 'utf8');
}

function assetPath(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 240, 'Asset path must be a nonempty relative string.');
  check(value === posix.normalize(value) && !value.startsWith('/') && !value.startsWith('.') && !value.includes('\\') && !value.includes('%') && !/[\s?#\u0000-\u001f\u007f]/.test(value) && !value.split('/').some(part => !part || part === '..'), `Unsafe asset path: ${value}`);
  check(!['widget.html', 'widget.css', 'widget.js', 'fields.json'].includes(value), `Reserved asset path: ${value}`);
  return value;
}

function contentType(path, supplied) {
  if (supplied) {check(typeof supplied === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(supplied), `Invalid content type for ${path}`); return supplied;}
  const known = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.json': 'application/json', '.txt': 'text/plain'};
  return known[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

async function localAsset(root, entry) {
  check(entry && typeof entry === 'object' && !Array.isArray(entry), 'Asset entries must be objects.');
  const keys = Object.keys(entry); const allowed = new Set(['path', 'file', 'contentType']);
  check(keys.every(key => allowed.has(key)), `Local file asset has unsupported keys: ${keys.filter(key => !allowed.has(key)).join(', ')}`);
  const path = assetPath(entry.path);
  check(typeof entry.file === 'string' && entry.file.length > 0 && !isAbsolute(entry.file), `Local asset file must be relative to the widget root: ${path}`);
  const actual = await realpath(resolve(root, entry.file));
  const rel = relative(root, actual);
  check(rel && !rel.startsWith('..') && !isAbsolute(rel), `Local asset escapes the widget root: ${entry.file}`);
  const info = await lstat(actual);
  check(info.isFile() && info.size > 0 && info.size <= UPLOAD_LIMIT, `Local asset must be a regular file no larger than 10 MiB: ${entry.file}`);
  return {path, contentType: contentType(path, entry.contentType), bytes: await readFile(actual)};
}

const LAYOUTS = [
  {html: 'widget.html', css: 'widget.css', js: 'widget.js', fields: 'widget.json'},
  {html: 'index.html', css: 'style.css', js: 'script.js', fields: 'fields.json'}
];

/** `catalog` is a JSON file; `catalogData` and `layout` come from a config flattened by the engine (--config). */
async function buildImportDefinition(widgetRoot, {catalog, catalogData, layout: configured, name} = {}) {
  const root = await realpath(resolve(widgetRoot));
  let layout = configured && LAYOUTS.find(candidate => Object.keys(candidate).every(kind => candidate[kind] === configured[kind]));
  if (!configured) {
    const matches = [];
    for (const candidate of LAYOUTS) {
      if ((await Promise.all(Object.values(candidate).map(file => exists(resolve(root, file))))).every(Boolean)) matches.push(candidate);
    }
    check(matches.length === 1, matches.length ? 'Widget root is ambiguous; both supported production layouts are complete.' : 'Widget root does not contain a supported complete production layout.');
    layout = matches[0];
  }
  check(layout, 'The config names production files that a Studio import does not read.');
  const [html, css, js, fieldsText] = await Promise.all([safeSource(root, layout.html), safeSource(root, layout.css), safeSource(root, layout.js), safeSource(root, layout.fields)]);
  let fields;
  try {fields = JSON.parse(fieldsText);} catch {fail(`${layout.fields} is not valid JSON.`);}
  let extra = catalogData ?? {};
  if (catalog) {
    try {extra = JSON.parse(await readFile(resolve(catalog), 'utf8'));} catch (error) {fail(`Catalog is not valid readable JSON: ${error instanceof Error ? error.message : String(error)}`);}
    check(extra && typeof extra === 'object' && !Array.isArray(extra), 'Catalog must be a JSON object.');
  }
  const widget = extra.widget ?? {};
  check(widget && typeof widget === 'object' && !Array.isArray(widget), 'Catalog widget options must be an object.');
  const forbidden = Object.keys(widget).filter(key => !['viewport', 'ready', 'fieldUpdate'].includes(key));
  check(forbidden.length === 0, `Catalog cannot override production widget source: ${forbidden.join(', ')}`);
  const localAssets = []; const hostedAssets = [];
  check(extra.assets === undefined || Array.isArray(extra.assets), 'Catalog assets must be an array.');
  for (const entry of extra.assets ?? []) {
    if (entry && typeof entry === 'object' && Object.hasOwn(entry, 'file')) localAssets.push(await localAsset(root, entry));
    else hostedAssets.push(entry);
  }
  check(new Set([...hostedAssets.map(entry => entry?.path), ...localAssets.map(entry => entry.path)]).size === hostedAssets.length + localAssets.length, 'Asset paths must be unique.');
  const snapshot = {...extra, schemaVersion: 1, name: name ?? extra.name ?? basename(root), widget: {html, css, js, fields, ...widget}, assets: hostedAssets};
  const bytes = Buffer.byteLength(JSON.stringify(snapshot));
  check(bytes <= JSON_LIMIT, `Snapshot is ${bytes} bytes; the Studio JSON limit is ${JSON_LIMIT}. Use upload reservations for large assets.`);
  return {snapshot, localAssets};
}

function recipeIds(value) {
  const ids = [...new Set(value.split(',').map(id => id.trim()).filter(Boolean))];
  check(ids.length > 0 && ids.every(id => ID.test(id)), '--recipes must be a comma-separated list of recipe IDs.');
  return ids;
}

/**
 * Reads a se-widget-studio.config.mjs with the engine of the Studio checkout this skill runs from, exactly as
 * the local CLI loads it, and flattens it into an import catalog. The config is trusted local code, as for the
 * CLI; nothing is sent anywhere. Warns when that engine build is dirty or older than its source, and when the
 * test data names an external URL (FIXTURE_NETWORK_URL, as validate does), which the render blocks.
 */
export async function configCatalog(configPath, {recipes, engineDist = ENGINE_DIST} = {}) {
  const entry = resolve(engineDist, 'config/hosted-catalog.js');
  check(await exists(entry), `--config reads the config with the engine of the SE Widget Studio checkout this skill runs from, and ${entry} is missing. Run npm run build:engine in that checkout. A copied skill has no engine: build a JSON catalog by hand as references/studio-workflow.md describes, and pass --catalog.`);
  const {buildFreshness} = await import(pathToFileURL(resolve(engineDist, 'build-info.js')).href);
  for (const warning of (await buildFreshness(engineDist)).warnings) process.stderr.write(`[se-widget-studio] Warning ${warning.code}: ${warning.detail} ${warning.hint}\n`);
  const {hostedCatalogFromConfig} = await import(pathToFileURL(entry).href);
  let result;
  try {result = await hostedCatalogFromConfig(resolve(configPath), recipes ? {recipes} : {});}
  catch (error) {fail(`${error instanceof Error ? error.message : String(error)}${error?.hint ? ` ${error.hint}` : ''}`);}
  // An engine build older than these diagnostics returns none, and the catalog is written without the warning.
  for (const diagnostic of result.diagnostics ?? []) process.stderr.write(`[se-widget-studio] Warning ${diagnostic.code}: ${diagnostic.detail}${diagnostic.hint ? ` ${diagnostic.hint}` : ''}\n`);
  const over = ['themes', 'fixtures', 'scenes', 'scenarios', 'recipes'].filter(kind => result.catalog[kind].length > CATALOG_LIMIT);
  check(over.length === 0, `A Studio revision holds at most ${CATALOG_LIMIT} of each catalog kind, and this config has ${over.map(kind => `${result.catalog[kind].length} ${kind}`).join(', ')}. Pass --recipes <id,...> to keep only those recipes and the scenes, themes, and fixtures they use.`);
  // An engine build older than sample-copy detection returns no samples and uploads every widget file, as before.
  for (const sample of result.samples ?? []) {
    const how = sample.identical ? 'a copy of' : 'the original of the recompressed';
    process.stderr.write(`[se-widget-studio] Sample copy: ${sample.path} is ${how} ${sample.reference}, so the catalog names that sample and the file is not uploaded.\n`);
  }
  return result;
}

export async function buildSnapshot(widgetRoot, options = {}) {
  const {snapshot, localAssets} = await buildImportDefinition(widgetRoot, options);
  check(localAssets.length === 0, 'Catalog contains local file assets. Use the import command so they are uploaded privately.');
  return snapshot;
}

/** Every whole string that claims the sample scheme, in first-seen order, without duplicates. */
export function collectSampleReferences(value) {
  const found = new Set();
  const visit = (input, depth) => {
    if (depth > 64) return;
    if (typeof input === 'string') {if (input.startsWith(SAMPLE_SCHEME)) found.add(input);}
    else if (Array.isArray(input)) for (const item of input) visit(item, depth + 1);
    else if (input && typeof input === 'object') for (const item of Object.values(input)) visit(item, depth + 1);
  };
  visit(value, 0);
  return [...found];
}

async function localSampleManifest(manifestPath) {
  let text;
  try {text = await readFile(manifestPath, 'utf8');} catch (error) {if (error?.code === 'ENOENT') return undefined; throw error;}
  let manifest;
  try {manifest = JSON.parse(text);} catch {fail(`Local sample media manifest is not valid JSON: ${manifestPath}`);}
  check(Array.isArray(manifest?.items), `Local sample media manifest has no items: ${manifestPath}`);
  const retired = (Array.isArray(manifest.retired) ? manifest.retired : []).filter(item => typeof item?.reference === 'string');
  return {
    references: manifest.items.map(item => item?.reference).filter(reference => typeof reference === 'string'),
    retired: new Map(retired.map(item => [item.reference, item.retiredOn]))
  };
}

export async function checkLocalSamples(snapshot, {action = 'created', manifestPath = SAMPLE_MANIFEST} = {}) {
  const references = collectSampleReferences(snapshot);
  if (references.length === 0) return [];
  const local = await localSampleManifest(manifestPath);
  if (local) {
    const unknown = references.filter(reference => !local.references.includes(reference));
    const describe = reference => local.retired.has(reference) ? `${reference} (retired on ${local.retired.get(reference)})` : reference;
    check(unknown.length === 0, `Unknown sample media reference(s): ${unknown.map(describe).join(', ')}. Valid references: ${local.references.join(', ')}. Nothing was ${action}.`);
  }
  return references;
}

/**
 * Refuses sws-sample: references before any mutation: first offline against the Studio checkout's manifest
 * (when present), then against the list the selected deployment serves. An older deployment has no list and
 * would block the revision with an unrelated path error or pass gallery arrays through unresolved.
 */
export async function checkSampleMedia(origin, snapshot, {action = 'created', manifestPath = SAMPLE_MANIFEST, signal} = {}) {
  const references = await checkLocalSamples(snapshot, {action, manifestPath});
  if (!references.length) return [];
  const url = new URL('/api/v1/sample-media', origin);
  const response = await studioFetch(url, {redirect: 'manual', signal: requestSignal(signal)});
  const bytes = await boundedBody(response, JSON_LIMIT);
  if (response.status === 404) fail(`The Studio at ${origin} does not support sws-sample: references: GET /api/v1/sample-media returned HTTP 404, so this deployment predates built-in sample media. Deploy a Studio version that ships sample-media/ or select one with --origin, and tell the user; do not upload or generate images as a workaround. Nothing was ${action}.`);
  check(response.status === 200, `The Studio at ${origin} could not list its sample media (HTTP ${response.status}). Nothing was ${action}.`);
  let data;
  try {data = JSON.parse(bytes.toString('utf8'));} catch {fail(`The Studio at ${origin} returned an invalid sample media list. Nothing was ${action}.`);}
  check(data?.schemaVersion === 1 && Array.isArray(data.items), `The Studio at ${origin} returned an invalid sample media list. Nothing was ${action}.`);
  const served = data.items.map(item => item?.reference).filter(reference => typeof reference === 'string');
  const missing = references.filter(reference => !served.includes(reference));
  check(missing.length === 0, `The Studio at ${origin} does not serve these sample references: ${missing.join(', ')}. It serves: ${served.join(', ')}. Nothing was ${action}.`);
  return references;
}

async function boundedBody(response, limit) {
  const declared = Number(response.headers.get('content-length'));
  check(!Number.isFinite(declared) || declared <= limit, 'Response exceeds the allowed byte count.');
  check(response.body, 'Response body is missing.');
  const reader = response.body.getReader(); const chunks = []; let length = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read(); if (done) break;
      length += value.byteLength; check(length <= limit, 'Response exceeds the allowed byte count.'); chunks.push(Buffer.from(value));
    }
  } finally {await reader.cancel().catch(() => {});}
  return Buffer.concat(chunks);
}

async function api(origin, path, {method = 'GET', token, body, headers = {}, signal} = {}) {
  signal?.throwIfAborted();
  const url = new URL(path, origin);
  check(url.origin === origin && url.pathname.startsWith('/api/'), 'API request escaped the selected Studio origin.');
  const response = await studioFetch(url, {
    method, redirect: 'manual', signal: requestSignal(signal),
    headers: {...(body === undefined ? {} : {'Content-Type': 'application/json'}), ...(token ? {Authorization: `Bearer ${token}`} : {}), ...headers},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  check(response.status < 300 || response.status >= 400, 'Unexpected API redirect was blocked.');
  const bytes = await boundedBody(response, JSON_LIMIT);
  let data;
  try {data = JSON.parse(bytes.toString('utf8'));} catch {fail(`Studio returned non-JSON data (HTTP ${response.status}).`);}
  return {status: response.status, data};
}

function expect(result, statuses, operation) {
  if (statuses.includes(result.status)) return result.data;
  const diagnostic = typeof result.data?.error === 'string' ? ` ${result.data.error}` : '';
  fail(`${operation} failed with HTTP ${result.status}.${diagnostic}`);
}

async function writePrivate(path, value) {
  const target = resolve(path);
  await mkdir(dirname(target), {recursive: true, mode: 0o700});
  await writeFile(target, JSON.stringify(value, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  return target;
}

async function requireAbsent(path, label) {
  try {await lstat(resolve(path)); fail(`${label} already exists. Nothing was overwritten.`);}
  catch (error) {if (error?.code !== 'ENOENT') throw error;}
}

const ACCESS_PURPOSE = 'se-widget-studio-access';
// scripts/verify-hosted.mjs keeps the same capability as {purpose: 'hosted-verification', origin, projectId, revisionId, token}.
const VERIFICATION_PURPOSE = 'hosted-verification';

async function readPrivate(path, {purposes = [ACCESS_PURPOSE]} = {}) {
  const target = resolve(path);
  const info = await lstat(target);
  check(info.isFile() && !info.isSymbolicLink() && info.size < 64 * 1024, 'Access bundle must be a bounded regular file.');
  if (platform() !== 'win32') check((info.mode & 0o077) === 0, 'Access bundle permissions must be 0600.');
  // JSON.parse quotes the text around a syntax error, which may be part of the key: report a fixed message instead.
  let value;
  try {value = JSON.parse(await readFile(target, 'utf8'));} catch {fail('Access bundle is not valid JSON.');}
  check(value && typeof value === 'object' && value.schemaVersion === 1 && purposes.includes(value.purpose), 'Access bundle has an unsupported format.');
  check(ID.test(value.projectId) && typeof value.token === 'string' && /^[a-zA-Z0-9_-]{24,256}$/.test(value.token), 'Access bundle identifiers are invalid.');
  value.origin = normalizeOrigin(value.origin);
  // The verification file has no editorUrl; the Studio's editing link is always /p/<project>#key=<token>.
  if (value.purpose === VERIFICATION_PURPOSE && value.editorUrl === undefined) value.editorUrl = `/p/${value.projectId}#key=${value.token}`;
  check(typeof value.editorUrl === 'string' && value.editorUrl.startsWith(`/p/${value.projectId}#key=`), 'Access bundle editor URL is invalid.');
  return value;
}

/** The folder import saves access files in when no --access-out is given. */
function defaultAccessDir() {return resolve(homedir(), '.se-widget-studio');}

const CREATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/** The project's name, asked of its Studio with the key in the Authorization header; why not, when the Studio cannot say. */
async function projectName(access, offline) {
  if (offline.has(access.origin)) return {nameUnavailable: offline.get(access.origin)};
  let response;
  try {
    response = await fetch(new URL(`/api/v1/projects/${access.projectId}`, access.origin), {redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: {Authorization: `Bearer ${access.token}`}});
  } catch (error) {
    const code = error?.cause?.code ?? error?.code;
    const reason = isLoopback(access.origin) && (code === 'ECONNREFUSED' || code === 'ECONNRESET') ? `No Studio is running at ${access.origin}.` : `The Studio at ${access.origin} did not answer.`;
    offline.set(access.origin, reason);
    return {nameUnavailable: reason};
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    return {nameUnavailable: `The Studio at ${access.origin} answered HTTP ${response.status} for this project.`};
  }
  let project;
  try {project = JSON.parse((await boundedBody(response, JSON_LIMIT)).toString('utf8'))?.project;} catch {project = undefined;}
  if (project?.id !== access.projectId || typeof project.name !== 'string') return {nameUnavailable: `The Studio at ${access.origin} returned an invalid project.`};
  return {name: project.name.slice(0, 200), ...(typeof project.updatedAt === 'string' && CREATED_AT.test(project.updatedAt) ? {updatedAt: project.updatedAt} : {})};
}

/**
 * The access files of a folder, without their keys: each entry is built from the fields that may be shown
 * (an allowlist), never by removing the ones that may not. A file that cannot be read gives its path and why.
 */
async function listProjects(flags) {
  const directory = resolve(flags['--dir'] ?? defaultAccessDir());
  let names = [];
  try {names = (await readdir(directory)).filter(name => /^access-.+\.json$/.test(name)).sort();}
  catch (error) {if (error?.code !== 'ENOENT') throw error;}
  const projects = []; const unreadable = []; const offline = new Map();
  for (const name of names) {
    const accessFile = join(directory, name);
    let access;
    try {access = await readPrivate(accessFile);} catch (error) {
      unreadable.push({accessFile, reason: error?.code ? `Cannot read the file (${error.code}).` : error instanceof Error ? error.message : 'Cannot read the file.'});
      continue;
    }
    const createdAt = typeof access.createdAt === 'string' && CREATED_AT.test(access.createdAt) ? access.createdAt : null;
    const studio = await projectName(access, offline);
    projects.push({accessFile, projectId: access.projectId, origin: access.origin, createdAt, name: studio.name ?? null, ...(studio.updatedAt ? {updatedAt: studio.updatedAt} : {}), ...(studio.nameUnavailable ? {nameUnavailable: studio.nameUnavailable} : {})});
  }
  console.log(JSON.stringify({directory, projects, unreadable}, null, 2));
}

async function importWidget(flags) {
  const origin = normalizeOrigin(flags['--origin'] ?? process.env.SE_WIDGET_STUDIO_URL ?? DEFAULT_ORIGIN);
  if (flags['--access-out']) await requireAbsent(flags['--access-out'], 'Access output');
  const prepared = await prepareWidgetImport(flags);
  const result = await importPreparedWidget(prepared, {origin, accessOut: flags['--access-out'], createKey: process.env.STUDIO_CREATE_KEY});
  console.log(JSON.stringify(result));
}

export async function prepareWidgetImport(flags) {
  let source;
  if (flags['--config']) {
    check(!flags['--widget-root'] && !flags['--catalog'], '--config replaces --widget-root and --catalog; pass it alone.');
    const config = await configCatalog(flags['--config'], flags['--recipes'] ? {recipes: recipeIds(flags['--recipes'])} : {});
    source = [config.widgetRoot, {catalogData: config.catalog, layout: config.files, name: flags['--name']}];
  } else {
    check(!flags['--recipes'], '--recipes needs --config.');
    source = [required(flags, '--widget-root'), {catalog: flags['--catalog'], name: flags['--name']}];
  }
  const {snapshot, localAssets} = await buildImportDefinition(...source);
  check(localAssets.length <= 128 && localAssets.reduce((total, asset) => total + asset.bytes.length, 0) <= 100 * 1024 * 1024, 'Local asset upload exceeds the Studio revision limits.');
  return {snapshot, localAssets};
}

export function withUploads(snapshot, uploaded) {
  return {...snapshot, assets: [...(snapshot.assets ?? []), ...uploaded]};
}

export async function importPreparedWidget({snapshot, localAssets}, {origin, accessOut, createKey, signal}) {
  await checkSampleMedia(origin, snapshot, {signal});
  const result = await api(origin, '/api/v1/projects', {method: 'POST', body: snapshot, headers: createKey ? {'X-Studio-Key': createKey} : {}, signal});
  const created = expect(result, [201], 'Project creation');
  check(ID.test(created.projectId) && ID.test(created.revisionId) && typeof created.token === 'string' && /^[a-zA-Z0-9_-]{24,256}$/.test(created.token) && created.editorUrl === `/p/${created.projectId}#key=${created.token}`, 'Project creation returned an invalid access contract.');
  const access = {
    schemaVersion: 1, purpose: ACCESS_PURPOSE, origin, projectId: created.projectId,
    token: created.token, editorUrl: created.editorUrl, createdAt: new Date().toISOString()
  };
  const accessFile = await writePrivate(accessOut ?? join(defaultAccessDir(), `access-${created.projectId}.json`), access);
  let status = created.status; let revisionId = created.revisionId; let diagnostics;
  try {
    if (localAssets.length) {
      const uploaded = [];
      for (const asset of localAssets) uploaded.push(await uploadLocalAsset(access, asset, signal));
      const current = await projectView(access, signal);
      const completed = expect(await api(origin, `/api/v1/projects/${created.projectId}`, {method: 'PUT', token: created.token, headers: {'If-Match': current.etag}, body: withUploads(snapshot, uploaded), signal}), [200], 'Asset-backed project replacement');
      status = completed.revision.status; revisionId = completed.revision.id; diagnostics = completed.revision.diagnostics;
    }
  } catch (error) {
    throw new Error(`Project ${created.projectId} was created and its private access was saved at ${accessFile}, but local asset finalization failed. ${error instanceof Error ? error.message : ''}`);
  }
  // A blocked revision is still a created project: show why, so it is fixed with pull/push instead of a new import.
  if (status === 'blocked' && !localAssets.length) diagnostics = (await projectView(access, signal).catch(() => undefined))?.revision?.diagnostics;
  const blocked = status === 'blocked' && Array.isArray(diagnostics) ? {diagnostics} : {};
  return {status, projectId: created.projectId, revisionId, accessFile, uploadedAssets: localAssets.length, editorAvailable: true, ...blocked};
}

async function writeCatalog(flags) {
  const out = resolve(required(flags, '--out'));
  await requireAbsent(out, 'Catalog output');
  const config = await configCatalog(required(flags, '--config'), flags['--recipes'] ? {recipes: recipeIds(flags['--recipes'])} : {});
  await mkdir(dirname(out), {recursive: true});
  await writeFile(out, JSON.stringify(config.catalog, null, 2) + '\n', {flag: 'wx'});
  const counts = Object.fromEntries(['themes', 'fixtures', 'scenes', 'scenarios', 'recipes', 'assets'].map(kind => [kind, config.catalog[kind].length]));
  console.log(JSON.stringify({status: 'written', catalog: out, widgetRoot: config.widgetRoot, counts}));
}

async function uploadLocalAsset(access, asset, signal) {
  const reservation = expect(await api(access.origin, `/api/v1/projects/${access.projectId}/uploads`, {method: 'POST', token: access.token, body: {bytes: asset.bytes.length, contentType: asset.contentType}, signal}), [201], `Upload reservation for ${asset.path}`);
  check(ID.test(reservation.uploadId) && typeof reservation.url === 'string' && typeof reservation.method === 'string' && reservation.headers && typeof reservation.headers === 'object', 'Upload reservation returned an invalid contract.');
  const target = new URL(reservation.url, access.origin);
  const headers = {};
  for (const [name, value] of Object.entries(reservation.headers)) {
    check(typeof value === 'string' && name.toLowerCase() !== 'authorization', 'Upload reservation headers are invalid.');
    headers[name] = value;
  }
  if (reservation.requiresAuthorization) {
    check(target.origin === access.origin && target.pathname.startsWith(`/api/v1/projects/${access.projectId}/uploads/`), 'Authorized upload target escaped the Studio origin.');
    headers.Authorization = `Bearer ${access.token}`;
  } else check(target.protocol === 'https:' && !target.username && !target.password, 'Direct upload target must be an HTTPS URL without credentials.');
  const response = await fetch(target, {method: reservation.method, redirect: 'error', signal: requestSignal(signal), headers, body: asset.bytes});
  await response.body?.cancel().catch(() => {});
  check([200, 201, 204].includes(response.status), `Upload for ${asset.path} failed with HTTP ${response.status}.`);
  return {path: asset.path, contentType: asset.contentType, uploadId: reservation.uploadId};
}

async function projectView(access, signal) {
  return expect(await api(access.origin, `/api/v1/projects/${access.projectId}`, {token: access.token, signal}), [200], 'Project read');
}

async function status(flags) {
  const access = await readPrivate(required(flags, '--access'));
  const view = await projectView(access);
  console.log(JSON.stringify({
    project: view.project,
    revision: {id: view.revision.id, status: view.revision.status, diagnostics: view.revision.diagnostics, warnings: view.revision.prepared?.warnings ?? []},
    revisions: view.revisions,
    jobs: view.jobs.map(job => ({id: job.id, revisionId: job.revisionId, kind: job.kind, selection: job.selection, status: job.status, progress: job.progress, error: job.error, artifacts: job.artifacts.map(({id, name, contentType, bytes, sha256}) => ({id, name, contentType, bytes, sha256}))}))
  }, null, 2));
}

async function pull(flags) {
  const access = await readPrivate(required(flags, '--access'));
  const view = await projectView(access);
  const draftFile = await writePrivate(required(flags, '--draft-out'), {
    schemaVersion: 1, purpose: 'se-widget-studio-draft', origin: access.origin, projectId: access.projectId,
    revisionId: view.revision.id, etag: view.etag, snapshot: view.revision.snapshot
  });
  console.log(JSON.stringify({status: view.revision.status, projectId: access.projectId, revisionId: view.revision.id, draftFile}));
}

async function push(flags) {
  const access = await readPrivate(required(flags, '--access'));
  const draftPath = resolve(required(flags, '--draft'));
  const info = await lstat(draftPath);
  check(info.isFile() && !info.isSymbolicLink() && info.size <= JSON_LIMIT, 'Draft must be a bounded regular JSON file.');
  const draft = JSON.parse(await readFile(draftPath, 'utf8'));
  check(draft.schemaVersion === 1 && draft.purpose === 'se-widget-studio-draft', 'Draft has an unsupported format.');
  check(draft.origin === access.origin && draft.projectId === access.projectId && ID.test(draft.revisionId), 'Draft belongs to a different project or origin.');
  check(typeof draft.etag === 'string' && draft.etag.length > 0 && draft.snapshot && typeof draft.snapshot === 'object', 'Draft is missing its snapshot or concurrency metadata.');
  await checkSampleMedia(access.origin, draft.snapshot, {action: 'pushed'});
  const result = await api(access.origin, `/api/v1/projects/${access.projectId}`, {method: 'PUT', token: access.token, headers: {'If-Match': draft.etag}, body: draft.snapshot});
  if (result.status === 409) fail('Push conflict (HTTP 409). Pull a fresh draft and reconcile instead of overwriting the newer revision.');
  const view = expect(result, [200], 'Project replacement');
  console.log(JSON.stringify({status: view.revision.status, projectId: access.projectId, revisionId: view.revision.id, diagnostics: view.revision.diagnostics}));
}

async function openEditor(flags) {
  const access = await readPrivate(required(flags, '--access'), {purposes: [ACCESS_PURPOSE, VERIFICATION_PURPOSE]});
  const url = new URL(access.editorUrl, access.origin);
  check(url.origin === access.origin && url.pathname === `/p/${access.projectId}` && url.hash.startsWith('#key='), 'Editor URL is invalid.');
  let command; let args;
  if (platform() === 'darwin') {command = 'open'; args = [url.href];}
  else if (platform() === 'win32') {command = 'cmd'; args = ['/c', 'start', '', url.href];}
  else {command = 'xdg-open'; args = [url.href];}
  const child = spawn(command, args, {detached: true, stdio: 'ignore'});
  await new Promise((done, reject) => {child.once('spawn', done); child.once('error', reject);});
  child.unref();
  console.log(JSON.stringify({status: 'opened', projectId: access.projectId}));
}

async function ensureOutputAbsent(path) {
  const target = resolve(path);
  try {await lstat(target); fail('Output directory already exists. Select a new directory; nothing was overwritten.');}
  catch (error) {if (error?.code !== 'ENOENT') throw error;}
  await mkdir(dirname(target), {recursive: true});
  return target;
}

async function downloadArtifact(access, artifact) {
  check(typeof artifact.id === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(artifact.id), 'Artifact ID is invalid.');
  check(Number.isSafeInteger(artifact.bytes) && artifact.bytes > 0 && artifact.bytes <= originLimits(access.origin).artifact && /^[a-f0-9]{64}$/.test(artifact.sha256), 'Artifact metadata is invalid.');
  let response = await studioFetch(new URL(`/api/studio/projects/${access.projectId}/artifacts/${artifact.id}`, access.origin), {redirect: 'manual', signal: AbortSignal.timeout(60_000), headers: {Authorization: `Bearer ${access.token}`}});
  if (response.status === 307) {
    const destination = new URL(response.headers.get('location') ?? '');
    check(destination.protocol === 'https:' && !destination.username && !destination.password, 'Signed artifact URL must use HTTPS without URL credentials.');
    response = await fetch(destination, {redirect: 'error', signal: AbortSignal.timeout(60_000)});
  }
  check(response.status === 200, `Artifact download failed with HTTP ${response.status}.`);
  const bytes = await boundedBody(response, artifact.bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  check(bytes.length === artifact.bytes && sha256 === artifact.sha256, 'Artifact byte count or SHA-256 did not match its metadata.');
  return {bytes, sha256};
}

/** An artifact's path inside its job, as the server checked it: relative, `/`-separated, no empty, `.` or `..` part. */
export function artifactName(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.startsWith('/') && !value.includes('\\') && !/[\u0000-\u001f\u007f]/.test(value) && !value.split('/').some(part => !part || part.startsWith('.')), 'The job returned an artifact with an unsafe path; nothing more was downloaded.');
  return value;
}

/** The `fonts.issues` of a render manifest or test report, so a font warning is not left unread in the files. */
export function fontIssues(name, bytes) {
  if (!/(?:^|[/\\])(?:manifest|test-report)\.json$/.test(String(name))) return [];
  try {
    const issues = JSON.parse(Buffer.from(bytes).toString('utf8'))?.fonts?.issues;
    return Array.isArray(issues) ? issues.filter(issue => typeof issue === 'string') : [];
  } catch {return [];}
}

/** The smoke check and scenarios a test report records as not passed, each with its ID and errors. */
function failedChecks(name, bytes) {
  if (!/(?:^|[/\\])test-report\.json$/.test(String(name))) return [];
  let report;
  try {report = JSON.parse(Buffer.from(bytes).toString('utf8'));} catch {return [];}
  const checks = [report?.smoke, ...(Array.isArray(report?.scenarios) ? report.scenarios : [])];
  return checks.filter(item => item && typeof item === 'object' && item.status !== 'passed')
    .map(item => ({id: String(item.id), errors: Array.isArray(item.errors) ? item.errors.filter(error => typeof error === 'string') : []}));
}

/** The engine builds the machine check may come from, in order: the one next to this client, then the live checkout's. */
export function engineBuilds({engineDist = ENGINE_DIST, liveSkill = LIVE_SKILL} = {}) {
  let live;
  try {live = resolve(realpathSync(liveSkill), '../../dist');} catch {live = undefined;}
  return [...new Set([engineDist, live].filter(Boolean))];
}

/**
 * Before a job on a local Studio, waits while the machine check every repo shares says to wait (another session's
 * render or held render slot, the game, memory, swap, disk), up to 4 hours like the local CLI, and prints why. The
 * job's own worker waits 30 minutes at most, inside its two-hour life, so a long wait belongs here, before the job
 * exists. While the slot or its queue is the reason, it waits in that queue with a product ticket, "vez:
 * se-widget-studio.job", which a chain that holds the slot step by step and cedes its turn (hold --ceder) lets go
 * first between two of its steps, and submits at its turn: the chain leaves the free slot to the job's worker for
 * 30 s (#15). It never takes the render slot: the job takes it, or runs under the hold of a Studio started with
 * RENDER_SLOT_HELD=<hold pid>, which this command then needs too, or the check counts that hold as another
 * session's. A remote Studio renders on another machine. A client without the engine build next to it (a new
 * worktree, a copied skill) asks through the live checkout's, the real path of the global skill's link; with neither,
 * or on a machine without the check, it submits at once and leaves the render slot to the job, saying so on stderr
 * when no build was found. A build older than the queue ignores it and polls. Each time the wait asks the machine
 * check, the first time included, it first asks the Studio (`listens`), so a Studio that is not running ends it at
 * once with "No Studio is running": on 2026-11-25 a run waited 52 min for the disk and only then found no Studio
 * (#58). While the wait runs, it also asks the Studio every 20 s (SE_WIDGET_STUDIO_MACHINE_POLL_MS for the tests, the
 * time between two checks too), and a refused connection ends the wait with the same error: in the render slot queue
 * the check, and so the Studio, is asked only at the turn, which on 2026-11-26 came an hour later (#60). The ticket
 * leaves the queue with the wait.
 */
export async function waitBeforeSubmitting(origin, {engineDist = ENGINE_DIST, liveSkill = LIVE_SKILL, startedAt, waitLimitMs, onReady, check, signal, listens = origin => studioReady(origin, signal)} = {}) {
  signal?.throwIfAborted();
  if (!isLoopback(origin)) return;
  const builds = engineBuilds({engineDist, liveSkill});
  let machine;
  for (const build of builds) {
    try {machine = await import(pathToFileURL(resolve(build, 'shared/machine-check.js')).href); break;} catch {/* the next build */}
  }
  if (!machine) {process.stderr.write(`[se-widget-studio] machine check skipped: no engine build at ${builds.join(' or ')}\n`); return;}
  const pollMs = machinePollMs();
  const say = message => message.replace(/^Waiting for the machine\b/, 'Waiting for the machine before submitting').replace(/^(The machine is free.*); rendering\.$/, '$1; submitting the job.');
  const verdict = check ?? machine.machineVerdict;
  const stopped = new Error(notRunning(origin));
  const watcher = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, watcher.signal]) : watcher.signal;
  const asked = async () => {
    if (!(await listens(origin))) throw stopped;
    waitSignal.throwIfAborted();
    return verdict();
  };
  // A stopped Studio or a failed worker lookup ends the wait, as in `asked`. A build older than #60 ignores the signal.
  let watching = true; let timer;
  const watch = () => {timer = setTimeout(async () => {
    let listening;
    try {listening = await listens(origin);} catch (error) {if (watching) watcher.abort(error); return;}
    if (!watching) return;
    if (listening) watch(); else watcher.abort(stopped);
  }, pollMs);};
  watch();
  try {
    await machine.waitForMachine({queue: 'se-widget-studio.job', keepTurn: true, startedAt, waitLimitMs, onReady, check: asked, pollMs, signal: waitSignal, log: message => process.stderr.write(`[se-widget-studio] ${say(message)}\n`)});
  } catch (error) {
    signal?.throwIfAborted();
    if (error === stopped) throw error;
    fail([error instanceof Error ? error.message : String(error), error?.hint, 'No job was submitted.'].filter(Boolean).join(' '));
  } finally {
    watching = false; clearTimeout(timer);
  }
}

function machinePollMs() {
  const given = Number(process.env.SE_WIDGET_STUDIO_MACHINE_POLL_MS);
  return Number.isSafeInteger(given) && given >= 50 && given <= 20_000 ? given : 20_000;
}

// Hold only until the first worker joins, or briefly if it fails before reaching the queue.
// The inherited arrival still orders the worker if startup takes longer.
async function waitForWorker(command, deadline, signal) {
  const until = Math.min(deadline, Date.now() + 30_000);
  for (const build of engineBuilds({engineDist: ENGINE_DIST, liveSkill: LIVE_SKILL})) {
    let slot;
    try {slot = await import(pathToFileURL(resolve(build, 'shared/render-slot.js')).href);} catch {continue;}
    if (!slot.renderSlotQueue || !slot.renderSlotHolder) continue;
    while (Date.now() < until) {
      if (slot.renderSlotQueue().some(ticket => ticket.command === command) || slot.renderSlotHolder()?.owner?.command === command) return;
      await sleep(200, undefined, {signal});
    }
    return;
  }
}

// The server arbitrates the race at POST. Only an explicit refusal is safe to retry.
async function submitJob(access, body, signal) {
  const {origin, projectId, token} = access;
  const path = `/api/studio/projects/${projectId}/jobs`;
  const post = headers => api(origin, path, {method: 'POST', token, body, headers, signal});
  if (!isLoopback(origin)) return post({});
  const deadline = Date.now() + 4 * 60 * 60_000;
  let startedAt;
  while (Date.now() < deadline) {
    if (!(await studioReady(origin, signal))) fail(notRunning(origin));
    const {running, activeJobs} = await countActiveJobs(origin, signal);
    if (!running) fail(notRunning(origin));
    if (activeJobs > 0) {
      const jobs = expect(await api(origin, path + '?active=1', {token, signal}), [200], 'Project jobs');
      // Older local builds ignore the filter and return the full job list.
      const count = Array.isArray(jobs) ? jobs.filter(job => job.status === 'queued' || job.status === 'running').length : jobs?.activeJobs;
      check(Number.isSafeInteger(count) && count >= 0, 'Invalid project job count.');
      check(count === 0, 'This project already has an active job (HTTP 409).');
    }
    if (activeJobs < 2) {
      startedAt ??= Date.now();
      // Keep the live ticket across POST. A second product could otherwise take the free
      // slot before the worker even starts. Older engines call no hook. Submit only once.
      let pending;
      const submit = () => pending ??= post({'X-Studio-Queue-Since': String(startedAt)});
      const onReady = async () => {
        const result = await submit();
        if (result.status !== 202 || !['queued', 'running'].includes(result.data?.status)) return;
        const command = `studio ${body.kind} job ${result.data.id} pass 1`;
        await waitForWorker(command, deadline, signal);
      };
      try {
        await waitBeforeSubmitting(access.origin, {startedAt, waitLimitMs: deadline - startedAt, onReady, signal});
      } catch (error) {
        // A submitted job can outlive the ticket or the Studio probe. Report its actual response.
        if (!pending) throw error;
      }
      if (!pending && Date.now() >= deadline) break;
      const result = await submit();
      if (result.status !== 429) return result;
    }
    process.stderr.write('[se-widget-studio] Waiting for a free job on the local Studio.\n');
    await sleep(Math.min(machinePollMs(), Math.max(0, deadline - Date.now())), undefined, {signal});
  }
  fail('Gave up after 4 hours waiting to submit a local job.');
}

export function validateJobSelection(kind, selection) {
  check(['test', 'render'].includes(kind), '--kind must be test or render.');
  check(typeof selection === 'string' && SELECTION.test(selection), '--selection must be all, a catalog ID, scene:<id>, or video:<id>.');
}

export async function runJob(flags, {signal} = {}) {
  const access = await readPrivate(required(flags, '--access'));
  const kind = required(flags, '--kind'); const selection = required(flags, '--selection');
  validateJobSelection(kind, selection);
  const output = await ensureOutputAbsent(required(flags, '--output-dir'));
  const created = expect(await submitJob(access, {kind, selection}, signal), [202], 'Job submission');
  check(ID.test(created.id), 'Job submission returned an invalid ID.');
  const job = await pollUntilEnded(access, flags['--access'], created, signal);
  signal?.throwIfAborted();
  await saveJob(access, flags['--access'], job, {kind, selection, output});
}

const ENDED = ['completed', 'failed', 'cancelled'];
const SELECTION = /^(?:[a-zA-Z0-9_-]{1,100}|(?:scene|video):[a-zA-Z0-9_-]{1,100})$/;
// Failed polls in a row that `run` asks again after; the next one ends it, naming the job.
const POLL_RETRIES = 5;

/**
 * The time between two polls of a job: 5 s, or SE_WIDGET_STUDIO_JOB_POLL_MS (a whole number from 50 to 5000) for the
 * tests.
 */
function jobPollMs() {
  const value = Number(process.env.SE_WIDGET_STUDIO_JOB_POLL_MS);
  return Number.isSafeInteger(value) && value >= 50 && value <= 5000 ? value : 5000;
}

/**
 * Polls a submitted job until it ends, within the job's deadline, printing each new progress. A poll that loses the
 * connection (refused, reset, closed, or out of time) is asked again after the normal interval, up to 5 in a row, a
 * poll that answers starting the count again; the 6th names the job and how to check and download it, since it was
 * submitted and may still run: on 2026-11-25 one reset poll ended a run as "No Studio is running" and lost a
 * completed 10-minute render (#59). An HTTP answer that is not the job still ends the run at once.
 */
async function pollUntilEnded(access, accessPath, created, signal) {
  let job = created; let lastProgress = ''; let lost = 0;
  const {jobMs} = originLimits(access.origin);
  const deadline = Math.min(Date.now() + jobMs, Date.parse(job.createdAt) + jobMs);
  check(Number.isFinite(deadline), 'Job creation time is invalid.');
  const pollMs = jobPollMs();
  while (!ENDED.includes(job.status)) {
    if (job.progress !== lastProgress) {process.stderr.write(`[se-widget-studio] ${job.status}: ${job.progress}\n`); lastProgress = job.progress;}
    check(Date.now() < deadline, 'Polling reached the job deadline. Use status before deciding whether to submit another job.');
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), undefined, {signal});
    // The job's own route reads one record; the job list reads every job the project ever ran.
    let polled;
    try {polled = await api(access.origin, `/api/studio/projects/${access.projectId}/jobs/${created.id}`, {token: access.token, signal});} catch (error) {
      const code = connectionError(error);
      if (!code) throw error;
      lost += 1;
      if (lost > POLL_RETRIES) fail(`The Studio at ${access.origin} stopped answering while job ${created.id} ran (${code}, ${lost} polls in a row). The job was submitted and may still be running: check it with \`status --access ${accessPath}\`, and once it is completed download it with \`download --job ${created.id} --access ${accessPath} --output-dir <new-dir>\` instead of submitting it again.`);
      process.stderr.write(`[se-widget-studio] The poll of job ${created.id} failed (${code}); asking again in ${pollMs / 1000} s (${lost}/${POLL_RETRIES}).\n`);
      continue;
    }
    lost = 0; // the Studio answered
    check(polled.status !== 404, 'Accepted job disappeared from the project.');
    job = expect(polled, [200], 'Job poll');
    check(job?.id === created.id, 'Job poll returned a different job.');
  }
  return job;
}

/**
 * Downloads every artifact of a job that ended into `output`, a directory that does not exist yet, checks each one's
 * bytes and SHA-256, writes job.json, and prints the summary; `run` and `download` share it. A failed test still
 * publishes its report, which names the failing check, so it is downloaded too and then fails with its checks. A
 * connection lost during the downloads is not asked again: it names the job and `download --job` into a new
 * directory, since `output` may hold part of the files.
 */
async function saveJob(access, accessPath, job, {kind, selection, output}) {
  const failedTest = kind === 'test' && job.status === 'failed' && job.artifacts.length > 0;
  check(job.status === 'completed' || failedTest, `Job ended with ${job.status}. ${job.error ?? ''}`);
  await mkdir(output, {recursive: false, mode: 0o700});
  const artifacts = [];
  const fonts = new Set();
  const failures = [];
  for (const [index, artifact] of job.artifacts.entries()) {
    const name = artifactName(artifact.name);
    let downloaded;
    try {downloaded = await downloadArtifact(access, artifact);} catch (error) {
      const code = connectionError(error);
      if (code) fail(`The Studio at ${access.origin} stopped answering while the artifacts of job ${job.id} downloaded (${code}). The job is ${job.status}: download it with \`download --job ${job.id} --access ${accessPath} --output-dir <new-dir>\` into a new directory, since ${output} may hold part of its files.`);
      throw error;
    }
    const safe = basename(name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'artifact';
    const file = `${String(index).padStart(3, '0')}-${safe}`;
    await writeFile(resolve(output, file), downloaded.bytes, {flag: 'wx', mode: 0o600});
    // `name` is the path the job wrote, as a render manifest names its files: `review` matches them by it.
    artifacts.push({id: artifact.id, name, file, contentType: artifact.contentType, bytes: downloaded.bytes.length, sha256: downloaded.sha256});
    for (const issue of fontIssues(artifact.name, downloaded.bytes)) fonts.add(issue);
    failures.push(...failedChecks(artifact.name, downloaded.bytes));
  }
  const fontSummary = fonts.size ? {fontIssues: [...fonts]} : {};
  if (fonts.size) process.stderr.write(`[se-widget-studio] Google Fonts issues: ${[...fonts].join(' | ')}\n`);
  const report = {schemaVersion: 1, origin: access.origin, projectId: access.projectId, jobId: job.id, revisionId: job.revisionId, kind, selection, status: job.status, artifacts, ...fontSummary};
  await writeFile(resolve(output, 'job.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  console.log(JSON.stringify({status: job.status, projectId: access.projectId, jobId: job.id, output, artifacts, ...fontSummary}));
  if (!failedTest) return;
  for (const {id, errors} of failures) process.stderr.write(`[se-widget-studio] Failed check ${id}: ${errors.join(' | ') || 'no error recorded'}\n`);
  fail(`Job ended with failed. ${job.error ?? ''} The report was downloaded to ${output}.`);
}

/**
 * Downloads a job that ended, by its ID, into a new directory, with the same checks, files, and job.json as `run`, its
 * kind and selection taken from the job record: what a `run` that lost the Studio after submitting would have
 * downloaded. One read of the job, no machine wait (it renders nothing); a job still queued or running is refused
 * before the output directory exists.
 */
async function downloadJob(flags) {
  const accessPath = required(flags, '--access');
  const access = await readPrivate(accessPath);
  const id = required(flags, '--job');
  check(ID.test(id), '--job must be a job ID.');
  const output = await ensureOutputAbsent(required(flags, '--output-dir'));
  const read = await api(access.origin, `/api/studio/projects/${access.projectId}/jobs/${id}`, {token: access.token});
  check(read.status !== 404, `Job ${id} is not in this project.`);
  const job = expect(read, [200], 'Job read');
  check(job?.id === id, 'Job read returned a different job.');
  check(ENDED.includes(job.status), `Job ${id} is ${job.status} (${job.progress}). Nothing was downloaded: check it with \`status --access ${accessPath}\` and download it once it is completed.`);
  check(['test', 'render'].includes(job.kind), 'The job record has an invalid kind.');
  check(typeof job.selection === 'string' && SELECTION.test(job.selection), 'The job record has an invalid selection.');
  await saveJob(access, accessPath, job, {kind: job.kind, selection: job.selection, output});
}

/**
 * How many jobs of every project the Studio runs or holds. A local job runs inside the server process, so a session
 * stops the local Studio it started only at 0, and only through `stop`, which asks this count itself. A Studio that is
 * not running reports itself as such, never as an error that asks to start it.
 */
async function countActiveJobs(origin, signal) {
  let response;
  try {response = await fetch(new URL('/api/v1/active-jobs', origin), {redirect: 'manual', signal: requestSignal(signal)});} catch (error) {
    const code = error?.cause?.code ?? error?.code;
    if (isLoopback(origin) && code === 'ECONNREFUSED') return {running: false, activeJobs: 0};
    throw error;
  }
  const bytes = await boundedBody(response, JSON_LIMIT);
  if (response.status === 404) fail(`The Studio at ${origin} does not report its active jobs (GET /api/v1/active-jobs returned HTTP 404): it runs a build from before that route. Leave it running: a job of another session may be running in it.`);
  check(response.status === 200, `The Studio at ${origin} could not count its active jobs (HTTP ${response.status}).`);
  let data;
  try {data = JSON.parse(bytes.toString('utf8'));} catch {fail(`The Studio at ${origin} returned an invalid active job count.`);}
  check(data?.schemaVersion === 1 && Number.isSafeInteger(data.activeJobs) && data.activeJobs >= 0, `The Studio at ${origin} returned an invalid active job count.`);
  return {running: true, activeJobs: data.activeJobs};
}

async function activeJobs(flags) {
  const origin = normalizeOrigin(flags['--origin'] ?? process.env.SE_WIDGET_STUDIO_URL ?? DEFAULT_ORIGIN);
  console.log(JSON.stringify({origin, ...(await countActiveJobs(origin))}));
}

const runFile = promisify(execFile);
const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(path => existsSync(path)) ?? 'lsof';

/** Each running process's parent, from `ps`. */
async function processParents() {
  const {stdout} = await runFile('ps', ['-A', '-o', 'pid=,ppid='], {timeout: 30_000, maxBuffer: 16 * 1024 * 1024});
  const parents = new Map();
  for (const line of stdout.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(ppid)) parents.set(pid, ppid);
  }
  return parents;
}

/** A process and every descendant of it, the process first. */
function processTree(parents, root) {
  const tree = [root];
  for (let index = 0; index < tree.length; index++) {
    for (const [pid, ppid] of parents) if (ppid === tree[index] && !tree.includes(pid)) tree.push(pid);
  }
  return tree;
}

/** The processes that listen for TCP connections on the origin's port, from `lsof`, which exits with 1 for none. */
async function listeningPids(origin) {
  const url = new URL(origin);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  let stdout;
  try {({stdout} = await runFile(LSOF, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], {timeout: 30_000}));} catch (error) {
    if (error?.code === 1 && !error.stdout) return [];
    throw error;
  }
  return [...new Set(stdout.split('\n').filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1))))];
}

/** Whether a process exists, also one of another user, which refuses the signal. */
function processRuns(pid) {
  try {process.kill(pid, 0); return true;} catch (error) {return error?.code === 'EPERM';}
}

/**
 * How long `stop` waits for the Studio it signalled to stop answering and for its processes to end: 30 s, or
 * SE_WIDGET_STUDIO_STOP_MS (a whole number from 100 to 30000) for the tests.
 */
function stopWaitMs() {
  const given = Number(process.env.SE_WIDGET_STUDIO_STOP_MS);
  return Number.isSafeInteger(given) && given >= 100 && given <= 30_000 ? given : 30_000;
}

/**
 * Stops the local Studio this session started, whose `npm run serve` PID it recorded in --pid-file, only while that
 * Studio runs no job of any session: on 2026-11-30 a session ran `active` and `kill -TERM` in one shell command,
 * `active` counted one job, and another session's render died with the server (#67). Before any signal it refuses,
 * exiting with 1, when the recorded process does not run; when what listens at the origin is not that process or one
 * of its descendants (a PID file left by a server that already stopped, or a Studio another session started); and
 * when GET /api/v1/active-jobs does not answer 0, naming the count, or cannot be read. The count comes last, just
 * before the signal. Then SIGTERM goes to the recorded process and every descendant, listed before the first signal
 * (a child whose parent ends moves to launchd), and `stop` waits until /api/v1/version no longer answers and those
 * processes ended. It never sends SIGKILL.
 */
async function stopStudio(flags) {
  const origin = normalizeOrigin(flags['--origin'] ?? process.env.SE_WIDGET_STUDIO_URL ?? DEFAULT_ORIGIN);
  check(isLoopback(origin), `Stop stops only a local Studio, and ${origin} is not a loopback origin. Nothing was stopped.`);
  const pidFile = resolve(required(flags, '--pid-file'));
  const untouched = `Nothing was stopped: leave the Studio at ${origin} running and say so in your answer.`;
  let text;
  try {text = await readFile(pidFile, 'utf8');} catch (error) {fail(`Cannot read the PID file ${pidFile} (${error?.code ?? 'unreadable'}). ${untouched}`);}
  const pid = /^\s*[1-9]\d{0,9}\s*$/.test(text) ? Number(text.trim()) : 0;
  check(pid > 1 && pid <= 2 ** 31 - 1, `The PID file ${pidFile} does not hold one process ID. ${untouched}`);
  const parents = await processParents();
  check(parents.has(pid), `The process recorded in ${pidFile} (pid ${pid}) is not running: the Studio you started has stopped, and one at ${origin} is another session's. ${untouched}`);
  const tree = processTree(parents, pid);
  check(!tree.includes(process.pid), `The process recorded in ${pidFile} (pid ${pid}) is an ancestor of this command, not the Studio: record the PID that $! gives right after starting npm run serve in the background. ${untouched}`);
  let listeners;
  try {listeners = await listeningPids(origin);} catch (error) {fail(`Cannot tell which process listens at ${origin} (lsof: ${error?.code ?? (error instanceof Error ? error.message : error)}). ${untouched}`);}
  check(listeners.length > 0, `No process listens at ${origin}, while the process recorded in ${pidFile} (pid ${pid}) runs: it serves no Studio there, or it has not started listening yet. Nothing was stopped.`);
  const strangers = listeners.filter(listener => !tree.includes(listener));
  check(strangers.length === 0, `What listens at ${origin} (pid ${strangers.join(', ')}) is not the process recorded in ${pidFile} (pid ${pid}) or one of its children: another session started this Studio. ${untouched}`);
  let count;
  try {count = await countActiveJobs(origin);} catch (error) {
    fail(`Stop needs the Studio's active job count, which could not be read: ${connectionError(error) ?? (error instanceof Error ? error.message : String(error))} ${untouched}`);
  }
  check(count.running, `The Studio at ${origin} stopped answering before its active jobs could be counted. Nothing was stopped.`);
  const jobs = count.activeJobs;
  check(jobs === 0, `The Studio at ${origin} runs ${jobs} active job${jobs === 1 ? '' : 's'} of this or another session, and stopping it now would stop ${jobs === 1 ? 'that job' : 'them'} too. ${untouched}`);
  const signalled = [];
  for (const member of tree) {
    try {process.kill(member, 'SIGTERM'); signalled.push(member);} catch (error) {
      if (error?.code !== 'ESRCH') fail(`SIGTERM to pid ${member} failed (${error?.code}); it went to pid ${signalled.join(', ') || 'none'}. Tell the user.`);
    }
  }
  const waitMs = stopWaitMs(); const deadline = Date.now() + waitMs;
  for (;;) {
    const answers = await studioListens(origin, {timeoutMs: 2_000});
    const running = signalled.filter(processRuns);
    if (!answers && running.length === 0) break;
    if (Date.now() >= deadline) {
      const left = [answers && `the Studio at ${origin} still answers`, running.length > 0 && `pid ${running.join(', ')} still run${running.length === 1 ? 's' : ''}`].filter(Boolean).join(', and ');
      fail(`SIGTERM went to pid ${signalled.join(', ')}, and after ${waitMs / 1000} s ${left}. Nothing else was sent: tell the user.`);
    }
    await sleep(200);
  }
  console.log(JSON.stringify({origin, running: false, stopped: signalled}));
}

function help() {
  console.log(`SE Widget Studio client

Usage:
  studio-client.mjs import --widget-root <absolute-dir> [--name <name>] [--catalog <json>] [--origin <url>] [--access-out <private-json>]
  studio-client.mjs import --config <se-widget-studio.config.mjs> [--recipes <id,...>] [--name <name>] [--origin <url>] [--access-out <private-json>]
  studio-client.mjs catalog --config <se-widget-studio.config.mjs> [--recipes <id,...>] --out <new-json>
  studio-client.mjs projects [--dir <access-dir>]
  studio-client.mjs status --access <private-json>
  studio-client.mjs open-editor --access <private-json>
  studio-client.mjs pull --access <private-json> --draft-out <new-json>
  studio-client.mjs push --access <private-json> --draft <json>
  studio-client.mjs run --access <private-json> --kind <test|render> --selection <id|all|scene:id|video:id> --output-dir <new-dir>
  studio-client.mjs download --job <id> --access <private-json> --output-dir <new-dir>
  studio-client.mjs active [--origin <url>]
  studio-client.mjs stop --pid-file <file> [--origin <url>]

The default origin is ${DEFAULT_ORIGIN}, the local Studio that \`npm run serve\` starts in the Studio checkout.
Set SE_WIDGET_STUDIO_URL or pass --origin to select another Studio.
Creation reads STUDIO_CREATE_KEY from the environment when configured. Capabilities are never printed.
Projects lists the access files in ~/.se-widget-studio (or --dir) with each project's ID, origin, creation time, and
name, which it asks the project's Studio for; never print an access file itself, since its editorUrl carries the key.
Open-editor also accepts the access.private.json that scripts/verify-hosted.mjs writes; no other command does.
Import reads but never modifies production widget files. Pull/push use complete snapshots and optimistic concurrency.
--config reads a local Studio config with the engine of the Studio checkout this client belongs to, as the local CLI does:
catalog globs become arrays, the files the local Studio serves become private uploads, and /__sws/widget/<path> values
become <path>. A test image that copies a built-in sample becomes its sws-sample: reference instead of an upload, unless
the widget source references it. --recipes keeps only those recipes and the scenes, themes, and fixtures they use, and
leaves scenarios out.
Catalog writes that flattened catalog, the JSON that import --catalog takes, without contacting any Studio.
Import and push check sws-sample: references against the selected deployment before any change; a blocked import prints its diagnostics.
Run refuses an existing output directory or a busy local project, waits for local capacity and the machine (failing when
no Studio answers, before the wait or during it), polls one job, verifies artifact hashes, and never forwards bearer authorization to Blob.
A failed test still downloads its report, prints each failed check with its errors, and exits with 1.
Run asks again after a poll that loses the Studio, up to 5 in a row; after that it names the job instead of failing
as a Studio that is not running. Download fetches the artifacts of a job that ended into a new directory, with the
same checks and job.json as run, and refuses a job that has not ended.
Active prints how many jobs of every project the Studio runs, without a capability. A local job runs inside the server
process, whichever session submitted it.
Stop stops a local Studio you started, whose \`npm run serve\` PID you recorded in --pid-file, never kill: it refuses,
exiting with 1 and sending no signal, while the Studio runs a job of any session (naming the count), when the count
cannot be read, and when what listens at the origin is not that process or one of its children. Otherwise it sends
SIGTERM to that process and its children and waits up to 30 s until the Studio no longer answers.`);
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') return help();
  if (command === 'import') return importWidget(parseFlags(args, new Set(['--widget-root', '--name', '--catalog', '--config', '--recipes', '--origin', '--access-out'])));
  if (command === 'catalog') return writeCatalog(parseFlags(args, new Set(['--config', '--recipes', '--out'])));
  if (command === 'projects') return listProjects(parseFlags(args, new Set(['--dir'])));
  if (command === 'status') return status(parseFlags(args, new Set(['--access'])));
  if (command === 'open-editor') return openEditor(parseFlags(args, new Set(['--access'])));
  if (command === 'pull') return pull(parseFlags(args, new Set(['--access', '--draft-out'])));
  if (command === 'push') return push(parseFlags(args, new Set(['--access', '--draft'])));
  if (command === 'run') return runJob(parseFlags(args, new Set(['--access', '--kind', '--selection', '--output-dir'])));
  if (command === 'download') return downloadJob(parseFlags(args, new Set(['--job', '--access', '--output-dir'])));
  if (command === 'active') return activeJobs(parseFlags(args, new Set(['--origin'])));
  if (command === 'stop') return stopStudio(parseFlags(args, new Set(['--pid-file', '--origin'])));
  fail(`Unknown command ${command}. Run with --help.`);
}

// Node resolves symlinks for the ESM entry point, so import.meta.url is the real path while
// argv[1] keeps the linked path an installed skill is invoked through. Compare real paths.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch(error => {console.error(error instanceof Error ? error.message : 'Studio operation failed.'); process.exitCode = 1;});
}
