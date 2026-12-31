import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {setTimeout as sleep} from "node:timers/promises";
import test from "node:test";

import {BROWSER_MARKER, CLOSE_TIMEOUT_MS, closeStudioBrowser, closeTimeoutDetail, detectBrowser} from "../../dist/capture/browser.js";
import {detectMediaTooling} from "../../dist/capture/media.js";
import {renderRecipe} from "../../dist/capture/renderer.js";
import {loadProject} from "../../dist/config/load.js";
import {chromeTimeout, eventually} from "../unit/load.mjs";
import {launchChrome} from "./launch-chrome.mjs";

const execFileAsync = promisify(execFile);
const exampleRoot = fileURLToPath(new URL("../../examples/basic-chat/", import.meta.url));

async function children() {
  const {stdout} = await execFileAsync("ps", ["-axww", "-o", "pid=,ppid=,command="], {maxBuffer: 32 * 1024 * 1024});
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[2]) === process.pid ? [{pid: Number(match[1]), command: match[3]}] : [];
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The PID of this process's Chrome, by its launch marker. */
async function chromePid() {
  const marked = (await children()).filter((item) => item.command.includes(`${BROWSER_MARKER}=${process.pid}-`));
  assert.equal(marked.length, 1, "the launched Chrome, and it alone, carries this process's launch marker");
  return marked[0].pid;
}

test("a Chrome frozen at close is killed at the deadline, found by its launch marker", {timeout: chromeTimeout(120_000), skip: process.platform === "win32"}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  const pid = await chromePid();
  t.after(() => { try { process.kill(-pid, "SIGKILL"); } catch {} });
  // A stopped process never answers Browser.close, like the Chrome that held renders forever.
  process.kill(pid, "SIGSTOP");
  const started = Date.now();
  const result = await closeStudioBrowser(browser, {timeoutMs: 2_000});
  assert.equal(result.closed, false);
  assert.deepEqual(result.killed, [pid]);
  assert.ok(Date.now() - started < 10_000, `close returned after ${Date.now() - started} ms`);
  await eventually(() => assert.equal(alive(pid), false), "the frozen Chrome's end", 5_000);
});

test("a launched Chrome rasters in software and still gives a page WebGL", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  t.after(() => closeStudioBrowser(browser));
  const page = await browser.newPage();
  await page.setContent("<p>webgl</p>");
  const contexts = await page.evaluate(() => ["webgl", "webgl2"].map((kind) => {
    const gl = document.createElement("canvas").getContext(kind);
    if (!gl) return {kind, renderer: null};
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const pixel = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    return {kind, renderer: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER), pixel: [...pixel]};
  }));
  for (const context of contexts) {
    // Chrome 154 with --disable-gpu serves WebGL from SwiftShader; with the GPU on a Mac it is ANGLE Metal.
    assert.match(String(context.renderer), /SwiftShader/, `${context.kind} renders in software (${context.renderer})`);
    assert.deepEqual(context.pixel, [255, 0, 0, 255], `${context.kind} draws`);
  }
});

// A frame at the instant a transition starts read 247, not 255, in `npm test` under load (#33): the compositor had drawn
// the transition's next tick, past the sampler's pause. What keeps it off the compositor is one Chrome switch, whose
// effect shows without any race: a compositor keeps drawing a transition while the main thread is blocked (30 or 31
// screencast frames in 500 ms on 2026-11-05), and the main thread alone cannot (0 or 1).
test("a launched Chrome runs a transition on the main thread: a blocked page draws none of it", {timeout: chromeTimeout(120_000)}, async (t) => {
  const detection = await detectBrowser();
  if (!detection.executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return;
  }
  const {browser} = await launchChrome({browserPath: detection.executablePath});
  t.after(() => closeStudioBrowser(browser));
  const page = await browser.newPage({viewport: {width: 100, height: 100}});
  await page.setContent(`<!doctype html><style>html, body { margin: 0; background: #000; } #box { width: 100px; height: 100px; background: #fff; transition: opacity 20s linear; }</style><div id="box"></div>`);
  const session = await page.context().newCDPSession(page);
  let frames = 0;
  session.on("Page.screencastFrame", ({sessionId}) => {
    frames += 1;
    session.send("Page.screencastFrameAck", {sessionId}).catch(() => {});
  });
  await session.send("Page.startScreencast", {format: "png"});
  await page.evaluate(() => new Promise((done) => {
    document.getElementById("box").style.opacity = "0";
    requestAnimationFrame(() => requestAnimationFrame(done));
  }));
  // The transition draws on either thread while the main thread is free, so the screencast counts here.
  const drawing = frames;
  for (let attempt = 0; attempt < 50 && frames < drawing + 3; attempt += 1) await sleep(100);
  assert.ok(frames >= drawing + 3, `the screencast got only ${frames - drawing} frame(s) of a running transition`);
  await sleep(100);
  const before = frames;
  await page.evaluate(() => {
    const end = performance.now() + 500;
    while (performance.now() < end);
  });
  const during = frames - before;
  t.diagnostic(`${during} frame(s) while the main thread was blocked for 500 ms`);
  // One may be on its way when the block starts.
  assert.ok(during <= 2, `Chrome drew ${during} frames of a transition while the main thread was blocked`);
  await session.send("Page.stopScreencast");
});

