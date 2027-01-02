import assert from "node:assert/strict";
import fs from "node:fs";
import {lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, dirname, isAbsolute, join, relative} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import test from "node:test";
import {chromium} from "playwright-core";

import {CLEANUP_TIMEOUT_MS, CLOSE_TIMEOUT_MS, closeStudioBrowser, closeTimeoutDetail, launchFolders, launchStudioBrowser, removeLaunchFolders, REPRODUCIBLE_RASTER_ARGS} from "../../dist/capture/browser.js";
import {launchChrome} from "../integration/launch-chrome.mjs";
import {busyLoad, chromeTimeout, eventually, growingLimit, watchTimers} from "./load.mjs";

// On 2026-12-31 two tests of this file failed a run of `unit` at load 7.4 on 8 cores, with nothing wrong in the change: the
// machine stalled for seconds, which its load average does not show (#133). So no limit here is a number of its own. It is
// `patience()`, one that `growingLimit` grows, or RUNS_OUT_MS, and a test with `watchTimers` stalls the limit it once had.
// tests/unit/load.test.mjs refuses any other.
const LAUNCHES = {timeout: chromeTimeout(60_000), skip: process.platform === "win32"};
/** The limit of a wait that ends as soon as what it waits for happens: it only ends a test that hangs. */
const patience = () => chromeTimeout(20_000);
/** A limit that must run out while what it waits for is held back, which a stall only helps. */
const RUNS_OUT_MS = 1_000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits for the end of a process that was killed. */
const assertKilled = (pid, what) => eventually(() => assert.equal(alive(pid), false, `${what} was killed`), `the end of ${what}`, 5_000, {read: busyLoad});

/** This module's own deadline for a launch: its limit and the grace for Playwright to report first, which browser.ts does not export. */
const ownDeadline = (limitMs) => limitMs + 5_000;
/** Asserts that this deadline ended the launch, and not one that came later, such as Playwright's 30 s for a close. */
const assertOwnDeadline = (fired, limitMs) => assert.ok(fired.includes(ownDeadline(limitMs)), `of the limits that ran out (${fired.join(", ")} ms), none is this module's`);

/** Asserts that a launch's hint says `state` of Playwright's launch and names both of its folders, each removed or already gone. */
function assertNamesBothFolders(hint, state) {
  const [, said, folders] = /The process this launch started was killed; Playwright's launch (finished|still pending) after \d+ ms; (.*)\.$/.exec(hint) ?? [];
  assert.equal(said, state, hint);
  const names = folders.split("; ").flatMap((part) => /^(?:removed|already gone) (.*)$/.exec(part)?.[1].split(", ") ?? [part]).sort();
  assert.deepEqual(names.map((name) => name.replace(/-[^-]+$/, "-")), ["playwright-artifacts-", "playwright_chromiumdev_profile-"], hint);
}

