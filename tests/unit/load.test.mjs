import assert from "node:assert/strict";
import {readFile, readdir} from "node:fs/promises";
import test from "node:test";

import {CLEANUP_TIMEOUT_MS, LAUNCH_RETRIES, LAUNCH_TIMEOUT_MS} from "../../dist/capture/browser.js";
import {chromeTimeout, eventually, underLoad, withinLoad} from "./load.mjs";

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

/**
 * What is wrong with the timeouts of the tests in `directory`'s files ending in `suffix`, and how many tests it read.
 * `select` picks the tests to check by their name as written; `startsChrome` says, from a test's block, whether it
 * starts Chrome and so needs a `chromeTimeout(ms)` that leaves room for a retried launch; `inBody` also refuses a
 * literal non-zero `timeout:` anywhere in a test's block (a Playwright wait whose deadline `withinLoad` should own).
 */
async function timeoutProblems(directory, suffix, {select = () => true, startsChrome, inBody = false}) {
  // The 5_000 is the launcher's unexported LAUNCH_GRACE_MS; the 30 s are for the test itself.
  const room = (LAUNCH_RETRIES + 1) * (LAUNCH_TIMEOUT_MS + 5_000 + CLEANUP_TIMEOUT_MS) + 30_000;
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
    startsChrome: (block) => /\b(?:detectBrowser|launchStudioBrowser|renderRecipe)\(/.test(block),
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
    inBody: true,
  });
  assert.deepEqual(wrong, []);
  assert.ok(found >= 12, `found ${found} [browser] tests; the search no longer finds them`);
});
