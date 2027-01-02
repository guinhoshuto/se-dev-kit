import assert from "node:assert/strict";
import {readFile, readdir} from "node:fs/promises";
import test from "node:test";

import {CLEANUP_TIMEOUT_MS, LAUNCH_RETRIES, LAUNCH_TIMEOUT_MS} from "../../dist/capture/browser.js";
import {busyLoad, chromeTimeout, eventually, growingLimit, stallableClock, underLoad, watchTimers, withinLoad} from "./load.mjs";

test("underLoad keeps a deadline below one runnable process per core", () => {
  assert.equal(underLoad(2500, {load: 0, cores: 8}), 2500);
  assert.equal(underLoad(2500, {load: 5.5, cores: 8}), 2500);
  assert.equal(underLoad(2500, {load: 8, cores: 8}), 2500);
});

test("underLoad stretches a deadline by the load per core: 3x at the machine check's limit, 25x at 2026-11-20's load", () => {
  assert.equal(underLoad(10_000, {load: 24, cores: 8}), 30_000, "3 per core, where the machine check says busy");
  assert.equal(underLoad(10_000, {load: 200, cores: 8}), 250_000, "the load that stopped the gate at unit (issue #50)");
  assert.equal(underLoad(1000, {load: 10, cores: 3}), 3334, "a fraction rounds up");
});

test("underLoad reads the machine's load and cores when none are given, and never shortens", () => {
  const ms = underLoad(1000);
  assert.ok(Number.isInteger(ms) && ms >= 1000, `got ${ms}`);
});

/** Lets `ms` pass on mocked timers, then the promises they settled. */
async function pass(t, ms) {
  t.mock.timers.tick(ms);
  await new Promise((resolve) => setImmediate(resolve));
}

test("withinLoad gives the promise's value or its own error, and leaves no timer behind", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let reads = 0;
  const read = () => { reads += 1; return {load: 0, cores: 8}; };
  assert.equal(await withinLoad(Promise.resolve("value"), "the wait", 1000, {read}), "value");
  await assert.rejects(withinLoad(Promise.reject(new Error("its own")), "the wait", 1000, {read}), {message: "its own"});
  await pass(t, 10_000);
  assert.equal(reads, 2, "one reading per wait: no timer fired after its wait ended");
});

test("withinLoad reads the load again when its timer fires, and waits on while the limit has moved further", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let load = 11.1;
  let error;
  withinLoad(new Promise(() => {}), "closing the browser", 5_000, {read: () => ({load, cores: 8})}).catch((caught) => { error = caught; });
  load = 18.9;
  await pass(t, 6_938);
  assert.equal(error, undefined, "still waiting past the limit read at load 11.1");
  load = 12;
  await pass(t, 4_875);
  assert.equal(error?.message, "closing the browser timed out after 11813ms (load 11.1 when the wait began, 12.0 when it ended, 8 cores)");
});

test("eventually returns once its check passes, and keeps trying as long as the highest load read allows", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"]});
  let load = 4;
  let passes = false;
  const check = () => { assert.ok(passes, "not yet"); return "done"; };
  const read = () => ({load, cores: 8});
  const standing = (promise) => {
    const state = {now: "pending"};
    promise.then((value) => { state.now = value; }, (error) => { state.now = error.message; });
    return state;
  };
  const slow = standing(eventually(check, "the title", 1000, {read}));
  load = 24;
  await pass(t, 2_900);
  assert.equal(slow.now, "pending", "past the limit of load 4");
  passes = true;
  await pass(t, 20);
  assert.equal(slow.now, "done");

  passes = false;
  const hung = standing(eventually(check, "the title", 1000, {read}));
  await pass(t, 20);
  load = 0;
  await pass(t, 2_900);
  assert.equal(hung.now, "pending", "a falling load does not shorten it");
  await pass(t, 100);
  assert.equal(hung.now, "the title timed out after 3000ms: not yet");
});

test("chromeTimeout counts at least 3 per core, the machine check's limit, and grows above it", () => {
  assert.equal(chromeTimeout(120_000, {load: 0, cores: 8}), 360_000);
  assert.equal(chromeTimeout(120_000, {load: 9.6, cores: 8}), 360_000, "the load of 2026-12-20, where 3x a fixed 120 s was needed");
  assert.equal(chromeTimeout(120_000, {load: 24, cores: 8}), 360_000);
  assert.equal(chromeTimeout(120_000, {load: 200, cores: 8}), 3_000_000);
  assert.ok(chromeTimeout(1000) >= 3000, "from the machine's own load");
});

test("busyLoad reads at least 3 per core for a wait, and the machine's own load above that", async () => {
  assert.deepEqual(busyLoad({load: 9.6, cores: 8}), {load: 24, cores: 8});
  assert.deepEqual(busyLoad({load: 57, cores: 8}), {load: 57, cores: 8});
  const {load, cores} = busyLoad();
  assert.ok(load >= 3 * cores, `load ${load} on ${cores} cores`);
});

