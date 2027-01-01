#!/usr/bin/env node
import {execFileSync, spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {copyFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {homedir, tmpdir} from 'node:os';
import {dirname, extname, join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {engineBuilds} from './studio-client.mjs';

const OBS = '/Applications/OBS.app/Contents/MacOS/OBS';
const support = 'Library/Application Support';
const config = home => join(home, support, 'obs-studio');
const name = 'StudioBench';
const controller = fileURLToPath(new URL('obs-bench.lua', import.meta.url));
const phase = home => existsSync(join(home, 'phase')) ? readFileSync(join(home, 'phase'), 'utf8') : 'loading';

export function fingerprint(root) {
  const hash = createHash('sha256');
  function visit(dir) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && /\.(ini|json|bak)$/i.test(file)) hash.update(file).update(readFileSync(file));
    }
  }
  for (const file of ['global.ini', 'user.ini', 'plugin_config/obs-websocket/config.json']) {
    const path = join(root, file);
    if (existsSync(path)) hash.update(file).update(readFileSync(path));
  }
  visit(join(root, 'basic'));
  return hash.digest('hex');
}

export function videoSettings({width = 640, height = 480, fps = 30} = {}) {
  const values = {width: Number(width), height: Number(height), fps: Number(fps)};
  for (const [key, limit] of Object.entries({width: 1920, height: 1080, fps: 60})) {
    const size = key !== 'fps';
    const n = values[key];
    if (!Number.isInteger(n) || n < (size ? 32 : 1) || n > limit || (size && n % 2)) {
      throw new Error('Invalid ' + key + (size ? ': expected an even dimension from 32 to ' : ': expected 1 to ') + limit);
    }
  }
  return values;
}

export function setup(home, url, duration, video) {
  const {width, height, fps} = videoSettings(video);
  const root = config(home);
  const save = (path, value) => {
    const file = join(root, path);
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), {flag: 'wx'});
  };
  mkdirSync(join(home, 'record'));
  for (const ini of ['user.ini', 'global.ini']) save(ini, `[General]
FirstRun=false
Pre19Defaults=false
MacOSPermissionsDialogLastShown=1
[Basic]
Profile=${name}
ProfileDir=${name}
SceneCollection=${name}
SceneCollectionFile=${name}
[OBSWebSocket]
FirstLoad=false
ServerEnabled=false
`);
  save('plugin_config/obs-websocket/config.json', {first_load: false, server_enabled: false});
  save(`basic/profiles/${name}/basic.ini`, `[General]
Name=${name}
[Video]
BaseCX=${width}
BaseCY=${height}
OutputCX=${width}
OutputCY=${height}
FPSType=1
FPSInt=${fps}
[Audio]
SampleRate=48000
ChannelSetup=Stereo
[Output]
Mode=Simple
[SimpleOutput]
FilePath=${join(home, 'record')}
RecFormat2=mkv
RecEncoder=x264
RecQuality=Small
RecAudioEncoder=aac
RecTracks=1
`);
  const source = (id, title, settings) => ({
    id, versioned_id: id, name: title, uuid: randomUUID(), enabled: true, muted: false, mixers: 1, volume: 1, settings,
  });
  const browser = source('browser_source', 'Fixture', {
    url, width, height, fps, fps_custom: true, css: '', reroute_audio: true,
  });
  const scene = source('scene', name, {id_counter: 1, items: [{
    name: browser.name, source_uuid: browser.uuid, id: 1, visible: true, pos: {x: 0, y: 0}, scale: {x: 1, y: 1}, align: 5,
  }]});
  save(`basic/scenes/${name}.json`, {
    name, current_scene: name, current_scene_uuid: scene.uuid, current_program_scene: name, current_program_scene_uuid: scene.uuid,
    scene_order: [{name, uuid: scene.uuid}], sources: [browser, scene], groups: [],
    'Desktop Audio': null, 'Desktop Audio 2': null, AuxAudioDevice1: null, AuxAudioDevice2: null,
    modules: {'scripts-tool': [{path: controller, settings: {home, name, duration}}]},
  });
  return {...process.env, HOME: home, CFFIXED_USER_HOME: home};
}

