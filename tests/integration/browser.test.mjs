import assert from "node:assert/strict";
import {mkdtemp, mkdir, rm, writeFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {syncBuiltinESMExports} from "node:module";
import os, {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {
  CLEANUP_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  closeStudioBrowser,
  LAUNCH_RETRIES,
  LAUNCH_TIMEOUT_MS,
  createIsolatedContext,
  detectBrowser,
  launchStudioBrowser
} from "../../dist/capture/browser.js";
import {loadProject} from "../../dist/config/load.js";
import {SETTLE_DEADLINE_MS, captureHostDispatch, captureHostUpdateFields, frameEvents, openScene} from "../../dist/scenarios/runner.js";
import {createDefaultScene} from "../../dist/scenarios/state.js";
import {startStudioServer} from "../../dist/server/server.js";
import {busyLoad, chromeTimeout, withinLoad} from "../unit/load.mjs";
import {launchChrome} from "./launch-chrome.mjs";

const exampleRoot = fileURLToPath(new URL("../../examples/basic-chat/", import.meta.url));

// The dispatch test's waits: what each one waits for, and its deadline on an idle machine. `withinLoad` stretches it by
// the load when the wait begins and again when it would expire, so no deadline is computed ahead of its wait. A fixed
// 5 s for Chrome to close stopped the gate at load 18.9 on 8 cores (#80), and so did one stretched only by the load
// read at the start of the test (#91). No wait for Chrome is shorter than the product's own deadlines: the closes match
// closeStudioBrowser's close and cleanup; the scene outlasts Playwright's 30 s for its navigation, the 10 s of a
// widget's default `ready` and the settle; and the launch outlasts both attempts of the launcher with their grace (the
// 5_000 is its unexported LAUNCH_GRACE_MS) and cleanup, plus room for the kill and the folder removal, so a slow launch
// fails as the BROWSER_LAUNCH_TIMEOUT that the runner knows how to run again (#83).
const LAUNCH_MS = (LAUNCH_RETRIES + 1) * (LAUNCH_TIMEOUT_MS + 5_000 + CLEANUP_TIMEOUT_MS) + 10_000;
const DISPATCH_WAITS = {
  serverStart: ["starting the Studio server", 5_000],
  launch: ["launching the detected browser", LAUNCH_MS],
  open: ["opening the example scene", 30_000 + 10_000 + SETTLE_DEADLINE_MS + 5_000],
  contextClose: ["closing the browser context", CLOSE_TIMEOUT_MS + CLEANUP_TIMEOUT_MS],
  browserClose: ["closing the browser", CLOSE_TIMEOUT_MS + CLEANUP_TIMEOUT_MS],
  serverClose: ["closing the Studio server", 5_000]
};
/**
 * One function per wait, which takes the promise to wait for; `read` simulates the machine's load. Without it a wait lasts
 * at least 3x its `ms`: on 2026-12-31 Chrome took more than 15 s to close at load 5.6 to 6.7 on 8 cores, in a test of 1 to
 * 17 s that had already taken 38 (#133).
 */
const dispatchWaits = (read = busyLoad) => Object.fromEntries(Object.entries(DISPATCH_WAITS).map(([name, [label, ms]]) =>
  [name, (promise) => withinLoad(promise, label, ms, {read})]));
const dispatchTimeout = (at) => chromeTimeout(120_000 + LAUNCH_MS, at);

/** Begins a wait on mocked timers: `after(ms)` lets that much time pass and says how the wait stands. */
function begin(t, wait, promise = new Promise(() => {})) {
  let standing = "pending";
  wait(promise).then((value) => { standing = value; }, (error) => { standing = error.message; });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
    return standing;
  };
}

test("no wait of the dispatch test expires at the load read when it began, while the load rises from 4 to 24 to 40 on 8 cores", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  for (const [name, [label, ms]] of Object.entries(DISPATCH_WAITS)) {
    let load = 4;
    const wait = dispatchWaits(() => ({load, cores: 8}))[name];
    let finish;
    const hung = begin(t, wait);
    const slow = begin(t, wait, new Promise((resolve) => { finish = resolve; }));
    load = 24;
    assert.equal(await hung(ms), "pending", `${name} outlives the ${ms} ms read at load 4`);
    load = 40;
    assert.equal(await hung(2 * ms), "pending", `${name} outlives the ${3 * ms} ms read at load 24`);
    assert.equal(await hung(2 * ms - 1), "pending", `${name} waits ${5 * ms} ms at load 40`);
    finish("finished");
    assert.equal(await slow(0), "finished", `${name} gives its promise's value before the grown deadline`);
    assert.equal(await hung(1), `${label} timed out after ${5 * ms}ms (load 4.0 when the wait began, 40.0 when it ended, 8 cores)`);
  }
});

