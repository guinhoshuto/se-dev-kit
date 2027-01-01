import type {Browser, BrowserContext, CDPSession, Frame, Page} from "playwright-core";
import type {
  FieldUpdateMode,
  FixtureDefinition,
  FontReport,
  JsonObject,
  ResolvedProject,
  ResolvedWidgetFiles,
  ScenarioDefinition,
  ScenarioStep,
  SceneDefinition,
  WidgetViewport
} from "../types.js";
import {StudioError} from "../shared/errors.js";
import {assetUrlPath} from "../server/assets.js";
import {startStudioServer, type StudioServer} from "../server/server.js";
import {closeStudioBrowser, createIsolatedContext, launchStudioBrowser, observePage, pageIssues, type BrowserIssueLog, type FontRoute} from "../capture/browser.js";
import {checkFonts} from "../capture/fonts.js";
import {FontsMissingError, isFontsMissing, type FontResolver} from "../fonts/resolver.js";
import {createDefaultScene, resolveSceneState, type ResolvedSceneState} from "./state.js";
import {lateSizeIssue, sceneAtSize, stuckElements, stuckMessage, type MeasuredElement, type WidgetSize} from "./late-size.js";
import {defaultViewport} from "../config/load.js";
import {assertPublicSafeProject} from "../validation/privacy.js";
import {claimsSampleMediaScheme} from "../studio-ui/sample-media.js";

export interface ScenarioResult {
  id: string;
  name: string;
  status: "passed" | "failed";
  durationMs: number;
  errors: string[];
  warnings: string[];
}

/** `widget.fieldUpdate` when the config leaves it out: the StreamElements editor reloads the widget. */
export const DEFAULT_FIELD_UPDATE: FieldUpdateMode = "reload";

export interface FieldUpdateResult {
  /** The frame's font report once the change settled. */
  fonts: FontReport | undefined;
  /**
   * Virtual time a reload advanced the clock by, because the ready selector needed timers to appear.
   * The caller's timeline must count it. Always 0 for `event`.
   */
  virtualMs: number;
}

export interface OpenSceneResult {
  context: BrowserContext;
  page: Page;
  issues: BrowserIssueLog;
  resolved: ResolvedSceneState;
  frame: () => Frame;
  /** The job's font package, when the capture replays one (hosted jobs). */
  fonts?: FontResolver;
  fieldUpdate: FieldUpdateMode;
  /**
   * Applies a field change as `fieldUpdate` says, within real-time deadlines: `reload` recreates the
   * frame with every value so far (placeholders substituted again, a new `onWidgetLoad`, then a
   * settle), `event` dispatches `onWidgetUpdate` with the merged values.
   */
  updateFields: (fieldData: JsonObject) => Promise<FieldUpdateResult>;
}

export async function backgroundForBrowser(
  background: ResolvedSceneState["background"],
  server: Pick<StudioServer, "frameOrigin" | "sampleMediaUrl">
): Promise<ResolvedSceneState["background"]> {
  const frameOrigin = server.frameOrigin;
  const image = background.image;
  if (!image) return background;
  // Built-in samples resolve only through the verified manifest, before the generic scheme block.
  if (claimsSampleMediaScheme(image)) return {...background, image: await server.sampleMediaUrl(image)};
  if (/^(?:data|blob):/i.test(image)) return background;
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/)/i.test(image)) {
    throw new StudioError(
      "EXTERNAL_BACKGROUND_BLOCKED",
      `Background image must be a local widget asset or data URL: ${image}`
    );
  }
  return {...background, image: `${frameOrigin}${assetUrlPath(image)}`};
}

async function captureHostLoad(page: Page, payload: unknown): Promise<void> {
  await page.evaluate(async (options) => {
    const captureWindow = window as unknown as {__SWS_CAPTURE__: {load: (value: unknown) => Promise<void>}};
    await captureWindow.__SWS_CAPTURE__.load(options);
  }, payload);
}

/** Real time a settle may take in a capture before it fails with FONT_SETTLE_TIMEOUT. */
export const SETTLE_DEADLINE_MS = 20_000;

function settlingStarted(events: {type: string}[]): boolean {
  let settling = false;
  for (const event of events) {
    if (event.type === "frame:settling") settling = true;
    else if (event.type === "frame:fonts") settling = false;
  }
  return settling;
}

function settleTimeout(deadlineMs: number, detail = ""): StudioError {
  return new StudioError(
    "FONT_SETTLE_TIMEOUT",
    `Widget fonts and stylesheets did not settle within ${deadlineMs}ms of real time.${detail ? ` ${detail}` : ""}`,
    "A stylesheet or font the widget requested never finished loading."
  );
}

interface FrameFontState {
  phase: string;
  pendingStylesheets: string[];
  fontsStatus: string;
  loadingFaces: string[];
  faces?: Record<"unloaded" | "loading" | "loaded" | "error", number>;
}

/**
 * What the widget frame's settle() was still waiting for, and the Google Fonts requests the
 * browser had not finished, so a FONT_SETTLE_TIMEOUT from an environment that cannot be
 * reproduced locally (the hosted Sandbox) names its cause. Never throws.
 */
