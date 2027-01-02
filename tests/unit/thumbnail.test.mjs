// The thumbnail's page and its screenshot's deadline, on a fake browser (#97). The real Chrome that never answers a
// short, idle page is in tests/integration/thumbnail.test.mjs.
import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {MIN_PAGE_HEIGHT} from "../../dist/capture/browser.js";
import {withinLoad} from "../../dist/capture/load-deadline.js";
import {renderThumbnail} from "../../dist/capture/renderer.js";

/**
 * Renders one thumbnail on a fake browser. `answer` stands in for the page's screenshot: it gets the options and a
 * promise that rejects once the page closes, as a pending Playwright screenshot does. By default it answers at once.
 */
async function thumbnailOn(t, thumbnail, {answer = () => undefined, ...deadline} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "sws-thumbnail-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const source = join(directory, "source.png");
  const target = join(directory, "thumb.png");
  await writeFile(source, "source");
  const seen = {html: "", closed: false, waits: []};
  let close;
  const closing = new Promise((_, reject) => { close = () => reject(new Error("Target page has been closed")); });
  closing.catch(() => {});
  const page = {
    setContent: async (html) => { seen.html = html; },
    locator: () => ({evaluate: async () => {}}),
    evaluate: async () => { await new Promise((resolve) => setImmediate(resolve)); seen.waits.push("frames drawn"); },
    screenshot: async (options) => {
      seen.waits.push("screenshot");
      seen.screenshot = options;
      await answer(options, closing);
      await writeFile(options.path, "thumbnail");
    },
    close: async () => { seen.closed = true; close(); }
  };
  const browser = {newPage: async (options) => { seen.page = options; return page; }};
  let error;
  await renderThumbnail(browser, source, directory, target, thumbnail, new Set(), deadline).catch((caught) => { error = caught; });
  return {...seen, error, written: await readFile(target, "utf8").catch(() => null)};
}

test("a thumbnail's page is never shorter than MIN_PAGE_HEIGHT, and its screenshot is clipped to the thumbnail", async (t) => {
  for (const [width, height] of [[64, 48], [80, 60], [100, MIN_PAGE_HEIGHT - 1]]) {
    const {error, page, html, screenshot, written} = await thumbnailOn(t, {width, height});
    assert.equal(error, undefined);
    assert.deepEqual(page.viewport, {width, height: MIN_PAGE_HEIGHT}, `the page of a ${width}x${height} thumbnail`);
    assert.deepEqual(screenshot.clip, {x: 0, y: 0, width, height});
    assert.match(html, new RegExp(`img\\{[^}]*height:${height}px`), "the image is as tall as the thumbnail, not as the page");
    assert.equal(written, "thumbnail");
  }
});

test("a thumbnail taller than MIN_PAGE_HEIGHT keeps its own viewport", async (t) => {
  const {error, page, screenshot} = await thumbnailOn(t, {width: 640, height: 360});
  assert.equal(error, undefined);
  assert.deepEqual(page.viewport, {width: 640, height: 360});
  assert.deepEqual(screenshot.clip, {x: 0, y: 0, width: 640, height: 360});
});

test("a thumbnail's screenshot waits until the page has drawn its frames", async (t) => {
  const {error, waits} = await thumbnailOn(t, {width: 80, height: 60});
  assert.equal(error, undefined);
  assert.deepEqual(waits, ["frames drawn", "screenshot"]);
});

test("a thumbnail's screenshot has no fixed Playwright timeout", async (t) => {
  const {error, screenshot} = await thumbnailOn(t, {width: 640, height: 360});
  assert.equal(error, undefined);
  assert.equal(screenshot.timeout, 0);
});

test("a thumbnail's screenshot that answers after its limit still succeeds when the load rose meanwhile", async (t) => {
  let reads = 0;
  let raised;
  const rose = new Promise((resolve) => { raised = resolve; });
  // Load 1 per core when the wait begins, so its first timer fires at 20 ms; by then it is 100,000, and the limit 2,000 s.
  const read = () => {
    reads += 1;
    if (reads > 1) raised();
    return {load: reads > 1 ? 800_000 : 8, cores: 8};
  };
  const {error, written, closed} = await thumbnailOn(t, {width: 64, height: 48}, {answer: () => rose, limitMs: 20, read});
  assert.equal(error, undefined);
  assert.equal(reads, 2, "the screenshot answered only after the first limit was over");
  assert.equal(written, "thumbnail");
  assert.equal(closed, true);
});

test("a thumbnail's screenshot that never answers fails with THUMBNAIL_TIMEOUT, naming the load, and closes the page", async (t) => {
  const loads = [16, 12];
  const read = () => ({load: loads.length > 1 ? loads.shift() : loads[0], cores: 8});
  const {error, written, closed} = await thumbnailOn(t, {width: 64, height: 48}, {answer: (_, closing) => closing, limitMs: 20, read});
  assert.equal(error?.code, "THUMBNAIL_TIMEOUT");
  assert.equal(error.message, "Chrome did not answer the 64x48 thumbnail's screenshot within 0.04 s (load 16.0 when the wait began, 12.0 when it ended, 8 cores).");
  assert.match(error.hint, /wait, and retry/);
  assert.equal(closed, true, "the page is closed");
  assert.equal(written, null, "no thumbnail is left at the target");
});

test("withinLoad passes on the promise's own error, and leaves no timer behind", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let reads = 0;
  const options = {read: () => { reads += 1; return {load: 0, cores: 8}; }, expired: () => new Error("expired")};
  assert.equal(await withinLoad(Promise.resolve("value"), 1_000, options), "value");
  await assert.rejects(withinLoad(Promise.reject(new Error("its own")), 1_000, options), {message: "its own"});
  t.mock.timers.tick(10_000);
  assert.equal(reads, 2, "one reading per wait: no timer fired after its wait ended");
});
