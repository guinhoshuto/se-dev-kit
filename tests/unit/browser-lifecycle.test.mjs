import assert from "node:assert/strict";
import fs from "node:fs";
import {lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, dirname, isAbsolute, join, relative} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import test from "node:test";
import {chromium} from "playwright-core";

import {CLEANUP_TIMEOUT_MS, closeStudioBrowser, closeTimeoutDetail, launchFolders, LAUNCH_TIMEOUT_MS, launchStudioBrowser, removeLaunchFolders, REPRODUCIBLE_RASTER_ARGS} from "../../dist/capture/browser.js";
import {launchChrome} from "../integration/launch-chrome.mjs";
import {chromeTimeout, eventually, underLoad} from "./load.mjs";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Asserts that a launch's hint says `state` of Playwright's launch and names both of its folders, each removed or already gone. */
function assertNamesBothFolders(hint, state) {
  const [, said, folders] = /The process this launch started was killed; Playwright's launch (finished|still pending) after \d+ ms; (.*)\.$/.exec(hint) ?? [];
  assert.equal(said, state, hint);
  const names = folders.split("; ").flatMap((part) => /^(?:removed|already gone) (.*)$/.exec(part)?.[1].split(", ") ?? [part]).sort();
  assert.deepEqual(names.map((name) => name.replace(/-[^-]+$/, "-")), ["playwright-artifacts-", "playwright_chromiumdev_profile-"], hint);
}

test("a browser that never starts fails the launch with BROWSER_LAUNCH_TIMEOUT and is killed", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-timeout-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const pidFile = join(directory, "pid");
  // Stands in for a Chrome that hangs at start: it never answers on the DevTools pipe and ignores
  // SIGTERM, so Playwright's own timeout waits for an exit that never comes. The shell keeps its
  // command line, and with it the launch marker, as Chrome does.
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 1; done\n`, {mode: 0o755});
  const started = Date.now();
  await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: 1_000, launchRetries: 0}), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assert.match(error.message, /did not start within 1 s/);
    return true;
  });
  assert.ok(Date.now() - started < 10_000, `the launch failed after ${Date.now() - started} ms`);
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1, `the fake browser wrote its PID (${pid})`);
  for (let attempt = 0; attempt < 50 && alive(pid); attempt += 1) await sleep(100);
  assert.equal(alive(pid), false, "the hung browser process was killed");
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

/** A browser that hangs on its first `hung` starts and then works, `startsAfterMs` late, and the file where each start writes its PID. */
async function flakyBrowser(t, hung, {startsAfterMs = 0} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-retry-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const starts = join(directory, "starts");
  await writeFile(join(directory, "pipe-chrome.mjs"), PIPE_CHROME);
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\necho $$ >> '${starts}'\nif [ "$(wc -l < '${starts}')" -le ${hung} ]; then\n  while :; do sleep 1; done\nfi\nsleep ${startsAfterMs / 1_000}\nexec '${process.execPath}' '${join(directory, "pipe-chrome.mjs")}'\n`, {mode: 0o755});
  return {fake, startedPids: async () => (await readFile(starts, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number)};
}

/** Makes Playwright wait `ms` before it makes the first `times` folders whose name holds `which`. `made` counts the ones it made. */
function slowFolders(t, which, ms, times = Infinity) {
  const original = fs.promises.mkdtemp;
  const slow = {made: 0};
  let asked = 0;
  fs.promises.mkdtemp = async (prefix, ...rest) => {
    if (!basename(prefix).includes(which) || (asked += 1) > times) return original(prefix, ...rest);
    await sleep(ms);
    const folder = await original(prefix, ...rest);
    slow.made += 1;
    return folder;
  };
  t.after(() => { fs.promises.mkdtemp = original; });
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
  const asked = {launches: 0};
  chromium.launch = (options) => {
    asked.launches += 1;
    return launch.call(chromium, options);
  };
  t.after(() => { chromium.launch = launch; });
  return asked;
}