export async function describePendingFonts(page: Page, issues?: Pick<BrowserIssueLog, "pendingFonts">): Promise<string> {
  const parts: string[] = [];
  const frame = page.frames().find((candidate) => candidate !== page.mainFrame() && candidate.url().includes("/__sws/frame/"));
  const state = frame
    ? await Promise.race([
        frame
          .evaluate(() => (window as unknown as {__SE_WIDGET_STUDIO__?: {fontState?: () => unknown}}).__SE_WIDGET_STUDIO__?.fontState?.())
          .catch(() => undefined),
        new Promise<undefined>((resolvePromise) => setTimeout(() => resolvePromise(undefined), 1_000))
      ]) as FrameFontState | undefined
    : undefined;
  if (state) {
    parts.push(`Settle phase: ${state.phase}.`);
    if (state.pendingStylesheets.length) parts.push(`Stylesheets without load or error: ${state.pendingStylesheets.join(", ")}.`);
    parts.push(`document.fonts.status: ${state.fontsStatus}.`);
    if (state.faces) {
      parts.push(`Faces: ${state.faces.loaded} loaded, ${state.faces.loading} loading, ${state.faces.unloaded} unloaded, ${state.faces.error} failed.`);
    }
    if (state.loadingFaces.length) parts.push(`Faces still loading: ${state.loadingFaces.join("; ")}.`);
  } else {
    parts.push("The frame did not report its font state.");
  }
  issues ??= pageIssues(page);
  if (issues?.pendingFonts.size) parts.push(`Google Fonts requests without a response: ${Array.from(issues.pendingFonts).slice(0, 10).join(", ")}.`);
  return parts.join(" ");
}

/**
 * Runs `task` against a real-time deadline kept in Node: the page's own timers stop while the
 * capture clock is paused, so they cannot bound it.
 */
async function withRealDeadline<T>(task: Promise<T>, deadlineMs: number, onTimeout: () => Promise<Error>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolvePromise) => {
    timer = setTimeout(() => resolvePromise("expired"), deadlineMs);
  });
  try {
    const result = await Promise.race([task, expired]);
    if (result === "expired") {
      task.catch(() => undefined);
      throw await onTimeout();
    }
    return result as T;
  } finally {
    clearTimeout(timer);
  }
}

async function commandTimeout(page: Page, label: string, deadlineMs: number): Promise<Error> {
  const events = await frameEvents(page).catch(() => []);
  if (settlingStarted(events)) return settleTimeout(deadlineMs, await describePendingFonts(page));
  return new StudioError("CAPTURE_COMMAND_TIMEOUT", `Widget command ${label} did not finish within ${deadlineMs}ms of real time.`);
}

/**
 * Waits for the frame the capture host is loading, against a deadline in real time: the page's
 * clock stays paused while stylesheets, scripts and fonts load. Only a ready selector that needs
 * the widget's timers advances it, 16 ms at a time. Returns the virtual time that took.
 */
async function awaitFrameLoad(
  page: Page,
  load: Promise<void>,
  timeoutMs: number,
  readySelector: string | undefined,
  issues?: Pick<BrowserIssueLog, "pendingFonts">
): Promise<number> {
  let settled = false;
  let failure: unknown;
  const pending = load
    .catch((error: unknown) => {
      failure = error;
    })
    .finally(() => {
      settled = true;
    });
  const deadline = Date.now() + timeoutMs + 5_000;
  let assetsReady = false;
  while (!settled && !assetsReady) {
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    if (settled) break;
    const events = await frameLoadEvents(page);
    if (Date.now() > deadline) {
      if (settlingStarted(events)) throw settleTimeout(timeoutMs + 5_000, await describePendingFonts(page, issues));
      throw new StudioError("CAPTURE_READY_TIMEOUT", `Widget capture host timed out after ${timeoutMs + 5_000}ms.`);
    }
    assetsReady = events.some((event) => event.type === "frame:assets-ready");
  }
  let virtualElapsed = 0;
  if (!settled && assetsReady && readySelector) {
    while (!settled && virtualElapsed < timeoutMs) {
      const widgetFrame = page.frames().find((frame) => frame !== page.mainFrame() && frame.url().includes("/__sws/frame/"));
      if (widgetFrame && (await widgetFrame.locator(readySelector).count()) > 0) break;
      const quantum = Math.min(16, timeoutMs - virtualElapsed);
      await page.clock.runFor(quantum);
      virtualElapsed += quantum;
    }
  }
  while (!settled) {
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    if (Date.now() > deadline) {
      throw new StudioError("CAPTURE_READY_TIMEOUT", `Widget capture host timed out after ${timeoutMs + 5_000}ms.`);
    }
  }
  await pending;
  if (failure) throw failure;
  return virtualElapsed;
}

/**
 * Replaces the widget frame with one loading `fieldData` (every value, not a patch) from the frame
 * document `docKey`, and returns the virtual time its ready selector needed.
 */