export function signal(samples, frames) {
  // 10 ms windows at 48 kHz. Ignore short dips around zero crossings.
  let attackCount = 0, quiet = 5;
  for (let i = 0; i < samples.length; i += 480) {
    if (samples.subarray(i, i + 480).some(x => Math.abs(x) >= 328)) {
      if (quiet >= 5) attackCount++;
      quiet = 0;
    } else quiet++;
  }
  const first = frames.findIndex(x => x >= 24);
  return {attackCount, firstVisibleFrame: first < 0 ? null : Math.floor(first / (160 * 120))};
}

function measure(file) {
  const decode = args => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, ...args, '-'], {
    maxBuffer: 160 * 1024 * 1024, timeout: 120000,
  });
  const pcm = decode(['-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le']);
  const gray = decode(['-map', '0:v:0', '-vf', 'scale=160:120:flags=area', '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo']);
  if (!pcm.length || !gray.length) throw new Error('Empty audio or video stream');
  return signal(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2), gray);
}

const types = new Map(Object.entries({
  '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg', '.webm': 'video/webm', '.woff2': 'font/woff2', '.webp': 'image/webp',
}));

export function fixtureServer(home, html, assets) {
  const base = '/' + randomUUID() + '/';
  const files = new Map();
  if (assets) for (const item of readdirSync(assets, {withFileTypes: true})) {
    const type = types.get(extname(item.name));
    if (type && item.isFile()) files.set(base + encodeURIComponent(item.name), [type, readFileSync(join(assets, item.name))]);
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob: data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (req.method === 'GET' && req.url === base) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (!['recording', 'playing'].includes(phase(home))) {
        res.end('<body style="background:black"><script>setTimeout(()=>location.reload(),200)</script>');
      } else {
        res.write(html);
        // CEF may request the page well before its first paint on a cold launch.
        res.end('<script>requestAnimationFrame(()=>{new Image().src="./__paint"})</script>');
      }
    } else if (req.method === 'GET' && req.url === base + '__paint') {
      writeFileSync(join(home, 'served'), '');
      res.writeHead(204).end();
    } else if (req.method === 'GET' && files.has(req.url)) {
      const [type, data] = files.get(req.url);
      res.setHeader('Content-Type', type);
      res.end(data);
    } else res.writeHead(404).end();
  });
  return {server, base};
}

// macOS ps reports cumulative user + system CPU time as [[hours:]minutes:]seconds.hundredths.
function cpuSample(pid) {
  const time = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'time='], {encoding: 'utf8', timeout: 2000}).trim();
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(time)) throw new Error('OBS CPU time unavailable');
  return {cpu: time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0), wall: performance.now()};
}

export function cpuPercent(start, end) {
  if (!start || !end || end.wall <= start.wall || end.cpu < start.cpu) throw new Error('Missing OBS playback samples');
  return Number(((end.cpu - start.cpu) * 100000 / (end.wall - start.wall)).toFixed(2));
}

async function record(home, env, seconds) {
  const child = spawn(OBS, ['--startrecording', '--profile', name, '--collection', name, '--scene', name,
    '--only-bundled-plugins', '--disable-updater', '--disable-shutdown-check', '--disable-missing-files-check'],
  {cwd: dirname(OBS), env, stdio: 'ignore', detached: true});
  await once(child, 'spawn');
  const exit = once(child, 'exit');
  let start, end;
  let interrupted = false;
  const cancel = () => { interrupted = true; };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const limit = Date.now() + (seconds + 100) * 1000;
    while (!interrupted && child.exitCode === null && child.signalCode === null && Date.now() < limit) {
      const state = phase(home);
      if (state === 'playing' && !start) start = cpuSample(child.pid);
      if (start && !end && (state === 'stopping' || state === 'done')) end = cpuSample(child.pid);
      if (state === 'done') return cpuPercent(start, end);
      if (state === 'refused') break;
      await sleep(200);
    }
    throw new Error('Isolated recording incomplete at phase ' + phase(home));
  } finally {
    for (const sig of ['SIGTERM', 'SIGKILL']) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      try { process.kill(-child.pid, sig); } catch (e) { if (e.code !== 'ESRCH') throw e; }
      await Promise.race([exit, sleep(3000, null, {ref: false})]);
    }
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (child.exitCode === null && child.signalCode === null) throw new Error('Could not stop isolated OBS');
  }
}

