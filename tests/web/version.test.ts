// GET /api/v1/version: the deployed dist/build-info.json, which verify-hosted --wait-for polls.
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GET} from '../../app/api/v1/version/route';
import {deployedBuild} from '../../lib/build-info';

const version = () => GET(new Request('http://127.0.0.1:3000/api/v1/version'));

test('GET /api/v1/version answers the built dist/build-info.json, uncached and without a capability', async () => {
  const built = JSON.parse(await readFile('dist/build-info.json', 'utf8'));
  const response = await version();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {schemaVersion: 1, version: built.version, commit: built.commit, dirty: built.dirty, workerUserOk: true});
});

test('without dist/build-info.json the version route answers 503 instead of guessing', async t => {
  const cwd = process.cwd();
  const empty = await mkdtemp(join(tmpdir(), 'sws-version-'));
  process.chdir(empty);
  t.after(async () => {process.chdir(cwd); await rm(empty, {recursive: true, force: true});});
  assert.equal((await version()).status, 503);
});

test('the deployed build is read strictly: a short or missing commit, a non-boolean dirty or no version is refused', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'sws-version-'));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const file = join(folder, 'build-info.json');
  const commit = 'a'.repeat(40);
  await writeFile(file, JSON.stringify({version: '0.2.0', commit, dirty: false}));
  assert.deepEqual(await deployedBuild(file), {version: '0.2.0', commit, dirty: false});
  await writeFile(file, JSON.stringify({version: '0.2.0', commit: null, dirty: null}));
  assert.deepEqual(await deployedBuild(file), {version: '0.2.0', commit: null, dirty: null}, 'a build outside git names no commit');
  for (const bad of [{version: '0.2.0', commit: 'a'.repeat(39), dirty: false}, {version: '0.2.0', dirty: false}, {version: '0.2.0', commit, dirty: 'no'}, {commit, dirty: false}]) {
    await writeFile(file, JSON.stringify(bad));
    await assert.rejects(deployedBuild(file), /build-info\.json has/, JSON.stringify(bad));
  }
  await assert.rejects(deployedBuild(join(folder, 'missing.json')), /ENOENT/);
});

test('the local version probe reports either failed worker lookup without leaking details and skips hosted execution', async t => {
  const built = JSON.parse(await readFile('dist/build-info.json', 'utf8'));
  const expected = {schemaVersion: 1, version: built.version, commit: built.commit, dirty: built.dirty};
  const saved = process.env.STUDIO_EXECUTION;
  t.after(() => {if (saved === undefined) delete process.env.STUDIO_EXECUTION; else process.env.STUDIO_EXECUTION = saved;});
  const {execFile} = childProcess;
  let lookup = 'homedir';
  // Fail only in the fresh Node process, even though HOME is set and the server itself is healthy.
  const probe = t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    const fault = `require('node:os').${lookup} = () => { throw new Error('/private/identity'); };\n`;
    return execFile(file, ['-e', fault + args[1]], options, callback);
  });
  for (lookup of ['homedir', 'userInfo']) {
    const response = await version();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {...expected, workerUserOk: false}, lookup);
  }
  process.env.STUDIO_EXECUTION = 'vercel';
  assert.deepEqual(await (await version()).json(), expected);
  assert.equal(probe.mock.callCount(), 2);
  for (const {arguments: [file, , options]} of probe.mock.calls) {
    assert.equal(file, process.execPath);
    assert.equal(options.env.STUDIO_EXECUTION, 'local');
    assert.equal(options.env.HOME, process.env.HOME);
    assert.equal(options.timeout, 3000);
  }
});