async function captureHostReload(
  page: Page,
  payload: {fieldData: JsonObject; readyTimeoutMs: number; docKey: string},
  readySelector: string | undefined,
  issues: BrowserIssueLog
): Promise<number> {
  issues.replacingFrame();
  // `unknown` keeps Playwright from expanding the recursive JsonObject type.
  const options: unknown = payload;
  await page.evaluate((value) => {
    const captureWindow = window as unknown as {__SWS_CAPTURE__: {reload: (value: unknown) => void}};
    captureWindow.__SWS_CAPTURE__.reload(value);
  }, options);
  const reloaded = page.evaluate(async () => {
    const captureWindow = window as unknown as {__SWS_CAPTURE__: {reloaded: () => Promise<void>}};
    await captureWindow.__SWS_CAPTURE__.reloaded();
  });
  return awaitFrameLoad(page, reloaded, payload.readyTimeoutMs, readySelector, issues);
}

/** Dispatches an event; the frame acknowledges after the fonts it asked for settle, within a real deadline. */
export async function captureHostDispatch(
  page: Page,
  listener: string,
  event: unknown,
  deadlineMs = SETTLE_DEADLINE_MS
): Promise<FontReport | undefined> {
  const task = page.evaluate(
    ({listener: listenerName, event: eventPayload}) => {
      const captureWindow = window as unknown as {
        __SWS_CAPTURE__: {dispatch: (name: string, value: unknown) => Promise<FontReport | undefined>};
      };
      return captureWindow.__SWS_CAPTURE__.dispatch(listenerName, eventPayload);
    },
    {listener, event}
  );
  return withRealDeadline(task, deadlineMs, () => commandTimeout(page, "host:emit", deadlineMs));
}

export async function captureHostUpdateFields(
  page: Page,
  fieldData: Record<string, unknown>,
  deadlineMs = SETTLE_DEADLINE_MS
): Promise<FontReport | undefined> {
  const task = page.evaluate((values) => {
    const captureWindow = window as unknown as {
      __SWS_CAPTURE__: {updateFields: (fieldValues: Record<string, unknown>) => Promise<FontReport | undefined>};
    };
    return captureWindow.__SWS_CAPTURE__.updateFields(values);
  }, fieldData);
  return withRealDeadline(task, deadlineMs, () => commandTimeout(page, "host:update-fields", deadlineMs));
}

/**
 * Runs settle() in the widget frame: stylesheets, layout, `document.fonts.ready` and, unless
 * `light`, `fonts.load` for every family in use. Fails with FONT_SETTLE_TIMEOUT after
 * `realDeadlineMs` of real time.
 */
export async function captureHostSettle(page: Page, realDeadlineMs = SETTLE_DEADLINE_MS, light = false): Promise<FontReport> {
  const task = page.evaluate((lightSettle) => {
    const captureWindow = window as unknown as {__SWS_CAPTURE__: {settle: (value: boolean) => Promise<FontReport>}};
    return captureWindow.__SWS_CAPTURE__.settle(lightSettle);
  }, light);
  return withRealDeadline(task, realDeadlineMs, async () => settleTimeout(realDeadlineMs, await describePendingFonts(page)));
}

/** Settles, then turns Google Fonts failures seen so far into FONT_UNAVAILABLE or FONT_UNSUPPORTED; returns warnings. */
export async function settleAndCheckFonts(
  opened: Pick<OpenSceneResult, "page" | "issues" | "fonts">,
  options: {light?: boolean; deadlineMs?: number} = {}
): Promise<{report: FontReport; warnings: string[]}> {
  const report = await captureHostSettle(opened.page, options.deadlineMs ?? SETTLE_DEADLINE_MS, options.light ?? false);
  return {report, warnings: checkOpenedFonts(opened, report).warnings};
}

/**
 * checkFonts for an opened scene. URLs outside the job's font package are not failures here: the
 * discovery pass collects them and ends with FONTS_MISSING instead.
 */
export function checkOpenedFonts(opened: Pick<OpenSceneResult, "issues" | "fonts">, report: FontReport | undefined): {warnings: string[]} {
  const fonts = opened.fonts;
  const {warnings} = checkFonts(opened.issues.fonts, report, fonts ? {ignore: (url) => fonts.isMissing(url)} : {});
  return {warnings: report?.readyStall ? [...warnings, READY_STALL_WARNINGS[report.readyStall]] : warnings};
}

const READY_STALL_WARNINGS = {
  forced:
    "fonts-ready-forced: document.fonts.ready in the widget frame waited for a layout the browser did not run, until the Studio forced one; the browser was not rendering the frame.",
  abandoned:
    "fonts-ready-stalled: document.fonts.ready in the widget frame did not resolve although no font was loading, even after forced layouts; the capture went on without it."
} as const;

export async function frameEvents(page: Page): Promise<{type: string; payload?: unknown}[]> {
  return page.evaluate(() => {
    const captureWindow = window as unknown as {
      __SWS_CAPTURE__: {getEvents: () => {type: string; payload?: unknown}[]};
    };
    return captureWindow.__SWS_CAPTURE__.getEvents();
  });
}

/** The current frame's events only: a reload's wait must not see the replaced frame's readiness. */
async function frameLoadEvents(page: Page): Promise<{type: string; payload?: unknown}[]> {
  return page.evaluate(() => {
    const captureWindow = window as unknown as {
      __SWS_CAPTURE__: {getLoadEvents: () => {type: string; payload?: unknown}[]};
    };
    return captureWindow.__SWS_CAPTURE__.getLoadEvents();
  });
}