test("each wait of the dispatch test reads the load when it begins, not when the test starts, and a falling load never shortens it", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  for (const [name, [label, ms]] of Object.entries(DISPATCH_WAITS)) {
    let load = 4;
    const waits = dispatchWaits(() => ({load, cores: 8}));
    load = 24;
    const hung = begin(t, waits[name]);
    load = 0;
    assert.equal(await hung(3 * ms - 1), "pending", `${name} began at load 24`);
    assert.equal(await hung(1), `${label} timed out after ${3 * ms}ms (load 24.0 when the wait began, 0.0 when it ended, 8 cores)`);
  }
});

test("each wait of the dispatch test lasts three times its idle deadline at the load of 2026-12-31, which did not show the stall", async (t) => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const {loadavg} = os;
  t.after(() => { os.loadavg = loadavg; syncBuiltinESMExports(); });
  os.loadavg = () => [5.6, 5.6, 5.6];
  syncBuiltinESMExports();
  for (const [name, [label, ms]] of Object.entries(DISPATCH_WAITS)) {
    const hung = begin(t, dispatchWaits()[name]);
    assert.equal(await hung(3 * ms - 1), "pending", `${name} outlives the ${ms} ms that load 5.6 on 8 cores gives it`);
    assert.match(await hung(1), new RegExp(`^${label} timed out after ${3 * ms}ms `));
  }
});

test("the dispatch test's timeout covers all its waits: read idle, with each grown to load 24 on 8 cores; read at 200, at 200", () => {
  const waited = Object.values(DISPATCH_WAITS).reduce((sum, [, ms]) => sum + ms, 0);
  for (const [read, grown] of [[0, 24], [200, 200]]) {
    const timeout = dispatchTimeout({load: read, cores: 8});
    assert.ok(waited * grown / 8 < timeout, `${timeout} ms, read at load ${read}, cover ${waited * grown / 8} ms of waits at load ${grown}`);
  }
});

test("the dispatch test's waits are no shorter than the product's own deadlines, so a slow launch fails as BROWSER_LAUNCH_TIMEOUT", () => {
  // The 5_000 is the launcher's grace (LAUNCH_GRACE_MS), which src/capture/browser.ts does not export.
  const launcher = (LAUNCH_RETRIES + 1) * (LAUNCH_TIMEOUT_MS + 5_000 + CLEANUP_TIMEOUT_MS);
  // The server's start and close are held to their own values: those waits are the test's, not a deadline of the product.
  const own = {serverStart: 5_000, launch: launcher + 1, open: 30_000 + 10_000 + SETTLE_DEADLINE_MS + 1, contextClose: 15_000, browserClose: 15_000, serverClose: 5_000};
  assert.equal(CLOSE_TIMEOUT_MS + CLEANUP_TIMEOUT_MS, 15_000, "closeStudioBrowser's own deadlines");
  for (const [name, ms] of Object.entries(own)) assert.ok(DISPATCH_WAITS[name][1] >= ms, `${name} waits ${DISPATCH_WAITS[name][1]} ms, less than ${ms}`);
});

