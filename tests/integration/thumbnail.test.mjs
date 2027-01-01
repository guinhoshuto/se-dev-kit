// Headless Chrome never answers the screenshot of a page under 88 px tall once the page has been idle for a few hundred
// ms. A thumbnail shorter than that failed only when a loaded machine made the gap between its image's decode and its
// screenshot that long: 7 times in the test history (#97). The wait below makes that gap on every run.
import assert from "node:assert/strict";
import {mkdir, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import test from "node:test";

import {closeStudioBrowser, detectBrowser} from "../../dist/capture/browser.js";
import {encodePng} from "../../dist/capture/png.js";
import {renderRecipe, renderThumbnail} from "../../dist/capture/renderer.js";
import {loadProject} from "../../dist/config/load.js";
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

/**
 * The browser, except that the window of each page it opens changes its size once the page's images are there, right
 * before the product takes the screenshot, as the window of a fresh Chrome's first page does now and then: 3 of 156
 * thumbnails of 80x60 repeated their top 33 rows (#129). Without a wait for what the page draws next, 24 of 25 did here.
 */
const resizingBrowser = (browser) => new Proxy(browser, {get: (target, name) => {
  const value = Reflect.get(target, name);
  if (name !== "newPage") return typeof value === "function" ? value.bind(target) : value;
  return async (options) => {
    const page = await browser.newPage(options);
    const cdp = await page.context().newCDPSession(page);
    const {windowId} = await cdp.send("Browser.getWindowForTarget");
    const {width, height} = options.viewport;
    const thenResize = (act) => async (...args) => {
      const result = await act(...args);
      for (const bounds of [{width, height: height + 280}, {width, height}]) await cdp.send("Browser.setWindowBounds", {windowId, bounds});
      return result;
    };
    const locator = page.locator.bind(page);
    page.locator = (selector) => {
      const images = locator(selector);
      return {evaluate: thenResize(images.evaluate.bind(images)), evaluateAll: thenResize(images.evaluateAll.bind(images))};
    };
    return page;
  };
}});

test("a thumbnail whose window changed its size right before the screenshot has the source's exact pixels", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  t.after(() => closeStudioBrowser(browser));
  // At 120 px and above the page has the thumbnail's own height, and its lower rows are the ones at risk.
  for (const [width, height] of [[80, 60], [80, 120], [80, 60], [80, 120]]) {
    const source = rowsPng(width, height);
    const {directory, path} = await thumbnailFolder(t, source);
    const target = join(directory, "thumb.png");
    await renderThumbnail(resizingBrowser(browser), path, directory, target, {width, height, fit: "fill"}, new Set());
    const [expected, actual] = [decodePng(source), decodePng(await readFile(target))];
    assert.deepEqual([actual.width, actual.height], [width, height]);
    const firstWrong = Array.from({length: height}, (_, y) => y).find((y) => !actual.pixels.subarray(y * width * 4, (y + 1) * width * 4).equals(expected.pixels.subarray(y * width * 4, (y + 1) * width * 4)));
    assert.equal(firstWrong, undefined, `the first wrong row of ${width}x${height}`);
  }
});

test("a contact sheet whose window changed its size right before the screenshot is the same sheet", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const {directory} = await thumbnailFolder(t, rowsPng(8, 8));
  const root = join(directory, "widget");
  await mkdir(root);
  await Promise.all([["html", '<div id="block"></div>'], ["css", "#block{width:320px;height:240px;background:linear-gradient(#e0402a,#2a40e0)}"], ["js", ""], ["json", "{}"]].map(([type, text]) => writeFile(join(root, `widget.${type}`), text)));
  const project = await loadProject({inputDirectory: root});
  project.scenes.push({id: "block", filePath: "", value: {schemaVersion: 1, id: "block", name: "Block", viewport: {width: 320, height: 240}, output: {width: 320, height: 240, format: "png"}}});
  const recipe = {schemaVersion: 1, id: "sheet", name: "Sheet", scenes: ["block"], outputs: {screenshots: true, contactSheet: true}};
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  t.after(() => closeStudioBrowser(browser));
  const sheets = [];
  for (const [index, used] of [browser, resizingBrowser(browser), resizingBrowser(browser), resizingBrowser(browser)].entries()) {
    const outputRoot = join(directory, `out-${index}`);
    const {manifestPath} = await renderRecipe(project, recipe, {outputRoot, browser: {browser: used, detection}});
    const {contactSheet} = JSON.parse(await readFile(manifestPath, "utf8"));
    sheets.push(decodePng(await readFile(join(outputRoot, contactSheet.file))));
  }
  const [plain, ...resized] = sheets;
  const stride = plain.width * 4;
  for (const sheet of resized) {
    assert.deepEqual([sheet.width, sheet.height], [plain.width, plain.height]);
    const firstWrong = Array.from({length: plain.height}, (_, y) => y).find((y) => !sheet.pixels.subarray(y * stride, (y + 1) * stride).equals(plain.pixels.subarray(y * stride, (y + 1) * stride)));
    assert.equal(firstWrong, undefined, "the first row that differs");
  }
});