/** Real time between the two reads of each document timeline in `assertTimelineFrozen`. */
const TIMELINE_CHECK_MS = 50;
/** The CDP session that froze each page's timelines, kept attached for the page's life. */
const timelineSessions = new WeakMap<Page, CDPSession>();

/**
 * Stops the document timeline of every frame the page holds, so CSS animations, transitions and Web
 * Animations move only when `sampleFrameAnimations` sets their time: `page.clock` fakes timers, Date,
 * performance and requestAnimationFrame, but not the native timeline, on which an animation shorter
 * than a stall of the machine ended for real between two samples (#42). It sets the Animation domain's
 * playback rate to 0 without enabling the domain, which would stream every animation over CDP. The
 * widget frame shares the page's process, so the page's session reaches it; the check covers every
 * frame in case one did not. The session stays attached for the page's life: detaching it sets the
 * rate back to 1. A frame document that a `reload` field update creates keeps rate 0 (Chrome 157), so
 * `updateFields` does not freeze again; tests/integration/animation-timeline.test.mjs checks it.
 */
export async function freezeDocumentTimeline(page: Page): Promise<void> {
  let session = timelineSessions.get(page);
  if (!session) {
    session = await page.context().newCDPSession(page);
    timelineSessions.set(page, session);
  }
  await session.send("Animation.setPlaybackRate", {playbackRate: 0});
  await assertTimelineFrozen(page);
}

/** Fails with CAPTURE_TIMELINE_RUNNING when the document timeline of a frame of the page moves on real time. */
export async function assertTimelineFrozen(page: Page, realWaitMs = TIMELINE_CHECK_MS): Promise<void> {
  const frames = page.frames();
  const read = () =>
    Promise.all(
      frames.map((frame) =>
        frame.evaluate(() => {
          const time = document.timeline.currentTime;
          return typeof time === "number" ? time : null;
        })
      )
    );
  const before = await read();
  await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, realWaitMs));
  const after = await read();
  const running = frames
    .map((frame, index) => ({url: frame.url(), moved: (after[index] ?? 0) - (before[index] ?? 0)}))
    .filter((entry) => entry.moved > 0);
  if (running.length === 0) return;
  throw new StudioError(
    "CAPTURE_TIMELINE_RUNNING",
    `The document timeline kept running after the capture froze it: ${running
      .map((entry) => `${entry.url || "about:blank"} moved ${entry.moved.toFixed(1)} ms`)
      .join("; ")} in ${realWaitMs} ms of real time.`,
    "The capture sets each frame's timeline playback rate to 0 over CDP (Animation.setPlaybackRate) so only the frame sampler moves animations; a frame no CDP session reaches, or a session detached early, keeps it at 1. Report it with the Chrome version."
  );
}

/**
 * Sets every animation of every frame to its local time at `timelineMs`, from the sample that first saw it.
 * One sampled at or past its end is finished, not paused there, so its `finished` promise resolves and its
 * `finish`/`animationend` fire once, as chained code expects; finishing it again past its end changes nothing.
 */
export async function sampleFrameAnimations(page: Page, timelineMs: number): Promise<void> {
  await sampleAndFindNextEnd(page, timelineMs);
}

async function sampleAndFindNextEnd(page: Page, timelineMs: number): Promise<number> {
  const ends = await Promise.all(
    page.frames().map((frame) =>
      frame.evaluate((sampleTime) => {
        let nextEnd = Infinity;
        const frameWindow = window as typeof window & {__SWS_ANIMATION_STARTS__?: WeakMap<Animation, number>};
        const starts = frameWindow.__SWS_ANIMATION_STARTS__ ?? new WeakMap<Animation, number>();
        frameWindow.__SWS_ANIMATION_STARTS__ = starts;
        for (const animation of document.getAnimations()) {
          const startedAt = starts.get(animation) ?? sampleTime;
          starts.set(animation, startedAt);
          const local = Math.max(0, sampleTime - startedAt);
          // Infinity for an infinite animation, which finish() refuses: it is always paused at its time.
          const end = Number(animation.effect?.getComputedTiming().endTime ?? Infinity);
          if (animation.playbackRate > 0 && local >= end) {
            animation.finish();
          } else {
            animation.pause();
            animation.currentTime = local;
            if (animation.playbackRate > 0) nextEnd = Math.min(nextEnd, startedAt + end);
          }
        }
        return nextEnd;
      }, timelineMs)
    )
  );
  return Math.min(...ends);
}

/**
 * Keep the single clock jump per step: timers fire once, and animations they start belong
 * to the destination. Visit intermediate animation ends before that jump. A second sample
 * at each end picks up the animations started by finished promise continuations.
 */
