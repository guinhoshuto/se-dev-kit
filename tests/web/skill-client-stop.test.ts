import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile, spawn, type ChildProcess} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import {Socket} from 'node:net';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import '../../skills/se-widget-studio/scripts/studio-client.mjs';
import {temporaryDirectory} from './temporary';
import {typeOfService} from './type-of-service';

// `studio-client.mjs stop` (#67): on 2026-11-30 a session ran `active` and `kill -TERM` in one shell command, `active`
// counted one job, and another session's render died with the server. Each test starts a fake Studio as the local one
// runs: a parent standing for `npm run serve`, whose PID the session records, and a child that serves.

const exec = promisify(execFile);
const script = resolve('skills/se-widget-studio/scripts/studio-client.mjs');
const failure = (pattern: RegExp) => (error: {stderr?: string}) => {assert.match(error.stderr ?? '', pattern); return true;};

// The child: GET /api/v1/version answers; GET /api/v1/active-jobs counts one job ("one"), none ("zero" and
// "stubborn", which also ignores SIGTERM, and "last-answer", which ends after the first answer that follows it), or
// answers 503 ("broken").
const SERVER = `import {createServer} from 'node:http';
import {writeFileSync} from 'node:fs';
const [mode, info] = process.argv.slice(2);
if (mode === 'stubborn') process.on('SIGTERM', () => {});
let ending = false;
if (mode === 'last-answer') process.on('SIGTERM', () => {ending = true;});
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  if (ending) response.on('finish', () => process.exit(0));
  if (request.url === '/api/v1/version') return response.end('{}');
  if (request.url === '/api/v1/active-jobs' && mode !== 'broken') return response.end(JSON.stringify({schemaVersion: 1, activeJobs: mode === 'one' ? 1 : 0}));
  response.statusCode = 503; response.end('{}');
});
server.listen(0, '127.0.0.1', () => writeFileSync(info, JSON.stringify({pid: process.pid, port: server.address().port})));
`;
// The parent, as npm: it neither serves nor passes a signal on, so a child that gets none keeps serving.
const PARENT = `import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
spawn(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url)), ...process.argv.slice(2)], {stdio: 'ignore'});
setInterval(() => {}, 1 << 30);
`;

type Mode = 'one' | 'zero' | 'broken' | 'stubborn' | 'last-answer';
type Studio = {parent: ChildProcess; pids: number[]; origin: string; pidFile: string; folder: string};

const runs = (pid: number) => {try {process.kill(pid, 0); return true;} catch {return false;}};
const answers = async (origin: string) => {
  try {await (await fetch(new URL('/api/v1/version', origin), {signal: AbortSignal.timeout(5_000)})).text(); return true;} catch {return false;}
};

async function startStudio(mode: Mode): Promise<Studio> {
  const folder = await temporaryDirectory('sws-skill-stop-');
  await writeFile(join(folder, 'server.mjs'), SERVER);
  await writeFile(join(folder, 'npm.mjs'), PARENT);
  const info = join(folder, 'info.json');
  const parent = spawn(process.execPath, [join(folder, 'npm.mjs'), mode, info], {stdio: 'ignore'});
  const deadline = Date.now() + 30_000;
  for (;;) {
    const text = await readFile(info, 'utf8').catch(() => '');
    if (text) {
      const {pid, port} = JSON.parse(text) as {pid: number; port: number};
      const pidFile = join(folder, 'studio-server.pid');
      await writeFile(pidFile, `${parent.pid}\n`);
      return {parent, pids: [parent.pid!, pid], origin: `http://127.0.0.1:${port}`, pidFile, folder};
    }
    assert.ok(Date.now() < deadline, 'the fake Studio did not start within 30 s');
    await new Promise(done => setTimeout(done, 50));
  }
}

async function endStudio(studio: Studio) {
  const ended = studio.parent.exitCode !== null || studio.parent.signalCode !== null ? Promise.resolve() : new Promise(done => studio.parent.once('exit', done));
  for (const pid of studio.pids) {try {process.kill(pid, 'SIGKILL');} catch {/* already ended */}}
  await ended;
}

const stop = (pidFile: string, origin: string, env: Record<string, string> = {}) =>
  exec(process.execPath, [script, 'stop', '--pid-file', pidFile, '--origin', origin], {env: {...process.env, ...env}});

async function untouched(studio: Studio) {
  assert.deepEqual(studio.pids.map(runs), [true, true], 'stop sent a signal');
  assert.equal(await answers(studio.origin), true);
}

test('stop refuses while the Studio runs one active job, names the count, and sends no signal', async () => {
  const studio = await startStudio('one');
  try {
    await assert.rejects(stop(studio.pidFile, studio.origin), failure(/The Studio at http:\/\/127\.0\.0\.1:\d+ runs 1 active job of this or another session.*Nothing was stopped: leave the Studio .* running and say so in your answer\./));
    await untouched(studio);
  } finally {await endStudio(studio);}
});

test('stop refuses when the Studio\'s active job count cannot be read', async () => {
  const studio = await startStudio('broken');
  try {
    await assert.rejects(stop(studio.pidFile, studio.origin), failure(/active job count, which could not be read: The Studio at .* could not count its active jobs \(HTTP 503\)\. Nothing was stopped/));
    await untouched(studio);
  } finally {await endStudio(studio);}
});