test("a browser that never starts fails the launch with BROWSER_LAUNCH_TIMEOUT and is killed", LAUNCHES, async (t) => {
  const {fired} = watchTimers(t, {stallMs: 1_000});
  await growingLimit(async (limitMs) => {
    const directory = await mkdtemp(join(tmpdir(), "sws-launch-timeout-"));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const pidFile = join(directory, "pid");
    // Stands in for a Chrome that hangs at start: it never answers on the DevTools pipe and ignores
    // SIGTERM, so Playwright's own timeout waits for an exit that never comes. The shell keeps its
    // command line, and with it the launch marker, as Chrome does.
    const fake = join(directory, "fake-chrome");
    await writeFile(fake, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 1; done\n`, {mode: 0o755});
    fired.length = 0;
    await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: limitMs, launchRetries: 0}), (error) => {
      assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
      assert.ok(error.message.includes(` did not start within ${limitMs / 1_000} s `), error.message);
      return true;
    });
    const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    if (pid === 0) return false;
    assert.ok(Number.isSafeInteger(pid) && pid > 1, `the fake browser wrote its PID (${pid})`);
    assertOwnDeadline(fired, limitMs);
    await assertKilled(pid, "the hung browser process");
    return true;
  }, "the fake browser wrote its PID before the launch ran out of time", 1_000);
});

// Answers Playwright on the DevTools pipe (fds 3 and 4) as much as a launch and a close need, so a launch can succeed without a Chrome.
const PIPE_CHROME = `
import {createReadStream, createWriteStream} from "node:fs";
const output = createWriteStream(null, {fd: 4});
let buffer = "";
createReadStream(null, {fd: 3}).on("data", (chunk) => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\\0")) >= 0; buffer = buffer.slice(end + 1)) {
    const {id, method} = JSON.parse(buffer.slice(0, end));
    const result = method === "Browser.getVersion" ? {product: "Chrome/1.0.0.0", revision: "1", userAgent: "fake", jsVersion: "1", protocolVersion: "1.3"} : {};
    if (method === "Browser.close") process.exit(0);
    output.write(JSON.stringify({id, result}) + "\\0");
  }
});
`;

/**
 * A browser that works or, with `hangs`, hangs at every start until `answer()`, and the file where each start writes its
 * PID. The test says when it answers: one that counted the lines of that file hung again when a first start was killed
 * before it wrote its own.
 */
async function flakyBrowser(t, {hangs = false} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-retry-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const [starts, hang] = [join(directory, "starts"), join(directory, "hang")];
  if (hangs) await writeFile(hang, "");
  await writeFile(join(directory, "pipe-chrome.mjs"), PIPE_CHROME);
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\necho $$ >> '${starts}'\nif [ -e '${hang}' ]; then\n  while :; do sleep 1; done\nfi\nexec '${process.execPath}' '${join(directory, "pipe-chrome.mjs")}'\n`, {mode: 0o755});
  return {fake, answer: () => fs.rmSync(hang), startedPids: async () => (await readFile(starts, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number)};
}

// Playwright makes a launch's two folders with this function: the artifacts folder and, once it has that one, the profile,
// each under the TMPDIR of that moment. Here each takes at least 20 ms, so a limit that a stall used up (`watchTimers`) always
// runs out before them: on a fast machine both came within its last millisecond. `asked` counts what Playwright asked for
// and lists what it got, and `making` is where a test slows one down.
const asked = {artifacts: 0, profiles: 0, made: []};
const makeAtOnce = (_name, make) => make();
let making = makeAtOnce;
const mkdtempOfNode = fs.promises.mkdtemp;
fs.promises.mkdtemp = async (prefix, ...rest) => {
  const name = basename(prefix);
  if (name === "playwright-artifacts-") asked.artifacts += 1;
  else if (name === "playwright_chromiumdev_profile-") asked.profiles += 1;
  else return mkdtempOfNode(prefix, ...rest);
  try {
    await sleep(20);
    const folder = await making(name, () => mkdtempOfNode(prefix, ...rest));
    asked.made.push(folder);
    return folder;
  } catch (error) {
    // No profile comes after an artifacts folder that failed.
    if (name === "playwright-artifacts-") asked.artifacts -= 1;
    throw error;
  }
};

/** Makes Playwright wait for `wait()` before it makes the first `times` folders called `which`. `made` counts the ones it made. */
function slowFolders(t, which, wait, times = Infinity) {
  const slow = {made: 0};
  let count = 0;
  making = async (name, make) => {
    if (name !== which || (count += 1) > times) return make();
    await wait();
    const folder = await make();
    slow.made += 1;
    return folder;
  };
  t.after(() => { making = makeAtOnce; });
  return slow;
}

/** Makes Playwright wait `ms` before each removal of a launch's folder. */
function slowRemoval(t, ms) {
  const original = fs.promises.rm;
  fs.promises.rm = async (...args) => {
    await sleep(ms);
    return original(...args);
  };
  t.after(() => { fs.promises.rm = original; });
}

/** Counts the launches Playwright is asked for. */
function countLaunches(t) {
  const launch = chromium.launch;
  const counted = {launches: 0};
  chromium.launch = (options) => {
    counted.launches += 1;
    return launch.call(chromium, options);
  };
  t.after(() => { chromium.launch = launch; });
  return counted;
}

test("a launch that runs out of time starts Chrome once more, says why, and that browser works", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 5_000});
  await growingLimit(async (limitMs) => {
    const {fake, answer, startedPids} = await flakyBrowser(t, {hangs: true});
    const said = [];
    const {browser} = await launchStudioBrowser({
      browserPath: fake,
      // Read at each start: the first must run out of time, and the second must not.
      get launchTimeoutMs() { return said.length === 0 ? limitMs : patience(); },
      onLaunchRetry: (line) => { said.push(line); answer(); }
    });
    t.after(() => closeStudioBrowser(browser));
    assert.equal(browser.isConnected(), true);
    assert.equal(said.length, 1);
    const pids = await startedPids();
    if (pids.length === 1) return false;
    assert.equal(pids.length, 2, "one start that hung and the one that answered");
    assert.match(said[0], /^Chrome launch retried: Chrome did not start within [\d.]+ s \(.*fake-chrome\)\. That process was killed and Chrome starts once more; load \d+\.\d on \d+ cores\.$/);
    assert.ok(said[0].includes(` within ${limitMs / 1_000} s `), said[0]);
    await assertKilled(pids[0], "the start that hung");
    return true;
  }, "the first start ran before its limit ran out", 3_000);
});