async function advanceScenarioStep(page: Page, fromMs: number, deltaMs: number): Promise<number> {
  const target = fromMs + deltaMs;
  let time = fromMs;
  let nextEnd = await sampleAndFindNextEnd(page, time);
  for (let count = 0; nextEnd < target; count++) {
    // Fractional durations can round startedAt + end back to the current sample.
    // Ensure progress, then throttle runaway sub-frame chains to 60 Hz after 64 ends.
    const minimum = count < 64 ? Math.max(1, time) * Number.EPSILON : 16;
    time = Math.max(nextEnd, time + minimum);
    if (time >= target) break;
    await sampleFrameAnimations(page, time);
    nextEnd = await sampleAndFindNextEnd(page, time);
  }
  await page.clock.fastForward(deltaMs);
  await sampleFrameAnimations(page, target);
  return target;
}

export interface OpenSceneOptions {
  /** Capture host page; the tutorial host frames the widget inside the editor replica. */
  host?: "capture" | "tutorial";
  camera?: ResolvedSceneState["camera"];
  background?: ResolvedSceneState["background"];
  /** Answers Google Fonts requests with `route.fulfill`; without it they stay blocked. */
  fontRoute?: FontRoute;
  /** The job's font package: answers Google Fonts requests like `fontRoute` and records misses. It wins over `fontRoute`. */
  fonts?: FontResolver;
}

/**
 * Pauses the page's fake clock at `time` with its first call, so every document the page creates, the
 * widget frame included, starts its `performance.now()` at 0 with `performance.timeOrigin` at `time`.
 *
 * A new document replays Playwright's clock log on its first clock call and counts the real time
 * between entries while the clock ran: after `install`, the widget's `performance.now()` started at
 * the 36–1782 ms the host took to load, so `performance.timeOrigin + performance.now()` and the 16 ms
 * requestAnimationFrame grid moved with each capture (#5). Before that first call the clock also runs
 * on real time, and its own 100 ms timer adds that time (101 ms in a frame whose scripts came late), so
 * an init script asks the clock in the document's first task, once every init script has logged.
 */
export async function pauseClockFromStart(page: Page, time: Date): Promise<void> {
  await page.context().addInitScript(() => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      performance.now();
    };
    channel.port2.postMessage(null);
  });
  await page.clock.pauseAt(time);
}

export async function openScene(
  project: ResolvedProject,
  server: StudioServer,
  browser: Browser,
  scene: SceneDefinition,
  options: OpenSceneOptions = {}
): Promise<OpenSceneResult> {
  const resolved = resolveSceneState(project, scene);
  if (options.camera) resolved.camera = options.camera;
  if (options.background) resolved.background = options.background;
  // The frame document, CSS and JS are served with this scene's {{field}} values substituted.
  const docKey = await server.registerFrameDocument(resolved.runtimeState.fieldData);
  const context = await createIsolatedContext({
    browser,
    allowedOrigins: [server.origin, server.frameOrigin],
    viewport: {width: resolved.output.width, height: resolved.output.height},
    deviceScaleFactor: resolved.viewport.deviceScaleFactor ?? 1,
    ...(options.fonts ? {fontRoute: options.fonts.route} : options.fontRoute ? {fontRoute: options.fontRoute} : {})
  });
  const page = await context.newPage();
  const issues = observePage(page);
  const captureTime = new Date(resolved.runtimeState.fixedTime);
  const readyTimeoutMs = project.config.widget.ready?.timeoutMs ?? 10_000;
  const readySelector = project.config.widget.ready?.selector;
  await pauseClockFromStart(page, captureTime);
  await page.goto(`${server.origin}/__sws/${options.host ?? "capture"}`, {waitUntil: "domcontentloaded"});
  // The large control-host-only jump runs the host's timers without consuming any widget timers.
  await page.clock.pauseAt(new Date(captureTime.getTime() + 86_400_000));
  await page.clock.setSystemTime(captureTime);
  await awaitFrameLoad(page, captureHostLoad(page, {
    state: resolved.runtimeState,
    viewport: resolved.viewport,
    output: resolved.output,
    camera: resolved.camera,
    background: await backgroundForBrowser(resolved.background, server),
    readyTimeoutMs,
    docKey
  }), readyTimeoutMs, readySelector, issues);
  await page.clock.setSystemTime(captureTime);
  // Readiness ran on the live timeline; from here only the sampler moves animations.
  await freezeDocumentTimeline(page);
  await sampleFrameAnimations(page, 0);
  const getFrame = () => {
    const frame = page.frames().find((candidate) => candidate.url().startsWith(`${server.frameOrigin}/__sws/frame/`));
    if (!frame) throw new StudioError("FRAME_NOT_FOUND", "Widget frame did not attach to the capture host.");
    return frame;
  };
  const fieldUpdate = project.config.widget.fieldUpdate ?? DEFAULT_FIELD_UPDATE;
  let fieldData = structuredClone(resolved.runtimeState.fieldData);
  const updateFields = async (patch: JsonObject): Promise<FieldUpdateResult> => {
    fieldData = {...fieldData, ...structuredClone(patch)};
    if (fieldUpdate === "event") return {fonts: await captureHostUpdateFields(page, patch), virtualMs: 0};
    // The new frame document substitutes the {{field}} placeholders with the values so far.
    const reloadKey = await server.registerFrameDocument(fieldData);
    const virtualMs = await captureHostReload(page, {fieldData, readyTimeoutMs, docKey: reloadKey}, readySelector, issues);
    return {fonts: await captureHostSettle(page), virtualMs};
  };
  return {context, page, issues, resolved, frame: getFrame, ...(options.fonts ? {fonts: options.fonts} : {}), fieldUpdate, updateFields};
}