test('stop sends SIGTERM to the recorded process and its children at zero active jobs and waits until the Studio no longer answers', async () => {
  const studio = await startStudio('zero');
  try {
    const {stdout} = await stop(studio.pidFile, studio.origin, {SE_WIDGET_STUDIO_STOP_MS: '15000'});
    assert.deepEqual(JSON.parse(stdout), {origin: studio.origin, running: false, stopped: studio.pids});
    assert.deepEqual(studio.pids.map(runs), [false, false]);
    assert.equal(await answers(studio.origin), false);
  } finally {await endStudio(studio);}
});

test('stop ends with its answer when setTypeOfService throws EINVAL on its requests, before and after SIGTERM', async () => {
  const studio = await startStudio('last-answer');
  try {
    const {env, failures} = await typeOfService(studio.folder, 'fails');
    const {stdout, stderr} = await stop(studio.pidFile, studio.origin, {...env, SE_WIDGET_STUDIO_STOP_MS: '15000'});
    assert.deepEqual(JSON.parse(stdout), {origin: studio.origin, running: false, stopped: studio.pids});
    assert.equal(stderr, '');
    // The job count, before any signal, and the version poll, after both.
    assert.deepEqual([...new Set(await failures())], [0, 2]);
  } finally {await endStudio(studio);}
});

test('stop works on a Node whose sockets have no setTypeOfService', async () => {
  const studio = await startStudio('last-answer');
  try {
    const {stdout} = await stop(studio.pidFile, studio.origin, {...(await typeOfService(studio.folder, 'absent')).env, SE_WIDGET_STUDIO_STOP_MS: '15000'});
    assert.deepEqual(JSON.parse(stdout), {origin: studio.origin, running: false, stopped: studio.pids});
  } finally {await endStudio(studio);}
});

test('the client drops only the system error of setTypeOfService, never a wrong argument', {skip: !('setTypeOfService' in Socket.prototype) && 'this Node has no setTypeOfService'}, () => {
  assert.throws(() => (new Socket() as Socket & {setTypeOfService(value: unknown): void}).setTypeOfService('high'), {code: 'ERR_INVALID_ARG_TYPE'});
});

test('stop refuses a PID file whose process does not run, is not the Studio\'s, or is an ancestor of the command', async () => {
  const studio = await startStudio('one');
  const other = await startStudio('zero');
  try {
    // Another session's Studio listens at the origin; the recorded process is a Studio of its own.
    await assert.rejects(stop(other.pidFile, studio.origin), failure(new RegExp(`What listens at ${studio.origin} \\(pid ${studio.pids[1]}\\) is not the process recorded in .* \\(pid ${other.pids[0]}\\) or one of its children: another session started this Studio\\. Nothing was stopped`)));
    await endStudio(other);
    await assert.rejects(stop(other.pidFile, studio.origin), failure(new RegExp(`The process recorded in .* \\(pid ${other.pids[0]}\\) is not running: the Studio you started has stopped`)));
    // This test's process, the command's parent, is also the fake Studio's ancestor: never the one to stop.
    await writeFile(other.pidFile, `${process.pid}`);
    await assert.rejects(stop(other.pidFile, studio.origin), failure(/is an ancestor of this command, not the Studio: record the PID that \$! gives/));
    await writeFile(other.pidFile, 'not a pid');
    await assert.rejects(stop(other.pidFile, studio.origin), failure(/does not hold one process ID\. Nothing was stopped/));
    await untouched(studio);
  } finally {await Promise.all([endStudio(studio), endStudio(other)]);}
});

test('stop fails, sending nothing more, when the Studio still answers after SIGTERM', async () => {
  const studio = await startStudio('stubborn');
  try {
    await assert.rejects(stop(studio.pidFile, studio.origin, {SE_WIDGET_STUDIO_STOP_MS: '500'}), failure(new RegExp(`SIGTERM went to pid ${studio.pids.join(', ')}, and after 0\\.5 s the Studio at ${studio.origin} still answers, and pid (?:${studio.pids[0]}, )?${studio.pids[1]} still runs?\\. Nothing else was sent`)));
    assert.equal(runs(studio.pids[1]), true);
  } finally {await endStudio(studio);}
});

test('the skill stops the local Studio only with studio-client.mjs stop and the PID it recorded at the start', async () => {
  const skill = await readFile('skills/se-widget-studio/SKILL.md', 'utf8');
  const workflow = await readFile('skills/se-widget-studio/references/studio-workflow.md', 'utf8');
  assert.match(skill, /Stop only a server you started, when the task ends, and only with `studio-client\.mjs stop --pid-file <file>`/);
  assert.match(workflow, /nohup npm run serve >> \.cache\/studio-server\.log 2>&1 &\n\s*echo \$! > "\$PID_FILE"/);
  assert.match(workflow, /node "\$SKILL_DIR\/scripts\/studio-client\.mjs" stop --pid-file "\$PID_FILE"/);
  for (const text of [skill, workflow]) assert.doesNotMatch(text, /only once `studio-client\.mjs active` prints|stop that process \(its PID/);
});