// Two loads in one test. The first start's folders come after its limit, so Playwright never runs that browser: at load 121
// only one of the two wrote its PID (#117), and the launches are counted where they are asked for. The second start's
// folders take Playwright longer to remove than CLEANUP_TIMEOUT_MS.
test("a launch fails with BROWSER_LAUNCH_TIMEOUT only when the second start runs out of time too, and no third one comes", LAUNCHES, async (t) => {
  const {fake, startedPids} = await flakyBrowser(t, {hangs: true});
  const counted = countLaunches(t);
  slowFolders(t, "playwright-artifacts-", () => sleep(RUNS_OUT_MS + 500), 1);
  slowRemoval(t, CLEANUP_TIMEOUT_MS + 500);
  const said = [];
  await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: RUNS_OUT_MS, cleanupTimeoutMs: patience(), onLaunchRetry: (line) => said.push(line)}), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assertNamesBothFolders(error.hint, "finished");
    return true;
  });
  assert.equal(counted.launches, 2);
  assert.equal(said.length, 1);
  for (const pid of await startedPids()) await assertKilled(pid, `start ${pid}`);
});

test("launchChrome gives a start at least three times the limit it stands in for, so a slow one needs no second", LAUNCHES, async (t) => {
  const limitMs = 20_000;
  // Twice the limit is gone before the start can begin.
  watchTimers(t, {stallMs: 2 * limitMs});
  const {fake, startedPids} = await flakyBrowser(t);
  const said = [];
  const {browser} = await launchChrome({browserPath: fake, limitMs, onLaunchRetry: (line) => said.push(line)});
  t.after(() => closeStudioBrowser(browser));
  assert.equal(browser.isConnected(), true);
  assert.deepEqual(said, [], "no start ran out of time");
  assert.equal((await startedPids()).length, 1);
});

test("a launch that fails for any other reason is not started again", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 5_000});
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-exits-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const starts = join(directory, "starts");
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\necho $$ >> '${starts}'\nexit 1\n`, {mode: 0o755});
  const said = [];
  await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: patience(), onLaunchRetry: (line) => said.push(line)}), (error) => {
    assert.notEqual(error.code, "BROWSER_LAUNCH_TIMEOUT");
    return true;
  });
  assert.equal((await readFile(starts, "utf8")).trim().split("\n").length, 1);
  assert.deepEqual(said, []);
});

test("every launched browser gets the switches for a reproducible raster", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 5_000});
  assert.deepEqual(REPRODUCIBLE_RASTER_ARGS, ["--disable-gpu", "--disable-threaded-animation"]);
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-args-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const argsFile = join(directory, "args");
  // Writes its arguments one per line, then exits: the launch fails, but the command line is on disk.
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n`, {mode: 0o755});
  for (const headed of [false, true]) {
    await assert.rejects(launchStudioBrowser({browserPath: fake, headed, launchTimeoutMs: patience()}));
    const args = (await readFile(argsFile, "utf8")).split("\n");
    for (const expected of REPRODUCIBLE_RASTER_ARGS) assert.ok(args.includes(expected), `${expected}, headed: ${headed}, args: ${args.join(" ")}`);
  }
});

/**
 * `watchTimers` with a clock for the limits that run out: Date.now stands still, and each timer that runs out moves it on by
 * 1 ms less than its delay. Of 4,000 timers of 500 ms, 409 measured 499: Date.now and the timers round apart (#133).
 */
function limitsClock(t, options) {
  const now = Date.now;
  let time = now();
  Date.now = () => time;
  t.after(() => { Date.now = now; });
  return watchTimers(t, {...options, onFired: (ms) => { time += ms - 1; }});
}
/** Whether a wait measured with Date.now lasted its whole limit, but for that rounding. */
const ranOut = (waitedMs, limitMs) => waitedMs >= limitMs - 5;

test("a close that never returns gives up at its deadline; a close that fails still counts as closed", async (t) => {
  const {fired} = limitsClock(t);
  const hung = {close: () => new Promise(() => {})};
  const result = await closeStudioBrowser(hung, {timeoutMs: RUNS_OUT_MS});
  assert.equal(result.closed, false);
  assert.deepEqual(result.killed, [], "a browser without a launch marker has no process to kill");
  assert.deepEqual(fired, [RUNS_OUT_MS], "the one limit that ran out is the close's own");
  assert.ok(ranOut(result.elapsedMs, RUNS_OUT_MS), `gave up after ${result.elapsedMs} ms`);
  assert.equal((await closeStudioBrowser({close: async () => {}}, {timeoutMs: patience()})).closed, true);
  assert.equal((await closeStudioBrowser({close: async () => { throw new Error("Target closed"); }}, {timeoutMs: patience()})).closed, true);
});

// #52: a close or a launch that ran out of time left Playwright's folders in TMPDIR when the render's process exited
// before Playwright's own asynchronous removal ended. These tests point Playwright at a TMPDIR of their own.