test("the example dispatches onWidgetLoad and a synthetic message through the isolated runtime", {timeout: dispatchTimeout()}, async (t) => {
  const waits = dispatchWaits();
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }

  const project = await loadProject({inputDirectory: exampleRoot});
  const scene = project.scenes.find(({id}) => id === "hero")?.value;
  assert.ok(scene, "the example hero scene must exist");

  let server;
  let browser;
  let opened;
  const diagnostics = [];
  try {
    server = await waits.serverStart(startStudioServer(project, {port: 0, watch: false}));
    ({browser} = await waits.launch(launchStudioBrowser({browserPath: detection.executablePath})));
    const createContext = browser.newContext.bind(browser);
    browser.newContext = async (...arguments_) => {
      const context = await createContext(...arguments_);
      context.on("page", (page) => {
        page.on("response", (response) => diagnostics.push(`response ${response.status()} ${response.url()}`));
        page.on("requestfailed", (request) =>
          diagnostics.push(`requestfailed ${request.url()} ${request.failure()?.errorText ?? "unknown"}`)
        );
        page.on("console", (message) => diagnostics.push(`console.${message.type()} ${message.text()}`));
        page.on("pageerror", (error) => diagnostics.push(`pageerror ${error.message}`));
      });
      return context;
    };
    try {
      opened = await waits.open(openScene(project, server, browser, scene));
    } catch (error) {
      throw new Error(`${error.message}\nBrowser diagnostics:\n${diagnostics.join("\n") || "(none)"}`, {cause: error});
    }

    const frame = opened.frame();
    await frame.locator('#chat-widget[data-loaded="true"]').waitFor({state: "visible"});
    assert.equal(await frame.locator("#card-title").textContent(), "Midnight Lounge");
    assert.equal(await frame.locator("#channel-name").textContent(), "@studio_channel");

    const lifecycleEvents = await frameEvents(opened.page);
    assert.ok(lifecycleEvents.some(({type}) => type === "frame:widget-load-dispatched"));
    assert.ok(lifecycleEvents.some(({type}) => type === "frame:assets-ready"));
    assert.ok(lifecycleEvents.some(({type}) => type === "frame:widget-ready"));

    await captureHostDispatch(opened.page, "message", {
      data: {
        messageId: "integration-message",
        displayName: "Integration Bot",
        role: "moderator",
        timestamp: "test",
        text: "Synthetic browser message arrived."
      }
    });
    const message = frame.locator('[data-message-id="integration-message"] .message-bubble');
    await message.waitFor({state: "visible"});
    assert.equal(await message.textContent(), "Synthetic browser message arrived.");

    const api = await frame.evaluate(async () => {
      await window.SE_API.store.set("qatest", {ready: true});
      const stored = await window.SE_API.store.get("qatest");
      const counter = await window.SE_API.counters.get("synthetic");
      const overlay = await window.SE_API.getOverlayStatus();
      let unsupportedCode = null;
      try {
        await window.SE_API.store.delete("qatest");
      } catch (error) {
        unsupportedCode = error?.code ?? null;
      }
      return {stored, counter, overlay, unsupportedCode};
    });
    assert.deepEqual(api, {
      stored: {ready: true},
      counter: {id: "synthetic", count: 0},
      overlay: {isEditorMode: true, muted: false},
      unsupportedCode: "SWS_UNSUPPORTED_API"
    });

    const runtimeErrors = (await frameEvents(opened.page)).filter(
      ({type}) => type === "frame:error" || type === "frame:unhandled-rejection"
    );
    assert.deepEqual(runtimeErrors, []);
    assert.deepEqual(opened.issues.errors, []);
  } finally {
    if (opened) await waits.contextClose(opened.context.close());
    if (browser) await waits.browserClose(browser.close());
    if (server) await waits.serverClose(server.close());
  }
});

test("timer-based readiness advances in fixed quanta and unmanaged previews keep the fixed Date", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "sws-clock-integration-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(join(root, "scenes"));
  await Promise.all([
    writeFile(join(root, "widget.html"), '<main id="widget">Clock fixture</main>\n'),
    writeFile(join(root, "widget.css"), "#widget { color: white; }\n"),
    writeFile(join(root, "widget.json"), '{}\n'),
    writeFile(
      join(root, "widget.js"),
      `window.addEventListener("onWidgetLoad", () => {
  const startedAt = performance.now();
  const fixedDate = Date.now();
  setTimeout(() => {
    const ready = document.createElement("div");
    ready.id = "timer-ready";
    ready.dataset.elapsed = String(Math.round(performance.now() - startedAt));
    ready.dataset.date = String(fixedDate);
    document.body.append(ready);
  }, 96);
});\n`
    ),
    writeFile(
      join(root, "se-widget-studio.config.mjs"),
      `export default {
  schemaVersion: 1,
  widget: {
    root: ".",
    viewport: {width: 320, height: 240, deviceScaleFactor: 1},
    ready: {selector: "#timer-ready", timeoutMs: 1000}
  },
  scenes: {glob: "scenes/*.json"},
  output: {root: ".se-widget-studio/output"}
};\n`
    )
  ]);

  const project = await loadProject({inputDirectory: root});
  const scene = createDefaultScene(project);
  const server = await startStudioServer(project, {port: 0, watch: false});
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  try {
    const elapsed = [];
    for (let run = 0; run < 3; run += 1) {
      const opened = await openScene(project, server, browser, scene);
      try {
        const ready = opened.frame().locator("#timer-ready");
        elapsed.push(await ready.getAttribute("data-elapsed"));
        assert.equal(await ready.getAttribute("data-date"), String(Date.parse("2025-01-15T12:00:00.000Z")));
      } finally {
        await opened.context.close();
      }
    }
    assert.deepEqual(elapsed, ["96", "96", "96"]);

    const context = await createIsolatedContext({
      browser,
      allowedOrigins: [server.origin, server.frameOrigin],
      viewport: {width: 1280, height: 800}
    });
    try {
      const page = await context.newPage();
      await page.goto(server.origin, {waitUntil: "domcontentloaded"});
      const iframe = page.locator("#widget-frame");
      await iframe.waitFor({state: "attached"});
      const frame = await (await iframe.elementHandle()).contentFrame();
      assert.ok(frame);
      await frame.locator("#timer-ready").waitFor({state: "attached"});
      assert.equal(await frame.evaluate(() => Date.now()), Date.parse("2025-01-15T12:00:00.000Z"));
    } finally {
      await context.close();
    }
  } finally {
    await closeStudioBrowser(browser);
    await server.close();
  }
});

