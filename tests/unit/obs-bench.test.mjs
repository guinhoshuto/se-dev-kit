import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fingerprint, fixtureServer, setup, signal} from '../../skills/se-widget-studio/scripts/obs-bench.mjs';

function folder(t) {
  const home = mkdtempSync(join(tmpdir(), 'sws-test-obs-'));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  return home;
}

test('OBS isolation covers Foundation, the selected profile and the only active source', t => {
  const home = folder(t);
  const url = 'http://127.0.0.1:43000/local/';
  const env = setup(home, url, 7);
  assert.equal(env.HOME, home);
  assert.equal(env.CFFIXED_USER_HOME, home);
  const root = join(home, 'Library/Application Support/obs-studio');
  const read = path => readFileSync(join(root, path), 'utf8');
  for (const file of ['global.ini', 'user.ini']) {
    assert.match(read(file), /^Profile=StudioBench$/m);
    assert.match(read(file), /^SceneCollection=StudioBench$/m);
    assert.match(read(file), /^ServerEnabled=false$/m);
  }
  const profile = read('basic/profiles/StudioBench/basic.ini');
  assert.match(profile, /^RecTracks=1$/m);
  assert.ok(profile.includes('FilePath=' + join(home, 'record') + '\n'));
  const sceneFile = 'basic/scenes/StudioBench.json';
  const collection = JSON.parse(read(sceneFile));
  assert.deepEqual(collection.sources.map(s => s.id), ['browser_source', 'scene']);
  const [browser, scene] = collection.sources;
  assert.equal(browser.settings.url, url);
  assert.equal(browser.settings.reroute_audio, true);
  assert.equal(browser.mixers, 1);
  assert.equal(scene.settings.items[0].source_uuid, browser.uuid);
  assert.equal(collection.AuxAudioDevice1, null);
  assert.equal(collection['Desktop Audio'], null);
  const [controller] = collection.modules['scripts-tool'];
  assert.equal(controller.settings.home, home);
  assert.equal(controller.settings.duration, 7);
  assert.match(readFileSync(controller.path, 'utf8'), /OBS_FRONTEND_EVENT_FINISHED_LOADING/);
  const before = fingerprint(root);
  writeFileSync(join(root, sceneFile), '{}');
  assert.notEqual(fingerprint(root), before);
});

test('OBS fixture waits for recording and serves only selected local resources', async t => {
  const home = folder(t);
  writeFileSync(join(home, 'ok.js'), 'play()');
  writeFileSync(join(home, 'secret.ini'), 'private');
  symlinkSync('secret.ini', join(home, 'link.js'));
  const {server, base} = fixtureServer(home, 'fixture', home);
  t.after(() => {server.close(); server.closeAllConnections();});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + base;
  assert.match(await (await fetch(url)).text(), /location.reload/);
  writeFileSync(join(home, 'phase'), 'recording');
  const response = await fetch(url);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(await response.text(), /^fixture.*__paint/);
  assert.equal((await fetch(url + '__paint')).status, 204);
  assert.equal(readFileSync(join(home, 'served'), 'utf8'), '');
  writeFileSync(join(home, 'phase'), 'playing');
  assert.match(await (await fetch(url)).text(), /^fixture/);
  assert.equal(await (await fetch(url + 'ok.js')).text(), 'play()');
  for (const path of ['secret.ini', 'link.js', '../ok.js']) assert.equal((await fetch(url + path)).status, 404);
});

test('OBS analysis counts separate attacks and finds the first visible decoded frame', () => {
  const frames = Buffer.alloc(160 * 120 * 4, 23);
  const audio = new Int16Array(480 * 12).fill(327);
  assert.deepEqual(signal(audio, frames), {attackCount: 0, firstVisibleFrame: null});
  frames[160 * 120 * 3 - 1] = 24;
  audio[0] = -328;
  audio[480 * 5] = 700;
  audio[480 * 11] = 999;
  assert.deepEqual(signal(audio, frames), {attackCount: 2, firstVisibleFrame: 2});
});