/** A fresh folder that Playwright makes the folders of the launches inside `launch` in; TMPDIR is restored after it. */
async function playwrightTemporary(t, name) {
  const directory = await mkdtemp(join(tmpdir(), `sws-${name}-`));
  t.after(() => rm(directory, {recursive: true, force: true}));
  // Another browser's folders, which no cleanup of this one may touch.
  const foreign = ["playwright_chromiumdev_profile-foreign", "playwright-artifacts-foreign"];
  for (const name of foreign) {
    await mkdir(join(directory, name));
    await writeFile(join(directory, name, "Local State"), "{}");
  }
  const within = async (launch) => {
    const before = process.env.TMPDIR;
    process.env.TMPDIR = directory;
    try {
      return await launch();
    } finally {
      // A launch may fail before Playwright has asked for its profile, which it would then make in the other TMPDIR and
      // leave there, as on 2026-12-31 (#133).
      await eventually(() => assert.equal(asked.profiles, asked.artifacts), "Playwright's request for the profile", 20_000, {read: busyLoad});
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  };
  return {directory, foreign, within, own: async () => (await readdir(directory)).filter((name) => !foreign.includes(name)).sort()};
}

// Keeps the launching process's stderr open from a session of its own, as a Chrome helper that outlives the kill of the
// browser's process group may: Playwright removes the folders only once stderr closes. It ends itself after 10 minutes.
const STDERR_HOLDER = `
import {spawn} from "node:child_process";
import {writeFileSync} from "node:fs";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600_000)"], {detached: true, stdio: ["ignore", "ignore", "inherit"]});
writeFileSync(process.argv[2], String(child.pid));
child.unref();
`;

/**
 * A folder for a fake browser and the shell line that starts a stderr holder from it. When the test ends, one hook
 * kills the holder, if it started, and only then removes the folder that names its PID.
 */
async function holderDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const pidFile = join(directory, "holder.pid");
  t.after(async () => {
    try {
      process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
    } catch {
      // Never started, or already gone.
    }
    await rm(directory, {recursive: true, force: true});
  });
  await writeFile(join(directory, "holder.mjs"), STDERR_HOLDER);
  return {directory, holder: `'${process.execPath}' '${join(directory, "holder.mjs")}' '${pidFile}'`};
}

/** A browser that launches but never answers Browser.close; with `held`, a helper keeps its stderr open past a kill. */
async function unclosableBrowser(t, {held}) {
  const {directory, holder} = await holderDirectory(t, "sws-close-held-");
  await writeFile(join(directory, "pipe-chrome.mjs"), PIPE_CHROME.replace('if (method === "Browser.close") process.exit(0);', 'if (method === "Browser.close") return;'));
  const fake = join(directory, "fake-chrome");
  // "$@" keeps the launch marker on the command line, as Chrome's own, so the close finds the process to kill.
  await writeFile(fake, `#!/bin/sh\n${held ? holder : ""}\nexec '${process.execPath}' '${join(directory, "pipe-chrome.mjs")}' "$@"\n`, {mode: 0o755});
  return fake;
}

test("a launched browser's artifacts folder and profile are found right after the launch, and a close in time does no cleanup of its own", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 10_000});
  // The defaults of a close: the tests here give it limits of their own.
  assert.deepEqual([CLOSE_TIMEOUT_MS, CLEANUP_TIMEOUT_MS], [10_000, 5_000]);
  const temporary = await playwrightTemporary(t, "launch-folders");
  const {fake} = await flakyBrowser(t);
  const {browser} = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: patience(), launchRetries: 0}));
  const found = launchFolders(browser);
  assert.equal(found?.temporary, temporary.directory);
  assert.deepEqual(found.folders.map((folder) => basename(folder).replace(/-[^-]+$/, "-")), ["playwright-artifacts-", "playwright_chromiumdev_profile-"], `Playwright's server object no longer names them: ${JSON.stringify(found)}`);
  for (const folder of found.folders) {
    assert.equal(dirname(folder), temporary.directory);
    assert.equal((await lstat(folder)).isDirectory(), true, `${folder} exists`);
  }
  assert.deepEqual(found.folders.map((folder) => basename(folder)).sort(), await temporary.own());
  const result = await closeStudioBrowser(browser, {timeoutMs: patience()});
  assert.deepEqual([result.closed, result.killed, result.cleanup], [true, [], undefined]);
  assert.deepEqual(await temporary.own(), [], "Playwright's own close removed them");
});

test("a launch under a relative TMPDIR records its temporary folder and its folders as absolute paths", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 10_000});
  const temporary = await playwrightTemporary(t, "launch-relative");
  const {fake} = await flakyBrowser(t);
  const relativeTemporary = relative(process.cwd(), temporary.directory);
  assert.equal(isAbsolute(relativeTemporary), false);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = relativeTemporary;
  let launched;
  try {
    launched = await launchStudioBrowser({browserPath: fake, launchTimeoutMs: patience(), launchRetries: 0});
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
  t.after(() => closeStudioBrowser(launched.browser));
  // A close from another working directory still removes these, not namesakes under it.
  const found = launchFolders(launched.browser);
  assert.equal(found?.temporary, temporary.directory);
  assert.equal(found.folders.length, 2, JSON.stringify(found));
  for (const folder of found.folders) assert.equal(dirname(folder), temporary.directory, `${folder} is absolute`);
  assert.equal((await closeStudioBrowser(launched.browser, {timeoutMs: patience()})).closed, true);
});

