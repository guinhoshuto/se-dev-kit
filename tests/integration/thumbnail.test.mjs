// Headless Chrome never answers the screenshot of a page under 88 px tall once the page has been idle for a few hundred
// ms. A thumbnail shorter than that failed only when a loaded machine made the gap between its image's decode and its
// screenshot that long: 7 times in the test history (#97). The wait below makes that gap on every run.
import assert from "node:assert/strict";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import test from "node:test";

import {closeStudioBrowser, detectBrowser} from "../../dist/capture/browser.js";
import {encodePng} from "../../dist/capture/png.js";
import {renderThumbnail} from "../../dist/capture/renderer.js";
import {decodePng} from "../../scripts/verify-hosted.mjs";
import {chromeTimeout} from "../unit/load.mjs";
import {launchChrome} from "./launch-chrome.mjs";

const IDLE_MS = 1_500;

/** An RGB PNG in which every row, and every column, has a color of its own. */
function rowsPng(width, height) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) pixels.set([y * 2, 255 - y * 2, x * 2], (y * width + x) * 3);
  return encodePng(width, height, 3, pixels);
}

/** The browser, except that each page is left idle for IDLE_MS before its screenshot. */
const idleBrowser = (browser) => ({
  newPage: async (options) => {
    const page = await browser.newPage(options);
    const screenshot = page.screenshot.bind(page);
    page.screenshot = async (shot) => {
      await sleep(IDLE_MS);
      return screenshot(shot);
    };
    return page;
  }
});

async function thumbnailFolder(t, source) {
  const directory = await mkdtemp(join(tmpdir(), "sws-thumbnail-chrome-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const path = join(directory, "source.png");
  await writeFile(path, source);
  return {directory, path};
}

test("a thumbnail shorter than 88 px comes out at its exact size from a page left idle before the screenshot", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const {directory, path} = await thumbnailFolder(t, rowsPng(120, 90));
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  t.after(() => closeStudioBrowser(browser));
  for (const [width, height] of [[64, 48], [80, 60]]) {
    const target = join(directory, `thumb-${height}.png`);
    await renderThumbnail(idleBrowser(browser), path, directory, target, {width, height}, new Set());
    const image = decodePng(await readFile(target));
    assert.deepEqual([image.width, image.height], [width, height]);
  }
});

test("a thumbnail of the source's own size has the source's exact pixels, down to its bottom row", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const [width, height] = [80, 60];
  const source = rowsPng(width, height);
  const {directory, path} = await thumbnailFolder(t, source);
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  t.after(() => closeStudioBrowser(browser));
  const target = join(directory, "thumb.png");
  await renderThumbnail(browser, path, directory, target, {width, height, fit: "fill"}, new Set());
  const [expected, actual] = [decodePng(source), decodePng(await readFile(target))];
  assert.deepEqual([actual.width, actual.height], [width, height]);
  const row = (image, y) => [...image.pixels.subarray(y * width * 4, (y + 1) * width * 4)];
  for (let y = height - 1; y >= 0; y -= 1) assert.deepEqual(row(actual, y), row(expected, y), `row ${y}`);
});