export function writeReport(output, video, cpuPercent, measurements) {
  const report = {track: 1, ...video, cpuPercent, ...measurements, personalConfigUnchanged: true};
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
  return report;
}

async function bench({fixture, assets, out}, seconds, video) {
  if (execFileSync('/bin/ps', ['-ax', '-o', 'comm='], {encoding: 'utf8'}).split('\n').some(x => x.trim().endsWith('/OBS.app/Contents/MacOS/OBS'))) {
    throw new Error('OBS is already running');
  }
  const original = config(homedir());
  const before = fingerprint(original);
  const html = readFileSync(fixture);
  const output = resolve(realpathSync(dirname(resolve(out))), resolve(out).split('/').at(-1));
  if (output.startsWith(original + '/') || output === original) throw new Error('Refusing output inside OBS settings');
  mkdirSync(output, {mode: 0o700});
  const file = join(output, 'track-1.mkv');
  let cpu;
  const home = mkdtempSync(join(tmpdir(), 'studio-obs-'));
  try {
    const {server, base} = fixtureServer(home, html, assets);
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const env = setup(home, 'http://127.0.0.1:' + server.address().port + base, seconds, video);
      const path = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
        'ObjC.import("Foundation"); $.NSSearchPathForDirectoriesInDomains(14, 1, true).firstObject.js'],
      {env, encoding: 'utf8', timeout: 10000}).trim();
      if (realpathSync(path) !== realpathSync(join(home, support))) throw new Error('Foundation did not confirm isolation');
      cpu = await record(home, env, seconds);
    } finally {
      server.close();
      server.closeAllConnections();
    }
    const recordings = readdirSync(join(home, 'record')).filter(f => f.endsWith('.mkv'));
    if (recordings.length !== 1) throw new Error('Expected one isolated recording');
    copyFileSync(join(home, 'record', recordings[0]), file, constants.COPYFILE_EXCL);
  } finally {
    rmSync(home, {recursive: true, force: true, maxRetries: 3});
    if (fingerprint(original) !== before) throw new Error('Personal OBS configuration changed during the test');
  }
  const stream = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate', '-of', 'json', file], {encoding: 'utf8', timeout: 10000})).streams[0];
  const [num, den] = stream.r_frame_rate.split('/').map(Number);
  if (stream.width !== video.width || stream.height !== video.height || num / den !== video.fps) {
    throw new Error('Recorded video does not match the requested size and frame rate');
  }
  console.log(JSON.stringify(writeReport(output, video, cpu, measure(file))));
}

async function main() {
  const string = {type: 'string'};
  const {values} = parseArgs({options: {fixture: string, out: string, assets: string, seconds: string,
    width: string, height: string, fps: string, help: {type: 'boolean'}}});
  const seconds = Number(values.seconds ?? 5);
  if (values.help || !values.fixture || !values.out || !Number.isInteger(seconds) || seconds < 1 || seconds > 120) {
    const usage = 'node obs-bench.mjs --fixture trusted.html [--assets dir] --out new-dir [--seconds 1..120] [--width 32..1920 --height 32..1080 --fps 1..60]';
    if (values.help) return console.log(usage);
    throw new Error(usage);
  }
  const video = videoSettings(values);
  if (process.platform !== 'darwin' || !existsSync(OBS)) throw new Error('Requires OBS installed in /Applications on macOS');
  if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Requires Node 24');
  const build = engineBuilds().find(dir => existsSync(join(dir, 'shared/render-slot.js')));
  if (!build) throw new Error('Build the Studio engine first');
  const {acquireRenderSlot} = await import(pathToFileURL(join(build, 'shared/render-slot.js')));
  const {waitForMachine} = await import(pathToFileURL(join(build, 'shared/machine-check.js')));
  const log = message => console.error(message);
  const slot = await acquireRenderSlot({command: 'obs-bench', repo: 'se-dev-kit', log});
  try {
    if (!slot.inherited) await waitForMachine({log});
    await bench(values, seconds, video);
  } finally { slot.release(); }
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