test("a close that runs out of time removes its browser's folders when Playwright's cleanup does not, and leaves another browser's", LAUNCHES, async (t) => {
  const {fired} = limitsClock(t, {stallMs: 10_000});
  const temporary = await playwrightTemporary(t, "close-cleanup");
  const fake = await unclosableBrowser(t, {held: true});
  const {browser} = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: patience(), launchRetries: 0}));
  const own = await temporary.own();
  assert.equal(own.length, 2, own.join(", "));
  fired.length = 0;
  const result = await closeStudioBrowser(browser, {timeoutMs: RUNS_OUT_MS, cleanupTimeoutMs: RUNS_OUT_MS});
  assert.deepEqual(fired, [RUNS_OUT_MS, RUNS_OUT_MS], "the limits that ran out are the close's own two");
  assert.equal(result.closed, false);
  assert.equal(result.killed.length, 1, "the browser found by its marker");
  assert.equal(result.cleanup.settled, false, "Playwright's close still waits for the helper holding stderr");
  assert.ok(ranOut(result.cleanup.waitedMs, RUNS_OUT_MS), `waited ${result.cleanup.waitedMs} ms`);
  assert.deepEqual([[...result.cleanup.removed].sort(), result.cleanup.gone, result.cleanup.failed, result.cleanup.skipped], [own, [], [], []]);
  assert.deepEqual(await temporary.own(), [], "no folder of this browser is left");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
  assert.match(closeTimeoutDetail(result), /^killed PID \d+ after \d+ ms; Playwright's close still pending after \d+ ms; removed playwright-artifacts-\S+, playwright_chromiumdev_profile-\S+$/);
});

test("a close that runs out of time waits for Playwright's own cleanup and says it finished", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 10_000});
  const temporary = await playwrightTemporary(t, "close-finished");
  const fake = await unclosableBrowser(t, {held: false});
  const {browser} = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: patience(), launchRetries: 0}));
  const own = await temporary.own();
  const result = await closeStudioBrowser(browser, {timeoutMs: RUNS_OUT_MS, cleanupTimeoutMs: patience()});
  assert.equal(result.closed, false);
  assert.equal(result.cleanup.settled, true, "the kill let Playwright's close finish");
  assert.deepEqual([result.cleanup.removed, [...result.cleanup.gone].sort()], [[], own], "Playwright removed them before this module looked");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort());
  assert.match(closeTimeoutDetail(result), /^killed PID \d+ after \d+ ms; Playwright's close finished after \d+ ms; already gone playwright-artifacts-\S+, playwright_chromiumdev_profile-\S+$/);
});

/**
 * A browser that hangs at start and ignores SIGTERM, keeps its stderr open past a kill, and writes into its profile as
 * Chrome does, so Playwright's removal at its own timeout does not get rid of it. With `removedOnce`, the profile is
 * gone once between the loop's `mkdir` and its write. It writes the file `rewrote` once it has written its profile again
 * after losing it, and the file `ended` if it ends by itself.
 */
async function profileWritingBrowser(t, {removedOnce}) {
  const {directory, holder} = await holderDirectory(t, "sws-launch-held-");
  const [fake, rewrote, ended] = ["fake-chrome", "rewrote", "ended"].map((name) => join(directory, name));
  // The write is an `echo`, not a `:`: `:` is a POSIX special builtin, and in /bin/sh a failed redirection on one ends
  // the whole shell. Playwright's removal between the `mkdir` and the write then ended this browser, no child was left
  // for `ps` to find, and the hint named no folder (#97). It stands on a line of its own: before a `&&`, the `:` ends nothing.
  await writeFile(fake, `#!/bin/sh
trap '' TERM
trap 'echo > "${ended}"' EXIT
for a in "$@"; do case "$a" in --user-data-dir=*) profile="\${a#--user-data-dir=}";; esac; done
${holder}
while :; do
  [ "$written" ] && [ ! -e "$profile/Local State" ] && lost=1
  mkdir -p "$profile"
  ${removedOnce ? '[ "$removed" ] || { rm -rf "$profile"; removed=1; }' : ""}
  echo > "$profile/Local State"
  [ -e "$profile/Local State" ] && { written=1; [ ! "$lost" ] || echo > "${rewrote}"; }
  sleep 0.2
done
`, {mode: 0o755});
  return {fake, rewrote, ended};
}