// Like se-windows, media values are normalized with new URL(value, location.href) and only http(s)/blob survive.
const MEDIA_WIDGET_JS = `const toUrl = (value) => {
  try {
    const url = new URL(value, window.location.href);
    return ["http:", "https:", "blob:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
};
const render = (target, values) => {
  document.getElementById(target).replaceChildren(...values.map(toUrl).filter(Boolean).map((src) => {
    const image = document.createElement("img");
    image.addEventListener("load", () => { image.dataset.width = String(image.naturalWidth); });
    image.src = src;
    return image;
  }));
};
const apply = ({detail}) => {
  render("single", detail.fieldData.image ? [detail.fieldData.image] : []);
  render("gallery", Array.isArray(detail.fieldData.gallery) ? detail.fieldData.gallery : []);
};
window.addEventListener("onWidgetLoad", apply);
window.addEventListener("onWidgetUpdate", apply);
window.addEventListener("onEventReceived", ({detail}) => {
  if (detail.listener === "avatar") render("single", [detail.event.data.avatar]);
});\n`;

async function mediaWidget(root, js = MEDIA_WIDGET_JS) {
  await Promise.all([
    writeFile(join(root, "widget.html"), '<main id="widget"><div id="single"></div><div id="gallery"></div></main>\n'),
    writeFile(join(root, "widget.css"), "body{margin:0;background:transparent}img{width:40px;height:30px}\n"),
    writeFile(
      join(root, "widget.json"),
      JSON.stringify({image: {type: "image-input", label: "Image", value: ""}, gallery: {type: "image-input", label: "Gallery", multiple: true, value: []}})
    ),
    writeFile(join(root, "widget.js"), js)
  ]);
}

test("built-in sample media reach widgets as absolute same-origin URLs in fields, arrays, events, and backgrounds", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "sws-sample-integration-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mediaWidget(root);

  const project = await loadProject({inputDirectory: root});
  const scene = {
    schemaVersion: 1,
    id: "samples",
    name: "Samples",
    viewport: {width: 320, height: 240},
    output: {width: 320, height: 240, format: "png"},
    fieldData: {image: "sws-sample:gallery/streamer-1-blur.jpg", gallery: ["sws-sample:gallery/streamer-2.jpg", "sws-sample:backdrops/cute.jpg"]},
    background: {id: "blueprint", image: "sws-sample:backdrops/blueprint.jpg"}
  };
  const server = await startStudioServer(project, {port: 0, watch: false});
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  try {
    const opened = await openScene(project, server, browser, scene);
    try {
      const frame = opened.frame();
      const sampleBase = `${server.frameOrigin}/__sws/sample/`;
      const images = await frame.locator("img").evaluateAll((nodes) => nodes.map((node) => ({src: node.src, width: node.naturalWidth})));
      assert.deepEqual(images, [
        {src: `${sampleBase}gallery/streamer-1-blur.jpg`, width: 1672},
        {src: `${sampleBase}gallery/streamer-2.jpg`, width: 1672},
        {src: `${sampleBase}backdrops/cute.jpg`, width: 1254}
      ]);
      const stageImage = await opened.page.evaluate(() => document.querySelector("#capture-stage").style.backgroundImage);
      assert.ok(stageImage.includes(`${sampleBase}backdrops/blueprint.jpg`), stageImage);

      await captureHostUpdateFields(opened.page, {gallery: ["sws-sample:backdrops/patterns.jpg"]});
      await frame.locator(`#gallery img[src="${sampleBase}backdrops/patterns.jpg"][data-width="1254"]`).waitFor({state: "attached"});
      await captureHostDispatch(opened.page, "avatar", {data: {avatar: "sws-sample:backdrops/plants.jpg"}});
      await frame.locator(`#single img[src="${sampleBase}backdrops/plants.jpg"][data-width="1254"]`).waitFor({state: "attached"});

      const runtimeErrors = (await frameEvents(opened.page)).filter(({type}) => type === "frame:error" || type === "frame:unhandled-rejection");
      assert.deepEqual(runtimeErrors, []);
      assert.deepEqual(opened.issues.errors, []);
    } finally {
      await opened.context.close();
    }

    await assert.rejects(
      openScene(project, server, browser, {...scene, background: {id: "missing", image: "sws-sample:backdrops/missing.jpg"}}),
      {code: "SAMPLE_MEDIA_NOT_FOUND"}
    );
    await assert.rejects(
      openScene(project, server, browser, {...scene, background: {id: "remote", image: "https://example.com/a.jpg"}}),
      {code: "EXTERNAL_BACKGROUND_BLOCKED"}
    );
  } finally {
    await closeStudioBrowser(browser);
    await server.close();
  }
});