test("stallableClock moves Date.now on by each stall and puts it back after the test", async (t) => {
  const own = Date.now;
  const hooks = [];
  const {stall} = stallableClock({after: (hook) => hooks.push(hook)});
  t.after(() => { Date.now = own; });
  const before = Date.now();
  stall(60_000);
  stall(5_000);
  assert.ok(Date.now() - before >= 65_000);
  for (const hook of hooks) hook();
  assert.equal(Date.now, own);
});

test("watchTimers takes a stall off every timer, says which ones ran out, and puts setTimeout back after the test", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const own = globalThis.setTimeout;
  const hooks = [];
  const order = [];
  const {fired} = watchTimers({after: (hook) => hooks.push(hook)}, {stallMs: 5_000, onFired: (ms) => order.push(`fired ${ms}`)});
  setTimeout((value) => order.push(value), 5_000, "the limit the stall used up");
  setTimeout((value) => order.push(value), 6_000, "the limit 1 s above it");
  clearTimeout(setTimeout(() => order.push("cleared"), 5_500));
  await pass(t, 0);
  assert.deepEqual(order, ["fired 5000", "the limit the stall used up"]);
  await pass(t, 999);
  assert.deepEqual(fired, [5_000]);
  await pass(t, 1);
  assert.deepEqual(fired, [5_000, 6_000], "each by the delay it was set with, without the one that was cleared");
  assert.equal(order.at(-1), "the limit 1 s above it");
  for (const hook of hooks) hook();
  assert.equal(globalThis.setTimeout, own);
});

test("growingLimit doubles the limit until the attempt proves something, and says so when none of them did", async () => {
  const at = {load: 7.4, cores: 8};
  const given = [];
  await growingLimit(async (limitMs) => given.push(limitMs) === 3, "the process acted", 1_000, {at});
  assert.deepEqual(given, [3_000, 6_000, 12_000], "from 3x, whatever the load average says, and no further than it has to");
  await assert.rejects(growingLimit(async () => false, "the process acted", 1_000, {at}), {message: "the process acted in none of 4 attempts, with limits of 3000, 6000, 12000, 24000 ms"});
  await assert.rejects(growingLimit(async () => { throw new Error("its own"); }, "the process acted", 1_000, {at}), {message: "its own"}, "an assertion that fails is not tried again");
});

/**
 * What is wrong with the timeouts of the tests in `directory`'s files ending in `suffix`, and how many tests it read.
 * `select` picks the tests to check by their name as written; `startsChrome` says, from a test's block, whether it
 * starts Chrome and so needs a `chromeTimeout(ms)` that leaves room for a retried launch; `inBody` also refuses a
 * literal non-zero `timeout:` anywhere in a test's block (a Playwright wait whose deadline `withinLoad` should own).
 * `startMs` is the limit of one start of Chrome on an idle machine.
 */
async function timeoutProblems(directory, suffix, {select = () => true, startsChrome, startMs, inBody = false}) {
  // The 5_000 is the launcher's unexported LAUNCH_GRACE_MS; the 30 s are for the test itself.
  const room = (LAUNCH_RETRIES + 1) * (startMs + 5_000 + CLEANUP_TIMEOUT_MS) + 30_000;
  const wrong = [];
  let found = 0;
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(suffix))) {
    const source = await readFile(new URL(file, directory), "utf8");
    const starts = [...source.matchAll(/^[ \t]*(?:await )?(?:t\.)?test(?:\.\w+)?\(/gm)].map(({index}) => index);
    for (const [order, start] of starts.entries()) {
      const block = source.slice(start, starts[order + 1]);
      const where = `${file}:${source.slice(0, start).split("\n").length}`;
      // The test's name, and what stands between it and its function's arrow: the options, on one line or many.
      const parsed = /\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1([^]*?)=>/.exec(block);
      if (parsed === null) { wrong.push(`${where} does not read as test(name, options, () => …)`); continue; }
      const [, , name, options] = parsed;
      if (!select(name)) continue;
      found += 1;
      if (/\btimeout:\s*[\d.]/.test(options)) wrong.push(`${where} has a fixed timeout; use chromeTimeout(ms) of tests/unit/load.mjs`);
      if (inBody && [...block.matchAll(/\btimeout:\s*([\d_.]+)/g)].some(([, ms]) => Number(ms.replaceAll("_", "")) !== 0)) {
        wrong.push(`${where} waits with a fixed timeout in its body; give the wait timeout: 0 and wrap it in withinLoad`);
      }
      if (!startsChrome(block)) continue;
      if (!/\btimeout:/.test(options)) wrong.push(`${where} starts Chrome under the runner's fixed 120 s; give it chromeTimeout(ms)`);
      const base = /\btimeout: chromeTimeout\(([\d_]+)\)/.exec(options)?.[1].replaceAll("_", "");
      if (base && chromeTimeout(Number(base), {load: 0, cores: 8}) < room) wrong.push(`${where} has less than ${room} ms on an idle machine`);
    }
  }
  return {wrong, found};
}