/**
 * Dispatches the fixture's events, each at `startMs` plus its own time, and returns the time it reached. `startMs` is
 * the time the page's clock and animations are already at: `sampleFrameAnimations` must never go back in time.
 */
export async function replayFixture(page: Page, fixture: FixtureDefinition | undefined, startMs = 0): Promise<number> {
  let currentTime = startMs;
  if (!fixture) return currentTime;
  for (const timelineEvent of [...fixture.events].sort((left, right) => left.atMs - right.atMs)) {
    const atMs = startMs + timelineEvent.atMs;
    const delta = atMs - currentTime;
    if (delta > 0) await page.clock.fastForward(delta);
    await sampleFrameAnimations(page, atMs);
    await captureHostDispatch(page, timelineEvent.listener, timelineEvent.event);
    await sampleFrameAnimations(page, atMs);
    await page.clock.fastForward(1);
    currentTime = atMs + 1;
  }
  return currentTime;
}

/** Virtual time a run with `lateSize` gives the widget after its size changed, before the fixture and the steps. */
const LATE_SIZE_WAIT_MS = 1_000;
/** One clock jump fires a timer once, and a rebuild is a debounce plus what it starts, so the wait takes four. */
const LATE_SIZE_WAIT_STEP_MS = 250;

/**
 * Gives the loaded widget another size, as StreamElements does to a layer, and waits in real time for the widget's
 * window to get its `resize` event: the browser sends it with its next rendered frame, which the paused clock does not drive.
 */
async function resizeWidget(opened: OpenSceneResult, size: WidgetSize): Promise<void> {
  const resize = async () => {
    // Inside an object, so that evaluateHandle returns before the event; installed before the size changes.
    const seen = await opened.frame().evaluateHandle(({width, height}) => ({
      resized: new Promise<void>((resolvePromise) => {
        window.addEventListener("resize", () => {
          if (window.innerWidth === width && window.innerHeight === height) resolvePromise();
        }, {capture: true});
      })
    }), {width: size.width, height: size.height});
    await opened.page.evaluate((value) => {
      const captureWindow = window as unknown as {__SWS_CAPTURE__: {resize: (value: WidgetSize) => void}};
      captureWindow.__SWS_CAPTURE__.resize(value);
    }, {width: size.width, height: size.height});
    await seen.evaluate(({resized}) => resized);
    await seen.dispose();
  };
  await withRealDeadline(resize(), SETTLE_DEADLINE_MS, async () => new StudioError(
    "SCENARIO_LATE_SIZE_TIMEOUT",
    `The widget's window got no resize event to ${size.width}x${size.height} within ${SETTLE_DEADLINE_MS}ms of real time.`
  ));
}

/** The size of every element under the widget's body, with a selector for each. */
async function measureElements(frame: Frame): Promise<MeasuredElement[]> {
  return frame.evaluate(() => {
    const measured: {path: string; width: number; height: number}[] = [];
    const parents: {element: Element; path: string}[] = [{element: document.body, path: "body"}];
    // The loop also visits the parents it adds.
    for (const parent of parents) {
      for (const [index, element] of [...parent.element.children].entries()) {
        const id = element.getAttribute("id");
        const path = `${parent.path} > ${CSS.escape(element.localName)}${id ? `#${CSS.escape(id)}` : ""}:nth-child(${index + 1})`;
        const {width, height} = element.getBoundingClientRect();
        measured.push({path, width, height});
        parents.push({element, path});
      }
    }
    return measured;
  });
}

async function assertStep(frame: Frame, step: Extract<ScenarioStep, {action: "assert"}>): Promise<void> {
  const locator = frame.locator(step.selector);
  const count = await locator.count();
  if (step.exists !== undefined && (count > 0) !== step.exists) {
    throw new Error(`Expected selector "${step.selector}" existence to be ${step.exists}, received count ${count}.`);
  }
  if (step.count !== undefined && count !== step.count) {
    throw new Error(`Expected selector "${step.selector}" count ${step.count}, received ${count}.`);
  }
  if (step.visible !== undefined) {
    const visible = count > 0 && (await locator.first().isVisible());
    if (visible !== step.visible) {
      throw new Error(`Expected selector "${step.selector}" visibility to be ${step.visible}.`);
    }
  }
  if (step.text !== undefined) {
    const text = (await locator.first().textContent()) ?? "";
    if (!text.includes(step.text)) {
      throw new Error(`Expected selector "${step.selector}" to contain "${step.text}", received "${text}".`);
    }
  }
  if (step.attribute) {
    const value = await locator.first().getAttribute(step.attribute.name);
    if (step.attribute.value !== undefined && value !== step.attribute.value) {
      throw new Error(
        `Expected selector "${step.selector}" attribute ${step.attribute.name}="${step.attribute.value}", received "${value}".`
      );
    }
    if (step.attribute.value === undefined && value === null) {
      throw new Error(`Expected selector "${step.selector}" to have attribute ${step.attribute.name}.`);
    }
  }
}