test("a launch that runs out of time starts Chrome once more, says why, and that browser works", {timeout: 60_000, skip: process.platform === "win32"}, async (t) => {
  const {fake, startedPids} = await flakyBrowser(t, 1);
  const said = [];
  const {browser} = await launchStudioBrowser({browserPath: fake, launchTimeoutMs: 5_000, onLaunchRetry: (line) => said.push(line)});
  t.after(() => closeStudioBrowser(browser));
  assert.equal(browser.isConnected(), true);
  const pids = await startedPids();
  assert.equal(pids.length, 2, "one start that hung and the one that answered");
  assert.equal(said.length, 1);
  assert.match(said[0], /^Chrome launch retried: Chrome did not start within 5 s \(.*fake-chrome\)\. That process was killed and Chrome starts once more; load \d+\.\d on \d+ cores\.$/);
  for (let attempt = 0; attempt < 50 && alive(pids[0]); attempt += 1) await sleep(100);
  assert.equal(alive(pids[0]), false, "the start that hung was killed");
});

/**
 * For a test that wants to see Playwright's cleanup finish: far above what it needs, since the wait ends as soon as the
 * cleanup does. The default, CLEANUP_TIMEOUT_MS, ran out at load 12 with both folders already gone (#117).
 */
const PATIENT_CLEANUP_MS = 60_000;

// Two loads in one test. The first start's folders come after its limit, so Playwright never runs that browser: at load 121
// only one of the two wrote its PID (#117), and the launches are counted where they are asked for. The second start's
// folders take Playwright longer to remove than CLEANUP_TIMEOUT_MS.
test("a launch fails with BROWSER_LAUNCH_TIMEOUT only when the second start runs out of time too, and no third one comes", {timeout: chromeTimeout(60_000), skip: process.platform === "win32"}, async (t) => {
  const {fake, startedPids} = await flakyBrowser(t, 99);
  const asked = countLaunches(t);
  slowFolders(t, "playwright-artifacts-", 1_500, 1);
  slowRemoval(t, CLEANUP_TIMEOUT_MS + 500);
  const said = [];
  await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: 1_000, cleanupTimeoutMs: PATIENT_CLEANUP_MS, onLaunchRetry: (line) => said.push(line)}), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assertNamesBothFolders(error.hint, "finished");
    return true;
  });
  assert.equal(asked.launches, 2);
  assert.equal(said.length, 1);
  for (const pid of await startedPids()) {
    for (let attempt = 0; attempt < 50 && alive(pid); attempt += 1) await sleep(100);
    assert.equal(alive(pid), false, `start ${pid} was killed`);
  }
});

test("launchChrome gives a start at least three times the limit it stands in for, so a slow one needs no second", {timeout: chromeTimeout(60_000), skip: process.platform === "win32"}, async (t) => {
  const {fake, startedPids} = await flakyBrowser(t, 0, {startsAfterMs: 2_500});
  const said = [];
  const {browser} = await launchChrome({browserPath: fake, limitMs: 2_000, onLaunchRetry: (line) => said.push(line)});
  t.after(() => closeStudioBrowser(browser));
  assert.equal(browser.isConnected(), true);
  assert.deepEqual(said, [], "no start ran out of time");
  assert.equal((await startedPids()).length, 1);
});