/** Launches that browser until the launch runs out of time: the hint names the profile, and only that one is gone. */
async function assertProfileRemoved(t, {removedOnce}) {
  const {fired} = watchTimers(t, {stallMs: 1_000});
  await growingLimit(async (limitMs) => {
    const temporary = await playwrightTemporary(t, "launch-cleanup");
    const {fake, rewrote, ended} = await profileWritingBrowser(t, {removedOnce});
    fired.length = 0;
    const error = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: limitMs, launchRetries: 0, cleanupTimeoutMs: RUNS_OUT_MS})).then(() => assert.fail("the launch worked"), (reason) => reason);
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT", error.stack);
    assert.equal(fs.existsSync(ended), false, "the fake browser runs until it is killed");
    if (!fs.existsSync(rewrote)) return false;
    assertOwnDeadline(fired, limitMs);
    assertNamesBothFolders(error.hint, "still pending");
    assert.match(error.hint, /; removed (?:playwright-artifacts-\S+, )?playwright_chromiumdev_profile-/);
    assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
    assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
    return true;
  }, "the fake browser wrote its profile again after Playwright's removal", 1_000);
}

test("a launch that runs out of time removes the profile of the Chrome it killed and says so, and leaves another browser's", LAUNCHES, async (t) => {
  await assertProfileRemoved(t, {removedOnce: false});
});

// On a loaded machine Playwright's removal lands there (#97). The fake removes the profile itself: a removal awaited from
// Playwright, at 1 s, missed the gap whenever the fake started later than that, and the test then proved nothing (#108).
test("a launch that runs out of time names the profile even when it was removed between the browser's mkdir and its write", LAUNCHES, async (t) => {
  await assertProfileRemoved(t, {removedOnce: true});
});

test("a launch whose Playwright timeout comes first names its folders", LAUNCHES, async (t) => {
  const {fired} = watchTimers(t, {stallMs: 1_000});
  await growingLimit(async (limitMs) => {
    const temporary = await playwrightTemporary(t, "launch-call-log");
    const directory = await mkdtemp(join(tmpdir(), "sws-launch-silent-"));
    t.after(() => rm(directory, {recursive: true, force: true}));
    // Answers nothing on the pipe and exits at Browser.close, which it notes: Playwright's own timeout comes before this
    // module's deadline, 5 s later, Playwright closes the process, and ps finds no child.
    const closed = join(directory, "closed");
    await writeFile(join(directory, "silent-chrome.mjs"), `import {writeFileSync} from "node:fs";${PIPE_CHROME
      .replace('output.write(JSON.stringify({id, result}) + "\\0");', "")
      .replace("process.exit(0);", `{ writeFileSync(${JSON.stringify(closed)}, ""); process.exit(0); }`)}`);
    const fake = join(directory, "fake-chrome");
    await writeFile(fake, `#!/bin/sh\nexec '${process.execPath}' '${join(directory, "silent-chrome.mjs")}' "$@"\n`, {mode: 0o755});
    fired.length = 0;
    const error = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: limitMs, launchRetries: 0})).then(() => assert.fail("the launch worked"), (reason) => reason);
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT", error.stack);
    if (!fs.existsSync(closed) || fired.includes(ownDeadline(limitMs))) return false;
    assertNamesBothFolders(error.hint, "finished");
    assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
    assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
    return true;
  }, "Playwright closed the process at its own timeout, before this module's deadline", 1_000);
});

// On a real Chrome at load 15 to 26, a gate's hint said the launch finished and that no folder of it was named (#97).
test("a launch that settles only after the deadline names its folders", LAUNCHES, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-late-settle");
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-late-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  // The main process exits at 2 s, after Playwright's own timeout (1 s), and a helper holds its stderr until 8 s, past
  // this module's deadline (6 s): ps finds no child, and Playwright's launch rejects only during the cleanup wait. A fake
  // that starts late names its folders all the same.
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, "#!/bin/sh\nsleep 8 &\nexec sleep 2\n", {mode: 0o755});
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: RUNS_OUT_MS, launchRetries: 0, cleanupTimeoutMs: patience()})), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assertNamesBothFolders(error.hint, "finished");
    return true;
  });
  assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
});

/**
 * Writes a launch's profile again right after Playwright removed it, as a helper of its browser may, until `stop` is set.
 * It runs in this process: the helper that did it here was a shell loop, which a loaded machine left still writing once
 * the test had removed its folder, and the folder came back (#117). Returns a function that starts a writer for the
 * launches under one folder, which calls `onWrite` after each write.
 */
function profileWrittenAgain(t) {
  const original = fs.promises.rm;
  let current;
  fs.promises.rm = async (path, ...rest) => {
    await original(path, ...rest);
    const writer = current;
    if (dirname(path) !== writer?.directory || !basename(path).startsWith("playwright_chromiumdev_profile-")) return;
    writer.removals += 1;
    if (writer.stop) return;
    fs.mkdirSync(path, {recursive: true});
    fs.writeFileSync(join(path, "Local State"), "x");
    writer.writes += 1;
    writer.onWrite();
  };
  t.after(() => { fs.promises.rm = original; });
  return (directory, onWrite) => (current = {directory, onWrite, removals: 0, writes: 0, stop: false});
}