// Issue #91: 17 of the 19 integration files gave their tests a fixed timeout, and one of them stopped the gate.
test("no integration test has a fixed timeout, and one that starts Chrome in its body leaves room for a retried launch", async () => {
  const {wrong, found} = await timeoutProblems(new URL("../integration/", import.meta.url), ".test.mjs", {
    startsChrome: (block) => /\b(?:detectBrowser|launchStudioBrowser|launchChrome|renderRecipe)\(/.test(block),
    // tests/integration/launch-chrome.mjs
    startMs: chromeTimeout(LAUNCH_TIMEOUT_MS, {load: 0, cores: 8}),
  });
  assert.deepEqual(wrong, []);
  assert.ok(found >= 130, `found ${found} tests; the search no longer finds them`);
});

// Issue #92: the 12 [browser] tests of tests/web, the web:browser suite, still had fixed timeouts after #91. Every one
// starts Chrome, by that suite's convention.
test("no [browser] test in tests/web has a fixed timeout, and each leaves room for a retried launch", async () => {
  const {wrong, found} = await timeoutProblems(new URL("../web/", import.meta.url), ".test.ts", {
    select: (name) => name.startsWith("[browser] "),
    startsChrome: () => true,
    startMs: LAUNCH_TIMEOUT_MS,
    inBody: true,
  });
  assert.deepEqual(wrong, []);
  assert.ok(found >= 12, `found ${found} [browser] tests; the search no longer finds them`);
});

/** Each line of a file in `folders` that `unwanted` picks, as `file:line`, and how many lines `wanted` matches. */
async function linesOf(folders, unwanted, wanted) {
  const found = {unwanted: [], wanted: 0};
  for (const folder of folders) {
    const directory = new URL(folder, import.meta.url);
    for (const file of (await readdir(directory)).filter((name) => /\.(?:mjs|ts)$/.test(name))) {
      for (const [index, line] of (await readFile(new URL(file, directory), "utf8")).split("\n").entries()) {
        if (unwanted(line, file)) found.unwanted.push(`${file}:${index + 1}`);
        if (wanted.test(line)) found.wanted += 1;
      }
    }
  }
  return found;
}

// Issue #117: in a hook, a bare `browser.close()` that never answered used up the runner's 120 s and left Chrome running,
// so a test that had passed failed, and the suite with it.
test("no test closes Chrome without a limit: closeStudioBrowser kills one that does not answer", async () => {
  // browser.test.mjs puts a limit of its own around the one close it makes itself. closeStudioBrowser kills only a Chrome
  // that launchStudioBrowser started, so no test starts one another way.
  const {unwanted, wanted} = await linesOf(["../integration/", "../web/"], (line) => /\bbrowser\.close\(\)|\bchromium\.launch/.test(line.replace("waits.browserClose(browser.close())", "")), /\bcloseStudioBrowser\(/);
  assert.deepEqual(unwanted, []);
  assert.ok(wanted >= 40, `found ${wanted} closes; the search no longer finds them`);
});

// Issue #117: seven tests of one run missed the product's fixed 30 s, twice each.
test("an integration test starts Chrome with launchChrome, whose limit follows the load", async () => {
  // A `before` hook has 120 s, less than two starts of launchChrome may take, and the dispatch test has a wait of its own.
  const exempt = (line, file) => file === "launch-chrome.mjs" || /^se-editor-(?:account|update\.test)\.mjs$/.test(file) || line.includes("waits.launch(launchStudioBrowser(");
  const {unwanted, wanted} = await linesOf(["../integration/"], (line, file) => /\blaunchStudioBrowser\(/.test(line) && !exempt(line, file), /\blaunchChrome\(/);
  assert.deepEqual(unwanted, []);
  assert.ok(wanted >= 30, `found ${wanted} starts; the search no longer finds them`);
  // The render helper of font-readiness, where three of the seven were, hands renderRecipe a Chrome started that way.
  assert.match(await readFile(new URL("../integration/font-readiness.test.mjs", import.meta.url), "utf8"), /const chrome = await launchChrome\([^]*?renderRecipe\([^]*?\bbrowser: chrome,/);
});

// Issue #133: limits of 0.5 to 20 s in the launch and close tests ran out in stalls that the load average does not show.
test("no launch, close or test of browser-lifecycle.test.mjs has a limit that is a number of its own", async () => {
  const source = await readFile(new URL("./browser-lifecycle.test.mjs", import.meta.url), "utf8");
  const limits = [...source.matchAll(/\b(?:timeout|timeoutMs|launchTimeoutMs|cleanupTimeoutMs|limitMs)(?:: |\(\) \{ return )([^,;}]+)/g)];
  const fixed = limits.filter(([, value]) => /^[\d.]/.test(value)).map(({0: limit, index}) => `line ${source.slice(0, index).split("\n").length}: ${limit}`);
  assert.deepEqual(fixed, [], "use patience(), growingLimit or RUNS_OUT_MS");
  assert.ok(limits.length >= 30, `found ${limits.length} limits; the search no longer finds them`);
  assert.doesNotMatch(source, /attempt < \d+ &&/, "a wait is bounded by time, never by a count of polls");
});