test("a launch that fails for any other reason is not started again", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-exits-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const starts = join(directory, "starts");
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\necho $$ >> '${starts}'\nexit 1\n`, {mode: 0o755});
  const said = [];
  await assert.rejects(launchStudioBrowser({browserPath: fake, launchTimeoutMs: 5_000, onLaunchRetry: (line) => said.push(line)}), (error) => {
    assert.notEqual(error.code, "BROWSER_LAUNCH_TIMEOUT");
    return true;
  });
  assert.equal((await readFile(starts, "utf8")).trim().split("\n").length, 1);
  assert.deepEqual(said, []);
});

// A test's own timeout below two launches and their grace leaves the retry no time to work. `npm test` had a first run
// fail on one launch on 2026-11-04 (#33); a test's own bound shorter than this would still fail it, with another message.
test("a test that starts Chrome in its body leaves room for a retried launch", async () => {
  const room = 2 * (LAUNCH_TIMEOUT_MS + 5_000 + CLEANUP_TIMEOUT_MS) + 30_000;
  const checked = [];
  for (const folder of ["../integration/", "../web/"]) {
    const directory = new URL(folder, import.meta.url);
    for (const file of (await readdir(directory)).filter((name) => /\.test\.(mjs|ts)$/.test(name))) {
      for (const block of (await readFile(new URL(file, directory), "utf8")).split(/^(?=test\()/m).slice(1)) {
        if (!/launch(?:StudioBrowser|Chrome)\(|renderRecipe\(/.test(block)) continue;
        const own = /\{[^{}]*\btimeout: ([\d_]+)/.exec(block.split("\n")[0]);
        checked.push(file);
        if (own) assert.ok(Number(own[1].replaceAll("_", "")) >= room, `${file}: ${block.split("\n")[0].slice(0, 120)} has less than ${room} ms`);
      }
    }
  }
  assert.ok(checked.length >= 10, `found ${checked.length} tests; the split no longer finds them`);
});

test("every launched browser gets the switches for a reproducible raster", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  assert.deepEqual(REPRODUCIBLE_RASTER_ARGS, ["--disable-gpu", "--disable-threaded-animation"]);
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-args-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const argsFile = join(directory, "args");
  // Writes its arguments one per line, then exits: the launch fails, but the command line is on disk.
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n`, {mode: 0o755});
  for (const headed of [false, true]) {
    await assert.rejects(launchStudioBrowser({browserPath: fake, headed, launchTimeoutMs: 5_000}));
    const args = (await readFile(argsFile, "utf8")).split("\n");
    for (const expected of REPRODUCIBLE_RASTER_ARGS) assert.ok(args.includes(expected), `${expected}, headed: ${headed}, args: ${args.join(" ")}`);
  }
});

test("a close that never returns gives up at its deadline; a close that fails still counts as closed", async () => {
  const hung = {close: () => new Promise(() => {})};
  const started = Date.now();
  const result = await closeStudioBrowser(hung, {timeoutMs: 300});
  assert.equal(result.closed, false);
  assert.deepEqual(result.killed, [], "a browser without a launch marker has no process to kill");
  assert.ok(Date.now() - started >= 300 && Date.now() - started < 5_000, `gave up after ${Date.now() - started} ms`);
  assert.equal((await closeStudioBrowser({close: async () => {}}, {timeoutMs: 300})).closed, true);
  assert.equal((await closeStudioBrowser({close: async () => { throw new Error("Target closed"); }}, {timeoutMs: 300})).closed, true);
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
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  };
  return {directory, foreign, within, own: async () => (await readdir(directory)).filter((name) => !foreign.includes(name)).sort()};
}

// Keeps the launching process's stderr open from a session of its own, as a Chrome helper that outlives the kill of the
// browser's process group may: Playwright removes the folders only once stderr closes. It ends itself after 2 minutes.
const STDERR_HOLDER = `
import {spawn} from "node:child_process";
import {writeFileSync} from "node:fs";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], {detached: true, stdio: ["ignore", "ignore", "inherit"]});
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

test("a launched browser's artifacts folder and profile are found right after the launch, and a close in time does no cleanup of its own", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  assert.equal(CLEANUP_TIMEOUT_MS, 5_000);
  const temporary = await playwrightTemporary(t, "launch-folders");
  const {fake} = await flakyBrowser(t, 0);
  const {browser} = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 10_000, launchRetries: 0}));
  const found = launchFolders(browser);
  assert.equal(found?.temporary, temporary.directory);
  assert.deepEqual(found.folders.map((folder) => basename(folder).replace(/-[^-]+$/, "-")), ["playwright-artifacts-", "playwright_chromiumdev_profile-"], `Playwright's server object no longer names them: ${JSON.stringify(found)}`);
  for (const folder of found.folders) {
    assert.equal(dirname(folder), temporary.directory);
    assert.equal((await lstat(folder)).isDirectory(), true, `${folder} exists`);
  }
  assert.deepEqual(found.folders.map((folder) => basename(folder)).sort(), await temporary.own());
  const result = await closeStudioBrowser(browser);
  assert.deepEqual([result.closed, result.killed, result.cleanup], [true, [], undefined]);
  assert.deepEqual(await temporary.own(), [], "Playwright's own close removed them");
});