test("a launch still pending as the wait ends, with no process of it left, removes the profile that a helper wrote again", LAUNCHES, async (t) => {
  const {fired} = watchTimers(t, {stallMs: 1_000});
  const writeAgain = profileWrittenAgain(t);
  await growingLimit(async (limitMs) => {
    const temporary = await playwrightTemporary(t, "launch-orphan-helper");
    const directory = await mkdtemp(join(tmpdir(), "sws-launch-orphan-"));
    t.after(() => rm(directory, {recursive: true, force: true}));
    const [fake, pidFile] = ["fake-chrome", "pid"].map((name) => join(directory, name));
    // A helper holds the stderr past this module's deadline and its wait, so Playwright's launch stays pending.
    await writeFile(fake, `#!/bin/sh\nsleep 600 &\necho $$ > '${pidFile}'\nexec sleep 600\n`, {mode: 0o755});
    const pid = () => Number(fs.readFileSync(pidFile, "utf8"));
    // Playwright removes the folders at its own timeout. The profile is then written again and the main process ends, as
    // long as this module's deadline has not come: ps finds no child, and no error comes.
    let ended = false;
    const writer = writeAgain(temporary.directory, () => {
      if (fired.includes(ownDeadline(limitMs))) return;
      process.kill(pid(), "SIGKILL");
      ended = true;
    });
    fired.length = 0;
    const error = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: limitMs, launchRetries: 0, cleanupTimeoutMs: RUNS_OUT_MS})).then(() => assert.fail("the launch worked"), (reason) => reason);
    writer.stop = true;
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT", error.stack);
    if (!ended) return false;
    try {
      assertNamesBothFolders(error.hint, "still pending");
      assert.match(error.hint, /; removed (?:playwright-artifacts-\S+, )?playwright_chromiumdev_profile-/);
      assert.equal(writer.writes, 1, "the profile was there again after Playwright's own removal");
      assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
    } finally {
      process.kill(-pid(), "SIGKILL");
    }
    // The helper's end lets Playwright's close finish, with one more removal: nothing may write after it.
    await eventually(() => assert.equal(writer.removals, 2), "Playwright's removal after the helper's end", 5_000, {read: busyLoad});
    assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
    return true;
  }, "the profile was written again, and the main process ended, before this module's deadline", 1_000);
});

// #108: at load 19.6 a launch's 0.5 s ran out while Playwright was still making its folders. The launch failed at once,
// and both folders appeared afterwards, named by no process and no error.

/** Holds Playwright's launch until `count` launches have asked for one, so that all of them await their folders at once. */
function launchTogether(t, count) {
  const launch = chromium.launch;
  let asked = 0;
  let release;
  const all = new Promise((resolve) => { release = resolve; });
  chromium.launch = async (options) => {
    asked += 1;
    if (asked === count) release();
    await all;
    return launch.call(chromium, options);
  };
  t.after(() => { chromium.launch = launch; });
}

test("a launch that runs out of time while Playwright still makes its folders waits for them and removes both, and leaves those of a launch beside it", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 20_000});
  const temporary = await playwrightTemporary(t, "launch-slow-folders");
  const [hung, working] = [await flakyBrowser(t, {hangs: true}), await flakyBrowser(t)];
  const slow = slowFolders(t, "playwright-artifacts-", () => sleep(RUNS_OUT_MS + 500));
  launchTogether(t, 2);
  const [failed, beside] = await temporary.within(() => Promise.allSettled([
    launchStudioBrowser({browserPath: hung.fake, launchTimeoutMs: RUNS_OUT_MS, launchRetries: 0, cleanupTimeoutMs: patience()}),
    launchStudioBrowser({browserPath: working.fake, launchTimeoutMs: patience(), launchRetries: 0})
  ]));
  assert.equal(slow.made, 2);
  assert.equal(failed.reason?.code, "BROWSER_LAUNCH_TIMEOUT");
  assertNamesBothFolders(failed.reason.hint, "finished");
  assert.equal(beside.status, "fulfilled", String(beside.reason));
  const {browser} = beside.value;
  assert.deepEqual(await temporary.own(), launchFolders(browser).folders.map((folder) => basename(folder)).sort(), "only the other launch's folders are left");
  assert.equal((await closeStudioBrowser(browser, {timeoutMs: patience()})).closed, true);
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
});

/** Makes every `ps` of this process take `seconds` more, as on a machine that has swapped its processes' memory out. */
async function slowPs(t, seconds) {
  const directory = await mkdtemp(join(tmpdir(), "sws-slow-ps-"));
  const before = process.env.PATH;
  t.after(async () => {
    process.env.PATH = before;
    await rm(directory, {recursive: true, force: true});
  });
  await writeFile(join(directory, "ps"), `#!/bin/sh\nsleep ${seconds}\nPATH='${before}' exec ps "$@"\n`, {mode: 0o755});
  process.env.PATH = `${directory}:${before}`;
}