// A 3x2 PNG, so a decoded widget file is told apart from a sample (1254 or 1672 wide) or a failed load (0).
const PNG_3X2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGM4YVMBQQxwFgBbBAjpVFBn5QAAAABJRU5ErkJggg==", "base64");

test("widget files named by their widget-relative path reach widgets as absolute URLs in fields, arrays, placeholders, updates, and events", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }

  const root = await mkdtemp(join(tmpdir(), "sws-widget-media-integration-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mediaWidget(root, `window.fromPlaceholder = "{{image}}";\n${MEDIA_WIDGET_JS}`);
  await mkdir(join(root, "studio/media"), {recursive: true});
  await Promise.all([writeFile(join(root, "studio/media/a.png"), PNG_3X2), writeFile(join(root, "studio/media/b c.png"), PNG_3X2)]);

  const project = await loadProject({inputDirectory: root});
  // As se-windows declares its test media: outside the default assets/, fonts/, and media/ folders.
  project.config.widget.assets = ["studio/media/**/*"];
  const scene = {
    schemaVersion: 1,
    id: "widget-files",
    name: "Widget files",
    viewport: {width: 320, height: 240},
    output: {width: 320, height: 240, format: "png"},
    // The old /__sws/widget/ spelling keeps working next to the plain relative one.
    fieldData: {image: "studio/media/a.png", gallery: ["studio/media/b c.png", "/__sws/widget/studio/media/a.png"]}
  };
  const server = await startStudioServer(project, {port: 0, watch: false});
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  try {
    const assetMap = await (await fetch(`${server.frameOrigin}/__sws/asset-map.json`)).json();
    assert.deepEqual(assetMap, {
      "studio/media/a.png": `${server.frameOrigin}/__sws/widget/studio/media/a.png`,
      "studio/media/b c.png": `${server.frameOrigin}/__sws/widget/studio/media/b%20c.png`
    }, "the production HTML, CSS, JS, and FIELDS are not media");

    const opened = await openScene(project, server, browser, scene);
    try {
      const frame = opened.frame();
      const a = `${server.frameOrigin}/__sws/widget/studio/media/a.png`;
      const bc = `${server.frameOrigin}/__sws/widget/studio/media/b%20c.png`;
      const images = await frame.locator("img").evaluateAll((nodes) => nodes.map((node) => ({src: node.src, width: node.naturalWidth})));
      assert.deepEqual(images, [{src: a, width: 3}, {src: bc, width: 3}, {src: a, width: 3}]);
      assert.equal(await frame.evaluate(() => window.fromPlaceholder), a, "{{image}} is substituted with the URL the runtime maps it to");

      await captureHostUpdateFields(opened.page, {gallery: ["studio/media/a.png"]});
      await frame.locator(`#gallery img[src="${a}"][data-width="3"]`).waitFor({state: "attached"});
      await captureHostDispatch(opened.page, "avatar", {data: {avatar: "studio/media/b c.png"}});
      await frame.locator(`#single img[src="${bc}"][data-width="3"]`).waitFor({state: "attached"});

      const runtimeErrors = (await frameEvents(opened.page)).filter(({type}) => type === "frame:error" || type === "frame:unhandled-rejection");
      assert.deepEqual(runtimeErrors, []);
      assert.deepEqual(opened.issues.errors, []);
    } finally {
      await opened.context.close();
    }
  } finally {
    await closeStudioBrowser(browser);
    await server.close();
  }
});