test("a launch under a relative TMPDIR records its temporary folder and its folders as absolute paths", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-relative");
  const {fake} = await flakyBrowser(t, 0);
  const relativeTemporary = relative(process.cwd(), temporary.directory);
  assert.equal(isAbsolute(relativeTemporary), false);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = relativeTemporary;
  let launched;
  try {
    launched = await launchStudioBrowser({browserPath: fake, launchTimeoutMs: 10_000, launchRetries: 0});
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
  assert.equal((await closeStudioBrowser(launched.browser)).closed, true);
});

test("a close that runs out of time removes its browser's folders when Playwright's cleanup does not, and leaves another browser's", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "close-cleanup");
  const fake = await unclosableBrowser(t, {held: true});
  const {browser} = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 10_000, launchRetries: 0}));
  const own = await temporary.own();
  assert.equal(own.length, 2, own.join(", "));
  const started = Date.now();
  const result = await closeStudioBrowser(browser, {timeoutMs: 300, cleanupTimeoutMs: 500});
  assert.ok(Date.now() - started < 5_000, `the close gave up after ${Date.now() - started} ms`);
  assert.equal(result.closed, false);
  assert.equal(result.killed.length, 1, "the browser found by its marker");
  assert.equal(result.cleanup.settled, false, "Playwright's close still waits for the helper holding stderr");
  assert.ok(result.cleanup.waitedMs >= 500, `waited ${result.cleanup.waitedMs} ms`);
  assert.deepEqual([[...result.cleanup.removed].sort(), result.cleanup.gone, result.cleanup.failed, result.cleanup.skipped], [own, [], [], []]);
  assert.deepEqual(await temporary.own(), [], "no folder of this browser is left");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
  assert.match(closeTimeoutDetail(result), /^killed PID \d+ after \d+ ms; Playwright's close still pending after \d+ ms; removed playwright-artifacts-\S+, playwright_chromiumdev_profile-\S+$/);
});

test("a close that runs out of time waits for Playwright's own cleanup and says it finished", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "close-finished");
  const fake = await unclosableBrowser(t, {held: false});
  const {browser} = await temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 10_000, launchRetries: 0}));
  const own = await temporary.own();
  const result = await closeStudioBrowser(browser, {timeoutMs: 300, cleanupTimeoutMs: 10_000});
  assert.equal(result.closed, false);
  assert.equal(result.cleanup.settled, true, "the kill let Playwright's close finish");
  assert.ok(result.cleanup.waitedMs < 10_000);
  assert.deepEqual([result.cleanup.removed, [...result.cleanup.gone].sort()], [[], own], "Playwright removed them before this module looked");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort());
  assert.match(closeTimeoutDetail(result), /^killed PID \d+ after \d+ ms; Playwright's close finished after \d+ ms; already gone playwright-artifacts-\S+, playwright_chromiumdev_profile-\S+$/);
});

/**
 * A browser that hangs at start and ignores SIGTERM, keeps its stderr open past a kill, and writes into its profile as
 * Chrome does, so Playwright's removal at its own timeout does not get rid of it. With `removedOnce`, the profile is
 * gone once between the loop's `mkdir` and its write.
 */
async function profileWritingBrowser(t, {removedOnce}) {
  const {directory, holder} = await holderDirectory(t, "sws-launch-held-");
  const fake = join(directory, "fake-chrome");
  // The write is an `echo`, not a `:`: `:` is a POSIX special builtin, and in /bin/sh a failed redirection on one ends
  // the whole shell. Playwright's removal between the `mkdir` and the write then ended this browser, no child was left
  // for `ps` to find, and the hint named no folder (#97).
  await writeFile(fake, `#!/bin/sh\ntrap '' TERM\nfor a in "$@"; do case "$a" in --user-data-dir=*) profile="\${a#--user-data-dir=}";; esac; done\n${holder}\nwhile :; do mkdir -p "$profile"; ${removedOnce ? '[ "$removed" ] || { rm -rf "$profile"; removed=1; }; ' : ""}echo > "$profile/Local State"; sleep 0.2; done\n`, {mode: 0o755});
  return fake;
}