// Each folder is made once the launch has failed, however long that took: a profile made 3 s after it was asked for was
// there too soon at load 285, when `ps` and the two limits took longer than that.
for (const [late, which] of [["profile is", "playwright_chromiumdev_profile-"], ["folders are", "playwright-artifacts-"]]) {
  test(`a launch whose ${late} not made yet as the wait ends removes both folders once they are`, LAUNCHES, async (t) => {
    const temporary = await playwrightTemporary(t, "launch-late-folders");
    const {fake} = await flakyBrowser(t, {hangs: true});
    await slowPs(t, 1.5);
    let failed;
    const failure = new Promise((resolve) => { failed = resolve; });
    const slow = slowFolders(t, which, () => failure);
    asked.made.length = 0;
    await temporary.within(async () => {
      await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: RUNS_OUT_MS, launchRetries: 0, cleanupTimeoutMs: RUNS_OUT_MS}), (error) => {
        assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
        assert.match(error.hint, /; Playwright's launch still pending after \d+ ms; no folder of it was named\.$/);
        return true;
      });
      assert.equal(slow.made, 0, "the wait ended before Playwright made the folder");
      failed();
    });
    await eventually(async () => {
      assert.deepEqual(asked.made.map((folder) => dirname(folder)), [temporary.directory, temporary.directory]);
      assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
    }, "the removal of the folders made after the wait", 20_000, {read: busyLoad});
    assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
  });
}

test("a launch whose folders cannot be made fails with Playwright's error and no unhandled rejection", LAUNCHES, async (t) => {
  watchTimers(t, {stallMs: 10_000});
  const temporary = await playwrightTemporary(t, "launch-no-folders");
  const {fake} = await flakyBrowser(t);
  await rm(temporary.directory, {recursive: true});
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: patience(), launchRetries: 0})), /ENOENT.*playwright-artifacts-/);
  await sleep(50);
});

test("removeLaunchFolders checks and removes one resolved path, so a link before a `..` cannot reach outside", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "sws-remove-dotdot-"));
  const outside = await mkdtemp(join(tmpdir(), "sws-remove-dotdot-outside-"));
  t.after(() => Promise.all([temporary, outside].map((folder) => rm(folder, {recursive: true, force: true}))));
  // The kernel follows `link-dir` first: `<temporary>/link-dir/../<name>` is `<outside>/<name>` on disk. `up` exists
  // only outside, so the lstat decides; `both` exists in both places, so the rm decides.
  await mkdir(join(outside, "inner"));
  const victims = ["playwright_chromiumdev_profile-up", "playwright_chromiumdev_profile-both"].map((name) => join(outside, name));
  for (const victim of victims) await mkdir(victim);
  await mkdir(join(temporary, "playwright_chromiumdev_profile-both"));
  await symlink(join(outside, "inner"), join(temporary, "link-dir"));
  const result = await removeLaunchFolders(victims.map((victim) => `${join(temporary, "link-dir")}/../${basename(victim)}`), temporary);
  assert.deepEqual(result, {removed: ["playwright_chromiumdev_profile-both"], gone: ["playwright_chromiumdev_profile-up"], failed: [], skipped: []});
  for (const victim of victims) assert.equal((await lstat(victim)).isDirectory(), true, `${victim}, outside the temporary folder, survives`);
  await assert.rejects(lstat(join(temporary, "playwright_chromiumdev_profile-both")), {code: "ENOENT"});
});

test("removeLaunchFolders removes only a Playwright folder directly in the launch's temporary folder", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "sws-remove-folders-"));
  const outside = await mkdtemp(join(tmpdir(), "sws-remove-outside-"));
  t.after(() => Promise.all([temporary, outside].map((folder) => rm(folder, {recursive: true, force: true}))));
  const own = ["playwright-artifacts-Ab12Cd", "playwright_chromiumdev_profile-Ef34Gh"].map((name) => join(temporary, name));
  const kept = [join(temporary, "nested", "playwright_chromiumdev_profile-deep"), join(temporary, "other-folder"), join(temporary, "playwright_chromiumdev_profile-"), join(outside, "playwright_chromiumdev_profile-out")];
  for (const folder of [...own, ...kept]) await mkdir(folder, {recursive: true});
  const link = join(temporary, "playwright-artifacts-link");
  await symlink(kept[3], link);
  const missing = join(temporary, "playwright-artifacts-missing");
  const result = await removeLaunchFolders([...own, ...kept, link, missing], temporary);
  assert.deepEqual(result, {removed: own.map((folder) => basename(folder)), gone: ["playwright-artifacts-missing"], failed: [], skipped: [...kept, link]});
  for (const folder of [...kept, link]) assert.ok(await lstat(folder), `${folder} is still there`);
});