function scenarioScene(project: ResolvedProject, scenario: ScenarioDefinition): SceneDefinition {
  const base = scenario.scene
    ? project.scenes.find((item) => item.id === scenario.scene)?.value
    : project.scenes[0]?.value ?? createDefaultScene(project);
  if (!base) throw new StudioError("SCENE_NOT_FOUND", `Scenario "${scenario.id}" does not resolve to a scene.`);
  return {
    ...base,
    ...(scenario.theme ? {theme: scenario.theme} : {}),
    ...(scenario.fixture ? {fixture: scenario.fixture} : {})
  };
}

interface ScenarioRun {
  errors: string[];
  warnings: string[];
  /** The widget's elements after the fixture and after each step that is not an assert; only with `lateSize`. */
  checkpoints: MeasuredElement[][];
}

interface ScenarioRunOptions {
  fonts?: FontResolver;
  /** Set for the runs of a scenario with `lateSize`: they wait the same time before the fixture, and measure. */
  lateSize?: {
    /** The size the widget gets after it loads; without it, the widget keeps the one it opened at. */
    growTo?: WidgetSize;
    /** The comparison runs skip the asserts: the late run already made them. */
    asserts: boolean;
  };
}

function scenarioError(error: unknown): string {
  const code = error instanceof StudioError && /^(?:FONT|SCENARIO_LATE_SIZE)_/.test(error.code) ? `${error.code}: ` : "";
  return `${code}${error instanceof Error ? error.message : String(error)}`;
}

/** Opens `scene` in its own context, plays the scenario's fixture and steps on it, and closes the context. */
async function playScenario(
  project: ResolvedProject,
  server: StudioServer,
  browser: Browser,
  scenario: ScenarioDefinition,
  scene: SceneDefinition,
  {fonts, lateSize}: ScenarioRunOptions
): Promise<ScenarioRun> {
  const errors: string[] = [];
  const fontWarnings = new Set<string>();
  const checkpoints: MeasuredElement[][] = [];
  let opened: OpenSceneResult | undefined;
  try {
    opened = await openScene(project, server, browser, scene, fonts ? {fonts} : {});
    const current = opened;
    const settleFonts = async () => {
      for (const warning of (await settleAndCheckFonts(current)).warnings) fontWarnings.add(warning);
    };
    const checkpoint = async () => {
      if (!lateSize) return;
      await settleFonts();
      checkpoints.push(await measureElements(current.frame()));
    };
    await settleFonts();
    let time = 0;
    if (lateSize) {
      if (lateSize.growTo) await resizeWidget(opened, lateSize.growTo);
      while (time < LATE_SIZE_WAIT_MS) time = await advanceScenarioStep(opened.page, time, LATE_SIZE_WAIT_STEP_MS);
      await settleFonts();
    }
    time = await replayFixture(opened.page, opened.resolved.fixture, time);
    await checkpoint();
    for (const step of scenario.steps) {
      switch (step.action) {
        case "dispatch":
          await captureHostDispatch(opened.page, step.listener, step.event);
          time = await advanceScenarioStep(opened.page, time, 1);
          break;
        case "updateFields":
          time += (await opened.updateFields(step.fieldData)).virtualMs;
          time = await advanceScenarioStep(opened.page, time, 1);
          break;
        case "wait":
          time = await advanceScenarioStep(opened.page, time, step.ms);
          break;
        case "assert":
          if (lateSize && !lateSize.asserts) break;
          await settleFonts();
          await assertStep(opened.frame(), step);
          break;
      }
      if (step.action !== "assert") await checkpoint();
    }
    await settleFonts();
    const runtimeErrors = (await frameEvents(opened.page))
      .filter((event) => event.type === "frame:error" || event.type === "frame:unhandled-rejection")
      .map((event) => JSON.stringify(event.payload));
    errors.push(...runtimeErrors, ...opened.issues.errors);
  } catch (error) {
    errors.push(scenarioError(error));
  } finally {
    await opened?.context.close();
  }
  return {errors, warnings: [...(opened?.issues.warnings ?? []), ...fontWarnings], checkpoints};
}

/**
 * Plays a scenario with `lateSize`: opened at that size and grown to the scene's viewport, as the scenario itself,
 * then, when that passed, once opened at each of the two sizes and kept there, to find the elements that did not grow.
 * Each run closes its context before the next opens.
 */
async function playLateSize(
  play: (scene: SceneDefinition, lateSize: NonNullable<ScenarioRunOptions["lateSize"]>) => Promise<ScenarioRun>,
  scene: SceneDefinition,
  viewport: WidgetViewport,
  lateSize: WidgetSize,
  fonts: FontResolver | undefined
): Promise<ScenarioRun> {
  const smallScene = sceneAtSize(scene, viewport, lateSize);
  const late = await play(smallScene, {growTo: viewport, asserts: true});
  const comparisons: ScenarioRun[] = [];
  for (const comparison of [scene, smallScene]) {
    if (late.errors.length > 0 || fonts?.hasMissing()) return late;
    const run = await play(comparison, {asserts: false});
    const size = comparison.viewport ?? viewport;
    late.errors.push(...run.errors.map((error) => `Comparison run opened at ${size.width}x${size.height}: ${error}`));
    comparisons.push(run);
  }
  const [expected, small] = comparisons;
  if (late.errors.length > 0 || !expected || !small) return late;
  const message = stuckMessage(stuckElements(late.checkpoints, expected.checkpoints, small.checkpoints), lateSize, viewport);
  if (message) late.errors.push(message);
  return late;
}