/**
 * Asserts every phase of the trace-own render below, in order. Its close may run out of CLOSE_TIMEOUT_MS on a loaded
 * machine, and the render then says so, with the time it waited, where it would say that the browser closed (#117).
 */
function assertRenderPhases(t, events) {
  const closed = events.find((event, index) => events[index - 1]?.phase === "browser close");
  const timedOut = closed?.phase === "browser close timed out";
  assert.deepEqual(events.map((event) => event.phase), [
    "browser launch", "browser ready", "input check", "screenshot", "video frames", "video encoding", "frame cleanup",
    "manifest", "manifest written", "browser close", timedOut ? "browser close timed out" : "browser closed", "server close", "server closed"
  ]);
  if (!timedOut) return;
  t.diagnostic(`browser close timed out: ${closed.detail}`);
  assert.ok(Number(/^killed PID [^;]* after (\d+) ms;/.exec(closed.detail)?.[1]) >= CLOSE_TIMEOUT_MS, closed.detail);
}

/** The example project with one small scene, the recipe the trace tests render of it, and their output folder. */
async function traceProject(t) {
  const outputRoot = await mkdtemp(join(tmpdir(), "sws-trace-integration-"));
  t.after(() => rm(outputRoot, {recursive: true, force: true}));
  const project = await loadProject({inputDirectory: exampleRoot});
  project.scenes.push({
    id: "trace-smoke",
    filePath: "",
    value: {
      schemaVersion: 1,
      id: "trace-smoke",
      name: "Trace smoke",
      theme: "midnight",
      fixture: "launch-chat",
      viewport: {width: 320, height: 240, deviceScaleFactor: 1},
      output: {width: 320, height: 240, format: "png"}
    }
  });
  const recipe = (id) => ({
    schemaVersion: 1,
    id,
    name: id,
    scenes: ["trace-smoke"],
    outputs: {screenshots: true, video: {enabled: true, durationMs: 1000, fps: 2, format: "mp4", codec: "h264", pixelFormat: "yuv420p", audio: "none"}},
    limit: 1
  });
  return {project, recipe, outputRoot};
}

test("a render reports each phase in order, and two renders can share one browser", {timeout: chromeTimeout(120_000)}, async (t) => {
  const [detection, tooling] = await Promise.all([detectBrowser(), detectMediaTooling()]);
  if (!detection.executablePath || !tooling.ffmpegPath || !tooling.ffprobePath) {
    t.skip("A local Chromium and FFmpeg are needed for a video render; the Studio never downloads them.");
    return;
  }
  const {project, recipe, outputRoot} = await traceProject(t);
  const media = {browserPath: detection.executablePath, ffmpegPath: tooling.ffmpegPath, ffprobePath: tooling.ffprobePath};

  const events = [];
  await renderRecipe(project, recipe("trace-own"), {outputRoot, ...media, trace: (event) => events.push(event)});
  assertRenderPhases(t, events);
  assert.ok(events.every((event, index) => index === 0 || event.elapsedMs >= events[index - 1].elapsedMs), "elapsed time never goes back");
  assert.ok(events.every((event) => !Number.isNaN(Date.parse(event.at))));
  assert.match(events.find((event) => event.phase === "video encoding").variant, /^trace-smoke-/);

  const shared = await launchChrome({browserPath: detection.executablePath});
  let closing;
  try {
    for (const id of ["trace-shared-a", "trace-shared-b"]) {
      const phases = [];
      const result = await renderRecipe(project, recipe(id), {outputRoot, ...media, browser: shared, trace: (event) => phases.push(event.phase)});
      assert.equal(result.status, "final");
      assert.ok(!phases.includes("browser launch") && !phases.includes("browser close"), `${id} used the shared browser`);
      assert.equal(shared.browser.isConnected(), true, `${id} left the shared browser open`);
    }
  } finally {
    closing = await closeStudioBrowser(shared.browser, {timeoutMs: chromeTimeout(CLOSE_TIMEOUT_MS)});
  }
  // The render above may miss its fixed limit; under one that follows the load, a Chrome that rendered does close.
  assert.equal(closing.closed, true, closeTimeoutDetail(closing));
});

test("a render whose Chrome does not close in time still reports each phase in order, the late close in its place", {timeout: chromeTimeout(120_000), skip: process.platform === "win32"}, async (t) => {
  const [detection, tooling] = await Promise.all([detectBrowser(), detectMediaTooling()]);
  if (!detection.executablePath || !tooling.ffmpegPath || !tooling.ffprobePath) {
    t.skip("A local Chromium and FFmpeg are needed for a video render; the Studio never downloads them.");
    return;
  }
  const {project, recipe, outputRoot} = await traceProject(t);
  const media = {browserPath: detection.executablePath, ffmpegPath: tooling.ffmpegPath, ffprobePath: tooling.ffprobePath};
  const events = [];
  let pid;
  await renderRecipe(project, recipe("trace-own"), {outputRoot, ...media, trace: (event) => {
    events.push(event);
    if (event.phase === "browser ready") void chromePid().then((found) => { pid = found; });
    // Stopped, it answers nothing more, like a Chrome whose machine has no time for it.
    if (event.phase === "browser close") process.kill(pid, "SIGSTOP");
  }});
  assertRenderPhases(t, events);
  assert.ok(events.some((event) => event.phase === "browser close timed out"), "the close ran out of time");
  await eventually(() => assert.equal(alive(pid), false), "the stopped Chrome's end", 5_000);
});