/** Launches that browser until the launch runs out of time: the hint names the profile, and only that one is gone. */
async function assertProfileRemoved(t, {removedOnce}) {
  const temporary = await playwrightTemporary(t, "launch-cleanup");
  const fake = await profileWritingBrowser(t, {removedOnce});
  const started = Date.now();
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 1_000, launchRetries: 0, cleanupTimeoutMs: 500})), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assertNamesBothFolders(error.hint, "still pending");
    assert.match(error.hint, /; removed (?:playwright-artifacts-\S+, )?playwright_chromiumdev_profile-/);
    return true;
  });
  assert.ok(Date.now() - started < underLoad(15_000), `the launch failed after ${Date.now() - started} ms`);
  assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
}

test("a launch that runs out of time removes the profile of the Chrome it killed and says so, and leaves another browser's", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  await assertProfileRemoved(t, {removedOnce: false});
});

// On a loaded machine Playwright's removal lands there (#97). The fake removes the profile itself: a removal awaited from
// Playwright, at 1 s, missed the gap whenever the fake started later than that, and the test then proved nothing (#108).
test("a launch that runs out of time names the profile even when it was removed between the browser's mkdir and its write", {timeout: underLoad(30_000), skip: process.platform === "win32"}, async (t) => {
  await assertProfileRemoved(t, {removedOnce: true});
});

test("a launch whose Playwright timeout comes first names its folders", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-call-log");
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-silent-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  // Answers nothing on the pipe and exits at Browser.close: Playwright's own timeout (1 s) comes before this module's
  // deadline, Playwright closes the process, and ps finds no child.
  await writeFile(join(directory, "silent-chrome.mjs"), PIPE_CHROME.replace('output.write(JSON.stringify({id, result}) + "\\0");', ""));
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\nexec '${process.execPath}' '${join(directory, "silent-chrome.mjs")}' "$@"\n`, {mode: 0o755});
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 1_000, launchRetries: 0})), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assertNamesBothFolders(error.hint, "finished");
    return true;
  });
  assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
});

// On a real Chrome at load 15 to 26, a gate's hint said the launch finished and that no folder of it was named (#97).
test("a launch that settles only after the deadline names its folders", {timeout: underLoad(90_000), skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-late-settle");
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-late-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  // The main process exits at 2 s, after Playwright's own timeout (1 s), and a helper holds its stderr until 8 s, past
  // this module's deadline (6 s): ps finds no child, and Playwright's launch rejects only during the cleanup wait. That
  // wait ends as soon as it does, so its limit is far above what is needed.
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, "#!/bin/sh\nsleep 8 &\nexec sleep 2\n", {mode: 0o755});
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 1_000, launchRetries: 0, cleanupTimeoutMs: PATIENT_CLEANUP_MS})), (error) => {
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
 * the test had removed its folder, and the folder came back (#117).
 */
function profileWrittenAgain(t) {
  const original = fs.promises.rm;
  const writer = {removals: 0, writes: 0, stop: false};
  fs.promises.rm = async (path, ...rest) => {
    await original(path, ...rest);
    if (!basename(path).startsWith("playwright_chromiumdev_profile-")) return;
    writer.removals += 1;
    if (writer.stop) return;
    fs.mkdirSync(path, {recursive: true});
    fs.writeFileSync(join(path, "Local State"), "x");
    writer.writes += 1;
  };
  t.after(() => { fs.promises.rm = original; });
  return writer;
}

test("a launch still pending as the wait ends, with no process of it left, removes the profile that a helper wrote again", {timeout: underLoad(60_000), skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-orphan-helper");
  const directory = await mkdtemp(join(tmpdir(), "sws-launch-orphan-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  // Playwright times out at `launchTimeoutMs`, once it has made the folders, here later than the 1 s this launch had, and
  // removes them. The main process exits 1 s
  // later, and a helper holds the stderr past this module's deadline, 5 s after that timeout, and its wait: ps finds no
  // child, and no error comes.
  const launchTimeoutMs = chromeTimeout(1_000);
  slowFolders(t, "playwright-artifacts-", 1_200, 1);
  const fake = join(directory, "fake-chrome");
  await writeFile(fake, `#!/bin/sh\necho $$ > '${join(directory, "pid")}'\nsleep 90 &\nexec sleep ${launchTimeoutMs / 1_000 + 1}\n`, {mode: 0o755});
  const writer = profileWrittenAgain(t);
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs, launchRetries: 0, cleanupTimeoutMs: underLoad(500)})), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assertNamesBothFolders(error.hint, "still pending");
    assert.match(error.hint, /; removed (?:playwright-artifacts-\S+, )?playwright_chromiumdev_profile-/);
    return true;
  });
  writer.stop = true;
  assert.equal(writer.writes, 1, "the profile was there again after Playwright's own removal");
  assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
  // The helper's end lets Playwright's close finish, with one more removal: nothing may write after it.
  process.kill(-Number(await readFile(join(directory, "pid"), "utf8")), "SIGKILL");
  await eventually(() => assert.equal(writer.removals, 2), "Playwright's removal after the helper's end", 5_000);
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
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