/**
 * Runs one scenario and reports failures in its result. The one error it does not swallow is
 * FONTS_MISSING: once any Google Fonts URL was outside the job's package, results are discarded
 * and the workflow refills the package for another pass.
 */
async function runOneScenario(
  project: ResolvedProject,
  server: StudioServer,
  browser: Browser,
  scenario: ScenarioDefinition,
  fonts?: FontResolver
): Promise<ScenarioResult> {
  const startedAt = Date.now();
  let run: ScenarioRun = {errors: [], warnings: [], checkpoints: []};
  let scene: SceneDefinition | undefined;
  const {lateSize} = scenario;
  const viewportOf = (value: SceneDefinition) => value.viewport ?? defaultViewport(project);
  try {
    scene = scenarioScene(project, scenario);
    const issue = lateSize && lateSizeIssue(scenario.id, lateSize, viewportOf(scene));
    if (issue) throw new StudioError("SCENARIO_LATE_SIZE_INVALID", issue);
  } catch (error) {
    scene = undefined;
    run.errors.push(scenarioError(error));
  }
  if (scene) {
    const play = (value: SceneDefinition, late?: ScenarioRunOptions["lateSize"]) =>
      playScenario(project, server, browser, scenario, value, {...(fonts ? {fonts} : {}), ...(late ? {lateSize: late} : {})});
    run = lateSize ? await playLateSize(play, scene, viewportOf(scene), lateSize, fonts) : await play(scene);
  }
  if (fonts?.hasMissing()) throw new FontsMissingError(fonts.missing());
  return {
    id: scenario.id,
    name: scenario.name,
    status: run.errors.length === 0 ? "passed" : "failed",
    durationMs: Date.now() - startedAt,
    errors: run.errors,
    warnings: run.warnings
  };
}

export function scenarioForId(project: ResolvedProject, id: string): ScenarioDefinition {
  const scenario = project.scenarios.find((item) => item.id === id)?.value;
  if (!scenario) throw new StudioError("SCENARIO_NOT_FOUND", `Scenario not found: ${id}`);
  return scenario;
}

export async function runScenarios(
  project: ResolvedProject,
  options: {scenarioIds?: string[]; browserPath?: string; headed?: boolean; fonts?: FontResolver} = {}
): Promise<{results: ScenarioResult[]; browserPath: string}> {
  assertPublicSafeProject(project);
  const selected = options.scenarioIds?.length
    ? options.scenarioIds.map((id) => scenarioForId(project, id))
    : project.scenarios.map((item) => item.value);
  if (selected.length === 0) throw new StudioError("NO_SCENARIOS", "No scenarios are configured for this widget.");

  const server = await startStudioServer(project, {port: 0, watch: false});
  let browser: Browser | undefined;
  try {
    const launched = await launchStudioBrowser({
      ...(options.browserPath ? {browserPath: options.browserPath} : {}),
      ...(options.headed !== undefined ? {headed: options.headed} : {})
    });
    browser = launched.browser;
    const results: ScenarioResult[] = [];
    for (const scenario of selected) {
      try {
        results.push(await runOneScenario(project, server, browser, scenario, options.fonts));
      } catch (error) {
        // Keep running the other scenarios, so one discovery pass collects every missing URL.
        if (!isFontsMissing(error)) throw error;
      }
    }
    if (options.fonts?.hasMissing()) throw new FontsMissingError(options.fonts.missing());
    return {results, browserPath: launched.detection.executablePath ?? "unknown"};
  } finally {
    if (browser) await closeStudioBrowser(browser);
    await server.close();
  }
}

export async function runBrowserSmoke(
  project: ResolvedProject,
  options: {browserPath?: string; headed?: boolean; fonts?: FontResolver} = {}
): Promise<ScenarioResult> {
  const smoke: ScenarioDefinition = {
    schemaVersion: 1,
    id: "browser-smoke",
    name: "Browser smoke",
    ...(project.scenes[0]?.id ? {scene: project.scenes[0].id} : {}),
    steps: []
  };
  const server = await startStudioServer(project, {port: 0, watch: false});
  let browser: Browser | undefined;
  try {
    ({browser} = await launchStudioBrowser({
      ...(options.browserPath ? {browserPath: options.browserPath} : {}),
      ...(options.headed !== undefined ? {headed: options.headed} : {})
    }));
    return await runOneScenario(project, server, browser, smoke, options.fonts);
  } finally {
    if (browser) await closeStudioBrowser(browser);
    await server.close();
  }
}

export const productionFileKeys: (keyof ResolvedWidgetFiles)[] = ["html", "css", "js", "fields"];