test("a launch that runs out of time while Playwright still makes its folders waits for them and removes both, and leaves those of a launch beside it", {timeout: underLoad(60_000), skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-slow-folders");
  const [hung, working] = [await flakyBrowser(t, 99), await flakyBrowser(t, 0)];
  const slow = slowFolders(t, "playwright-artifacts-", 1_500);
  launchTogether(t, 2);
  const [failed, beside] = await temporary.within(() => Promise.allSettled([
    launchStudioBrowser({browserPath: hung.fake, launchTimeoutMs: 300, launchRetries: 0, cleanupTimeoutMs: 20_000}),
    launchStudioBrowser({browserPath: working.fake, launchTimeoutMs: 20_000, launchRetries: 0})
  ]));
  assert.equal(slow.made, 2);
  assert.equal(failed.reason?.code, "BROWSER_LAUNCH_TIMEOUT");
  assertNamesBothFolders(failed.reason.hint, "finished");
  assert.equal(beside.status, "fulfilled", String(beside.reason));
  const {browser} = beside.value;
  assert.deepEqual(await temporary.own(), launchFolders(browser).folders.map((folder) => basename(folder)).sort(), "only the other launch's folders are left");
  assert.equal((await closeStudioBrowser(browser)).closed, true);
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
});

test("a launch whose folders are not made yet as the wait ends removes both once they are", {timeout: underLoad(60_000), skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-late-folders");
  const {fake} = await flakyBrowser(t, 99);
  const slow = slowFolders(t, "playwright_chromiumdev_profile-", 3_000);
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 300, launchRetries: 0, cleanupTimeoutMs: 200})), (error) => {
    assert.equal(error.code, "BROWSER_LAUNCH_TIMEOUT");
    assert.match(error.hint, /; Playwright's launch still pending after \d+ ms; no folder of it was named\.$/);
    return true;
  });
  assert.equal(slow.made, 0, "the wait ended before Playwright made the profile");
  for (let attempt = 0; attempt < 200 && (slow.made === 0 || (await temporary.own()).length); attempt += 1) await sleep(100);
  assert.equal(slow.made, 1);
  assert.deepEqual(await temporary.own(), [], "no folder of this launch is left");
  assert.deepEqual((await readdir(temporary.directory)).sort(), [...temporary.foreign].sort(), "another browser's folders survive");
});

test("a launch whose folders cannot be made fails with Playwright's error and no unhandled rejection", {timeout: 30_000, skip: process.platform === "win32"}, async (t) => {
  const temporary = await playwrightTemporary(t, "launch-no-folders");
  const {fake} = await flakyBrowser(t, 0);
  await rm(temporary.directory, {recursive: true});
  await assert.rejects(temporary.within(() => launchStudioBrowser({browserPath: fake, launchTimeoutMs: 10_000, launchRetries: 0})), /ENOENT.*playwright-artifacts-/);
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
