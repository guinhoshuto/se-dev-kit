import {lstat, readFile, unlink} from "node:fs/promises";
import {dirname, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import type {Browser, Page, PageScreenshotOptions} from "playwright-core";
import type {
  CaptureManifestEntry,
  CaptureVariant,
  FontReport,
  JsonObject,
  RecipeDefinition,
  ResolvedProject,
  SceneDefinition,
  VideoDefinition,
  VideoEncoding
} from "../types.js";
import {StudioError, toErrorMessage} from "../shared/errors.js";
import {assertOutputTarget, assertSafeOutputRoot, ensureOutputDirectory} from "../shared/paths.js";
import {stableStringify} from "../shared/json.js";
import {buildInfo} from "../build-info.js";
import {STUDIO_VERSION} from "../version.js";
import {loadMarketplacePreset, marketplaceRecipeIssues} from "../config/presets.js";
import {recipeSchema} from "../config/schemas.js";
import {startStudioServer} from "../server/server.js";
import {buildAssetMap} from "../server/assets.js";
import {
  captureHostDispatch,
  captureHostSettle,
  checkOpenedFonts,
  frameEvents,
  openScene,
  sampleFrameAnimations,
  settleAndCheckFonts,
  SETTLE_DEADLINE_MS,
  type OpenSceneResult
} from "../scenarios/runner.js";
import {compileVariantTutorial, EMULATE_MENU, stillFrameIndex, tutorialCamera, tutorialSamples, videoStillNames} from "../tutorial/variant.js";
import type {TutorialTimeline} from "../tutorial/timeline.js";
import {videoWidgetEvents} from "../tutorial/preview.js";
import {DEFAULT_FIXED_TIME, DEFAULT_SEED} from "../scenarios/state.js";
import {closeStudioBrowser, closeTimeoutDetail, launchStudioBrowser, pageViewport, type BrowserDetection, type FontRoute} from "./browser.js";
import {withinLoad, type LoadDeadlineOptions} from "./load-deadline.js";
import {FontsMissingError, type FontResolver} from "../fonts/resolver.js";
import {hashFile, hashJson, sha256} from "./hash.js";
import {assertRecipeMatrixCardinality, expandRecipe} from "./matrix.js";
import {reviewItems, reviewTags, type ReviewItem} from "./review.js";
import {detectMediaTooling, encodeFrameSequence, type MediaTooling} from "./media.js";
import {
  atomicWriteFile,
  createAtomicTarget,
  discardFrameSequence,
  preflightOutputTargets,
  removeTemporaryFiles,
  type TemporaryFiles
} from "./output.js";
import {
  assertDiskBudget,
  diskBudget,
  diskFullError,
  estimateRenderBytes,
  isNoSpaceError,
  measureFreeSpace,
  type DiskBudget,
  type RenderByteEstimate,
  type RenderProgress,
  type StatfsFunction
} from "./disk.js";
import {findExecutable, runExecutable} from "../validation/tools.js";
import {assertPublicSafeProject} from "../validation/privacy.js";
import {variantVideoSizeProblem} from "../validation/video-size.js";
import {sampleMediaHashes as sampleMediaHashesFor} from "../config/sample-media.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export const DEFAULT_RENDER_TARGET_LIMIT = 10_000;

export interface RenderOptions {
  outputRoot?: string;
  force?: boolean;
  dryRun?: boolean;
  allowLargeMatrix?: boolean;
  allowLargeRender?: boolean;
  matrixLimit?: number;
  allowIntermediate?: boolean;
  browserPath?: string;
  headed?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** Overrides `outputs.video.keepFrames`. */
  keepFrames?: boolean;
  /** Render even when the estimated peak exceeds the free-space budget. */
  allowLowDisk?: boolean;
  /** Replaces `statfs` from `node:fs/promises` when measuring free space; for tests. */
  statfs?: StatfsFunction;
  /** Answers Google Fonts requests with `route.fulfill` from trusted data; without it they stay blocked. */
  fontRoute?: FontRoute;
  /**
   * The hosted job's font package. On the first URL outside it the render becomes a discovery
   * pass: no more screenshots or encodes, but every variant's timeline still runs, and the render
   * ends with FONTS_MISSING listing every missing URL. The manifest gains `fonts`.
   */
  fonts?: FontResolver;
  /**
   * A browser from launchStudioBrowser to render in, instead of launching one; the caller closes it,
   * and `browserPath` and `headed` are ignored. One process renders several recipes with one Chrome.
   */
  browser?: {browser: Browser; detection: BrowserDetection};
  /** Receives one timestamped event per phase, so a render that hangs shows the phase it stopped in. */
  trace?: (event: RenderTraceEvent) => void;
  /** The CLI options of this render, recorded as `studio.cliFlags` in the manifest; hosted jobs have none. */
  cliFlags?: string[];
}

/** Per-run replacements for a recipe's `outputs.video` timing, from `render --fps` and `--duration`. */
export interface VideoOverrides {
  fps?: number;
  durationMs?: number;
}

/**
 * The recipe with its video timing replaced, validated as a recipe. The result is what renders and what
 * the manifest records; a recipe without an enabled video cannot take an override.
 */
export function withVideoOverrides(recipe: RecipeDefinition, overrides: VideoOverrides): RecipeDefinition {
  if (overrides.fps === undefined && overrides.durationMs === undefined) return recipe;
  const video = recipe.outputs?.video;
  if (!video?.enabled) {
    throw new StudioError("VIDEO_OVERRIDE_INVALID", `Recipe "${recipe.id}" has no enabled video, so --fps and --duration do not apply.`);
  }
  const next: RecipeDefinition = {
    ...recipe,
    outputs: {
      ...recipe.outputs,
      video: {
        ...video,
        ...(overrides.fps !== undefined ? {fps: overrides.fps} : {}),
        ...(overrides.durationMs !== undefined ? {durationMs: overrides.durationMs} : {})
      }
    }
  };
  const parsed = recipeSchema.safeParse(next);
  if (!parsed.success) {
    throw new StudioError(
      "VIDEO_OVERRIDE_INVALID",
      `Recipe "${recipe.id}" with the override is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}.`,
      "--fps takes an integer from 1 to 120, and --duration milliseconds from 100 to 600000."
    );
  }
  return next;
}

/** What the tutorial host measured in setup and the camera plan it made; mirrors TutorialPlanRecord in tutorial-host.ts. */
export interface TutorialPlanRecord extends JsonObject {
  endMs: number;
  layout: JsonObject;
  camera: JsonObject;
}

/** Lays out the editor replica for the timeline and plans the camera; nothing is drawn. */
async function setupTutorial(opened: OpenSceneResult, tutorial: TutorialTimeline, variant: CaptureVariant): Promise<TutorialPlanRecord> {
  const setup: unknown = {
    timeline: tutorial,
    menu: EMULATE_MENU,
    viewport: {width: opened.resolved.viewport.width, height: opened.resolved.viewport.height},
    output: {width: opened.resolved.output.width, height: opened.resolved.output.height},
    // Frames are clipped to the scene crop, so the tutorial camera frames the crop.
    crop: variant.scene.crop ?? null
  };
  const record = await opened.page.evaluate(
    (value) => (window as unknown as {__SWS_TUTORIAL__: {setup: (options: unknown) => Promise<unknown>}}).__SWS_TUTORIAL__.setup(value),
    setup
  );
  return JSON.parse(JSON.stringify(record)) as TutorialPlanRecord;
}

export interface RenderTraceEvent {
  /** ISO time of the event. */
  at: string;
  /** Milliseconds since the render started its browser work. */
  elapsedMs: number;
  phase: string;
  variant?: string;
  detail?: string;
}

/** Fonts as the manifest records them for one artifact. */
interface ArtifactFonts {
  families: FontReport["families"];
  warnings: string[];
  /** Virtual time added to a still so canvas text drawn in fallback could redraw with its face. */
  redrawMs: number;
}

/** A still's PNG (a tutorial `still` step, or one of a stage video's `stills`): the frame it copies and where it was written. */
interface VideoStill {
  name: string;
  camera: "video" | "full";
  /** Timeline time of the step. */
  atMs: number;
  frame: number;
  timestampMs: number;
  path: string;
}

/** One field change of a tutorial video: its time, and the virtual time a reload's ready selector used. */
interface FieldUpdateRecord {
  atMs: number;
  virtualMs: number;
}

function manifestFonts(fonts: ArtifactFonts | undefined): JsonObject | undefined {
  if (!fonts || (fonts.families.length === 0 && fonts.warnings.length === 0 && fonts.redrawMs === 0)) return undefined;
  return JSON.parse(JSON.stringify(fonts)) as JsonObject;
}

/**
 * Settles fonts before a still. When canvas text was drawn before its face loaded, advances the
 * clock one 16 ms frame at a time, up to three times, so the widget's next frame redraws it.
 */
async function settleStill(opened: OpenSceneResult): Promise<ArtifactFonts> {
  const warnings = new Set<string>();
  let {report, warnings: found} = await settleAndCheckFonts(opened);
  found.forEach((warning) => warnings.add(warning));
  let redrawMs = 0;
  for (let attempt = 0; attempt < 3 && report.redrawNeeded; attempt += 1) {
    await opened.page.clock.runFor(16);
    redrawMs += 16;
    ({report, warnings: found} = await settleAndCheckFonts(opened));
    found.forEach((warning) => warnings.add(warning));
  }
  return {families: report.families, warnings: [...warnings], redrawMs};
}

/**
 * `manifest.fonts` of a hosted render: the package's epoch and User-Agent, what this render served
 * (and its digest, which covers only that, so the preview adding lock entries never changes it),
 * the font warnings of every artifact, and the virtual time added for canvas redraws.
 */
function jobFonts(fonts: FontResolver, account: {issues: Set<string>; redrawMs: number}): JsonObject {
  const report = fonts.report();
  return JSON.parse(JSON.stringify({...report, issues: [...account.issues].sort(), redrawMs: account.redrawMs})) as JsonObject;
}

export interface RenderPlan {
  recipe: string;
  outputRoot: string;
  variants: {id: string; scene: string; theme: string | null; output: {width: number; height: number}}[];
  targets: string[];
  count: number;
  totalFrames: number;
  totalTargets: number;
  /** Estimated bytes per variant and in total, including the peak while frames exist. */
  estimate: RenderByteEstimate;
  /** Free space on the output volume against the estimated peak. */
  disk: DiskBudget;
  /** Problems that do not stop the render, each starting with its code; absent when there are none. */
  warnings?: string[];
}

/**
 * The warning for a tutorial that changes fields in `event` mode while the widget's script never names
 * `onWidgetUpdate`: the widget would not react, and StreamElements reloads it instead.
 */
export function fieldUpdateWarnings(options: {mode: "reload" | "event"; changesFields: boolean; widgetScript: string}): string[] {
  if (options.mode !== "event" || !options.changesFields || options.widgetScript.includes("onWidgetUpdate")) return [];
  return [
    "FIELD_UPDATE_NO_LISTENER: widget.fieldUpdate is \"event\" and the tutorial changes fields, but the widget's script never " +
      "listens to onWidgetUpdate, so the video will show the panel change and the widget stay as it was. Remove fieldUpdate " +
      "(the default \"reload\" reloads the widget, as the StreamElements editor does) or handle onWidgetUpdate."
  ];
}

export interface RenderResult {
  plan: RenderPlan;
  status: "dry-run" | "final" | "intermediate" | "unvalidated";
  manifestPath?: string;
  artifacts: string[];
}

export interface InputSnapshot {
  digest: string;
  inputHashes: JsonObject;
  sourceHashes: JsonObject;
  assetHashes: JsonObject;
  /** Built-in `sws-sample:` media used by any catalog, hashed from the verified bytes the server serves. */
  sampleMediaHashes: JsonObject;
}

interface RenderWorkload {
  totalFrames: bigint;
  totalTargets: bigint;
}

function portable(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function imageDimensions(buffer: Buffer): {width: number; height: number} | undefined {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return {width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20)};
  }
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
  let offset = 2;
  const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  while (offset + 8 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === undefined) break;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buffer.length) break;
    if (startOfFrame.has(marker)) {
      return {height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7)};
    }
    offset += 2 + length;
  }
  return undefined;
}

function mimeType(path: string): string {
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".mp4")) return "video/mp4";
  if (path.endsWith(".webm")) return "video/webm";
  if (path.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

async function describeArtifact(
  outputRoot: string,
  path: string,
  dimensions?: {width: number; height: number}
): Promise<JsonObject> {
  const bytes = await readFile(path);
  const decodedDimensions = imageDimensions(bytes) ?? dimensions;
  return {
    file: portable(outputRoot, path),
    mimeType: mimeType(path),
    bytes: bytes.byteLength,
    sha256: sha256(bytes),
    ...(decodedDimensions ? decodedDimensions : {})
  };
}

/** Exported for provenance tests; renders call it before and after every variant. */
export async function captureInputSnapshot(project: ResolvedProject, recipe: RecipeDefinition): Promise<InputSnapshot> {
  const inputHashes: JsonObject = {};
  for (const [kind, filePath] of Object.entries(project.files)) inputHashes[kind] = await hashFile(filePath);
  if (project.configPath) inputHashes.config = await hashFile(project.configPath);
  inputHashes.resolvedConfig = hashJson(JSON.parse(JSON.stringify(project.config)) as JsonObject);
  inputHashes.themes = hashJson(JSON.parse(JSON.stringify(project.themes.map((item) => item.value))));
  inputHashes.fixtures = hashJson(JSON.parse(JSON.stringify(project.fixtures.map((item) => item.value))));
  inputHashes.scenes = hashJson(JSON.parse(JSON.stringify(project.scenes.map((item) => item.value))));
  inputHashes.recipe = hashJson(JSON.parse(JSON.stringify(recipe)) as JsonObject);

  const sourceHashes: JsonObject = {};
  const catalogs = [
    ["theme", project.themes],
    ["fixture", project.fixtures],
    ["scene", project.scenes],
    ["scenario", project.scenarios],
    ["recipe", project.recipes]
  ] as const;
  for (const [kind, items] of catalogs) {
    for (const item of items) {
      if (item.filePath) sourceHashes[`${kind}:${item.id}`] = await hashFile(item.filePath);
    }
  }
  if (project.adapterPath) sourceHashes.adapter = await hashFile(project.adapterPath);

  const assetHashes: JsonObject = {};
  const assets = await buildAssetMap(project);
  for (const [key, asset] of [...assets.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    assetHashes[key] = await hashFile(asset.filePath);
  }
  inputHashes.assets = hashJson(assetHashes);
  const sampleMediaHashes: JsonObject = await sampleMediaHashesFor({
    fieldDefaults: project.fieldDefaults,
    channel: project.config.channel ?? {},
    themes: project.themes.map((item) => item.value),
    fixtures: project.fixtures.map((item) => item.value),
    scenes: project.scenes.map((item) => item.value),
    scenarios: project.scenarios.map((item) => item.value),
    recipes: project.recipes.map((item) => item.value),
    recipe
  });
  // The key is added only when samples are used, so digests of sample-free projects are unchanged.
  const digest = hashJson({
    inputHashes,
    sourceHashes,
    assetHashes,
    ...(Object.keys(sampleMediaHashes).length > 0 ? {sampleMediaHashes} : {})
  });
  return {digest, inputHashes, sourceHashes, assetHashes, sampleMediaHashes};
}

async function assertInputsUnchanged(project: ResolvedProject, recipe: RecipeDefinition, expected: InputSnapshot): Promise<void> {
  const current = await captureInputSnapshot(project, recipe);
  if (current.digest !== expected.digest) {
    throw new StudioError(
      "INPUT_CHANGED_DURING_RENDER",
      "Widget source, configuration, catalog data, adapter, or an allowlisted asset changed during rendering.",
      "Review the edits, then rerun the complete recipe with --force so every variant uses one input snapshot."
    );
  }
}

async function widgetCommit(widgetRoot: string): Promise<string | null> {
  const git = await findExecutable("git");
  if (!git) return null;
  const result = await runExecutable(git, ["rev-parse", "HEAD"], {cwd: widgetRoot, maxOutputBytes: 1024});
  return result.code === 0 && /^[a-f0-9]{40,64}$/i.test(result.stdout.trim()) ? result.stdout.trim() : null;
}

function targetPaths(
  outputRoot: string,
  recipe: RecipeDefinition,
  variants: CaptureVariant[],
  includeVideo: boolean
): string[] {
  const targets: string[] = [];
  const directory = resolve(outputRoot, recipe.id);
  const screenshots = recipe.outputs?.screenshots !== false;
  const stills = videoStillNames(recipe.outputs?.video);
  for (const variant of variants) {
    const format = variant.output.format ?? "png";
    if (screenshots) targets.push(resolve(directory, `${variant.id}.${format === "jpeg" ? "jpg" : "png"}`));
    const thumbnail = recipe.outputs?.thumbnails;
    if (thumbnail) {
      targets.push(resolve(directory, `${variant.id}-thumb.${thumbnail.format === "jpeg" ? "jpg" : "png"}`));
    }
    const video = recipe.outputs?.video;
    if (video?.enabled) {
      const frameCount = videoFrameCount(video);
      for (let index = 0; index < frameCount; index += 1) {
        targets.push(resolve(directory, variant.id, "frames", `frame-${String(index).padStart(4, "0")}.png`));
      }
      targets.push(resolve(directory, variant.id, "frames", "frames.json"));
      for (const name of stills) targets.push(resolve(directory, `${variant.id}-still-${name}.png`));
      if (includeVideo) targets.push(resolve(directory, `${variant.id}.${video.format ?? "mp4"}`));
    }
  }
  if (recipe.outputs?.contactSheet) targets.push(resolve(directory, "contact-sheet.png"));
  targets.push(resolve(directory, "manifest.json"));
  return targets;
}

function videoFrameCount(video: VideoDefinition): number {
  if (!Number.isSafeInteger(video.durationMs) || video.durationMs < 1) {
    throw new StudioError("VIDEO_TIMING_INVALID", `Video durationMs must be a positive safe integer; received ${String(video.durationMs)}.`);
  }
  if (!Number.isSafeInteger(video.fps) || video.fps < 1) {
    throw new StudioError("VIDEO_TIMING_INVALID", `Video fps must be a positive safe integer; received ${String(video.fps)}.`);
  }
  const count = (BigInt(video.durationMs) * BigInt(video.fps) + 500n) / 1000n;
  const normalized = count > 0n ? count : 1n;
  if (normalized > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new StudioError(
      "RENDER_LIMIT_EXCEEDED",
      `Video timing expands to ${normalized.toString()} frames per variant, which cannot be represented safely.`
    );
  }
  return Number(normalized);
}

function renderWorkload(
  recipe: RecipeDefinition,
  variantCount: bigint,
  includeVideo: boolean
): RenderWorkload {
  const video = recipe.outputs?.video?.enabled ? recipe.outputs.video : undefined;
  const frameCountPerVariant = video ? videoFrameCount(video) : 0;
  let targetsPerVariant = 0n;
  if (recipe.outputs?.screenshots !== false) targetsPerVariant += 1n;
  if (recipe.outputs?.thumbnails) targetsPerVariant += 1n;
  if (video) targetsPerVariant += BigInt(frameCountPerVariant) + 1n + (includeVideo ? 1n : 0n) + BigInt(videoStillNames(video).length);
  const totalFrames = variantCount * BigInt(frameCountPerVariant);
  const totalTargets = variantCount * targetsPerVariant
    + (recipe.outputs?.contactSheet ? 1n : 0n)
    + 1n;
  return {totalFrames, totalTargets};
}

function assertRenderWorkload(recipe: RecipeDefinition, workload: RenderWorkload, allowLargeRender: boolean): void {
  const maximumSafeCount = BigInt(Number.MAX_SAFE_INTEGER);
  if (workload.totalTargets > maximumSafeCount || workload.totalFrames > maximumSafeCount) {
    throw new StudioError(
      "RENDER_LIMIT_EXCEEDED",
      `Recipe "${recipe.id}" expands to ${workload.totalFrames.toString()} video frames and ${workload.totalTargets.toString()} planned files, which cannot be represented safely.`,
      "Reduce the matrix or video duration. --allow-large-render cannot bypass the safe-integer boundary."
    );
  }
  if (workload.totalTargets > BigInt(DEFAULT_RENDER_TARGET_LIMIT) && !allowLargeRender) {
    throw new StudioError(
      "RENDER_LIMIT_EXCEEDED",
      `Recipe "${recipe.id}" expands to ${workload.totalFrames.toString()} video frames and ${workload.totalTargets.toString()} planned files, above the limit of ${DEFAULT_RENDER_TARGET_LIMIT}.`,
      "Reduce the matrix, duration, or FPS, or pass --allow-large-render after reviewing the workload."
    );
  }
}

/** A still's replay samples animations at least this often, like a 60 Hz browser frame. */
const STILL_SAMPLE_STEP_MS = 16;

/**
 * Advances the paused clock from `fromMs` to `toMs` in steps of at most 16 ms and samples CSS/Web
 * Animations after each, then at `toMs` even when there is nothing to advance. An animation that a
 * timer starts in between is first seen, and so starts, within one step of its timer, as in a browser,
 * instead of at the end of one long jump, which would leave it at its first frame.
 */
async function advanceSampling(page: Page, fromMs: number, toMs: number): Promise<void> {
  for (let time = fromMs; time < toMs; ) {
    const step = Math.min(STILL_SAMPLE_STEP_MS, toMs - time);
    await page.clock.fastForward(step);
    time += step;
    if (time < toMs) await sampleFrameAnimations(page, time);
  }
  await sampleFrameAnimations(page, toMs);
}

async function replayUntil(page: Page, variant: CaptureVariant, targetTimeMs: number): Promise<void> {
  let currentTime = 0;
  for (const timelineEvent of [...(variant.fixture?.events ?? [])].sort((left, right) => left.atMs - right.atMs)) {
    if (timelineEvent.atMs > targetTimeMs) break;
    await advanceSampling(page, currentTime, timelineEvent.atMs);
    await captureHostDispatch(page, timelineEvent.listener, timelineEvent.event);
    await sampleFrameAnimations(page, timelineEvent.atMs);
    await page.clock.fastForward(1);
    currentTime = timelineEvent.atMs + 1;
  }
  await advanceSampling(page, currentTime, targetTimeMs);
}

async function screenshotScene(
  page: Page,
  variant: CaptureVariant,
  outputRoot: string,
  target: string,
  temporaryFiles: TemporaryFiles
): Promise<void> {
  const atomic = await createAtomicTarget(outputRoot, target, temporaryFiles);
  await sceneScreenshot(page, variant, atomic.temporaryPath);
  await atomic.commit();
}

/** The scene's pixels, cropped as the variant asks; written to `path` when given, and returned. */
async function sceneScreenshot(page: Page, variant: CaptureVariant, path?: string): Promise<Buffer> {
  const format = variant.output.format ?? "png";
  const base: PageScreenshotOptions = {
    ...(path ? {path} : {}),
    type: format,
    scale: "css",
    animations: "allow",
    omitBackground: format === "png" && (variant.background.color === "transparent" || !variant.background.color)
  };
  if (format === "jpeg") base.quality = variant.output.quality ?? 90;
  if (variant.scene.crop) return page.screenshot({...base, clip: variant.scene.crop});
  return page.locator("#capture-stage").screenshot(base);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** How long a thumbnail's screenshot, or the drawing of a contact sheet, may take on an idle machine; the load per core stretches it. */
export const THUMBNAIL_SCREENSHOT_MS = 30_000;

/** The error of Chrome not doing `what` in the time `withinLoad` gave it. */
const unanswered = (code: string, what: string): LoadDeadlineOptions["expired"] => (grantedMs, began, now) => new StudioError(
  code,
  `Chrome did not ${what} within ${grantedMs / 1000} s (load ${began.load.toFixed(1)} when the wait began, ${now.load.toFixed(1)} when it ended, ${now.cores} cores).`,
  "The machine may be busy with another render: check for running headless Chrome, wait, and retry."
);

/**
 * Waits for two frames that `page` draws, before the screenshot of a page that was just opened. When the page's window
 * changes its size, Chrome's surface has the window's height less its own frame, 87 px on macOS, until the next frame: a
 * screenshot taken then repeats the page's top rows below it, and nothing fails (#129). Playwright sizes the window as it
 * opens the page, most likely what a fresh Chrome was late with: its wrong thumbnails repeat from the same row. The page
 * cannot tell, since its `innerHeight` is the emulated one all along.
 */
const drawn = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));

/**
 * Scales the image at `sourcePath` into a thumbnail. Chrome never answers the screenshot of an idle page that is too
 * short (MIN_PAGE_HEIGHT, #97), so a short thumbnail is drawn at the top of a taller page and its screenshot clipped.
 */
export async function renderThumbnail(
  browser: Browser,
  sourcePath: string,
  outputRoot: string,
  target: string,
  thumbnail: NonNullable<RecipeDefinition["outputs"]>["thumbnails"],
  temporaryFiles: TemporaryFiles,
  {limitMs = THUMBNAIL_SCREENSHOT_MS, read}: {limitMs?: number; read?: LoadDeadlineOptions["read"]} = {}
): Promise<void> {
  if (!thumbnail) return;
  const {width, height} = thumbnail;
  const page = await browser.newPage({viewport: pageViewport(thumbnail), deviceScaleFactor: 1});
  try {
    const extension = sourcePath.endsWith(".jpg") ? "jpeg" : "png";
    const data = (await readFile(sourcePath)).toString("base64");
    await page.setContent(`<!doctype html><style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}img{display:block;width:100%;height:${height}px;object-fit:${thumbnail.fit ?? "contain"}}</style><img alt="" src="data:image/${extension};base64,${data}">`);
    await page.locator("img").evaluate(async (image) => (image as HTMLImageElement).decode());
    const atomic = await createAtomicTarget(outputRoot, target, temporaryFiles);
    const type = thumbnail.format ?? "png";
    // withinLoad keeps the deadline: Playwright's own is fixed, whatever the machine's load.
    const screenshot = drawn(page).then(() => page.screenshot({
      path: atomic.temporaryPath,
      type,
      ...(type === "jpeg" ? {quality: 88} : {}),
      clip: {x: 0, y: 0, width, height},
      timeout: 0
    }));
    await withinLoad(screenshot, limitMs, {read, expired: unanswered("THUMBNAIL_TIMEOUT", `answer the ${width}x${height} thumbnail's screenshot`)});
    await atomic.commit();
  } finally {
    await page.close();
  }
}

/** A sheet cell's image: its source and pixel size. */
export interface SheetImage {
  src: string;
  width: number;
  height: number;
}

/** A sheet image as a data URL with the pixel size its bytes declare (PNG or JPEG). */
function sheetImage(bytes: Buffer, mime: "png" | "jpeg"): SheetImage {
  const size = imageDimensions(bytes);
  if (!size) throw new StudioError("SHEET_IMAGE_INVALID", "A contact sheet image is neither a PNG nor a JPEG with a readable size.");
  return {src: `data:image/${mime};base64,${bytes.toString("base64")}`, ...size};
}

/**
 * A sheet page: one cell per image, with its caption (HTML, already escaped) under it. Each image is scaled to
 * fit its cell and drawn over a checkerboard of its own size, so transparent pixels show as the checkerboard and
 * the rest of the cell stays plain.
 */
function sheetHtml(cells: (SheetImage & {caption: string})[], columns: number, cellHeight: number): string {
  // The cell's border takes one pixel on each side.
  const innerHeight = cellHeight - 2;
  const figures = cells.map((cell) =>
    `<figure><div><img alt="" src="${cell.src}" style="width:min(100%,calc(${innerHeight}px * ${cell.width} / ${cell.height}))"></div><figcaption>${cell.caption}</figcaption></figure>`);
  return `<!doctype html><style>
      *{box-sizing:border-box}html,body{margin:0;background:#0b0d12;color:#e9edf5;font:14px ui-monospace,SFMono-Regular,Menlo,monospace}
      main{padding:32px;display:grid;grid-template-columns:repeat(${columns},1fr);gap:24px}
      figure{margin:0;min-width:0}figure>div{height:${cellHeight}px;display:grid;place-items:center;overflow:hidden;background:#171b23;border:1px solid #2c3340}
      img{display:block;height:auto;background:repeating-conic-gradient(#2a2e36 0 25%,#1f2229 0 50%) 0 0/16px 16px}
      figcaption{padding:12px 2px 0;color:#aeb8c8;overflow-wrap:anywhere}
      figcaption b{color:#fff}
    </style><main>${figures.join("")}</main>`;
}

/** The contact sheet page: one cell per screenshot, captioned with the screenshot's review code and its variant id. */
export function contactSheetHtml(cells: (SheetImage & {id: string})[], review: readonly ReviewItem[]): string {
  const codes = new Map(review.filter((item) => item.kind === "screenshot").map((item) => [item.variant, item.code]));
  return sheetHtml(
    cells.map((cell) => ({src: cell.src, width: cell.width, height: cell.height, caption: `<b>${escapeHtml(codes.get(cell.id) ?? "")}</b> · ${escapeHtml(cell.id)}`})),
    Math.min(3, Math.max(1, cells.length)),
    326
  );
}

/** The `render --sheet-at` page: one cell per variant and instant, captioned with both. */
export function sheetAtHtml(cells: (SheetImage & {variant: string; timestampMs: number})[]): string {
  return sheetHtml(
    cells.map((cell) => ({src: cell.src, width: cell.width, height: cell.height, caption: `<b>${escapeHtml(cell.variant)}</b> · ${cell.timestampMs} ms`})),
    Math.min(2, Math.max(1, cells.length)),
    420
  );
}

/** Screenshots a sheet page 1600 CSS pixels wide, whole, into the atomic target; `height` is the viewport's. */
async function renderSheet(
  browser: Browser,
  html: string,
  height: number,
  outputRoot: string,
  target: string,
  temporaryFiles: TemporaryFiles
): Promise<void> {
  const page = await browser.newPage({viewport: {width: 1600, height}, deviceScaleFactor: 1});
  try {
    await page.setContent(html);
    await Promise.all(await page.locator("img").evaluateAll((images) => images.map((image) => (image as HTMLImageElement).decode())));
    const atomic = await createAtomicTarget(outputRoot, target, temporaryFiles);
    await withinLoad(drawn(page), THUMBNAIL_SCREENSHOT_MS, {expired: unanswered("SHEET_TIMEOUT", "draw the contact sheet")});
    await page.screenshot({path: atomic.temporaryPath, type: "png", fullPage: true});
    await atomic.commit();
  } finally {
    await page.close();
  }
}

async function renderContactSheet(
  browser: Browser,
  items: {id: string; path: string}[],
  review: readonly ReviewItem[],
  outputRoot: string,
  target: string,
  temporaryFiles: TemporaryFiles
): Promise<void> {
  const cells = await Promise.all(
    items.map(async (item) => ({id: item.id, ...sheetImage(await readFile(item.path), item.path.endsWith(".jpg") ? "jpeg" : "png")}))
  );
  const rows = Math.max(1, Math.ceil(items.length / Math.min(3, Math.max(1, items.length))));
  await renderSheet(browser, contactSheetHtml(cells, review), 80 + rows * 390, outputRoot, target, temporaryFiles);
}

async function renderVideoFrames(options: {
  project: ResolvedProject;
  server: Awaited<ReturnType<typeof startStudioServer>>;
  browser: Browser;
  variant: CaptureVariant;
  video: VideoDefinition;
  outputRoot: string;
  recipeDirectory: string;
  temporaryFiles: TemporaryFiles;
  onFrame: (written: number) => void;
  fontRoute?: FontRoute;
  fonts?: FontResolver;
  /**
   * `render --sheet-at`: draw only these instants (ascending milliseconds) and return them as PNG bytes;
   * no frame file, frames.json, or still is written.
   */
  sampleAt?: readonly number[];
}): Promise<{
  /** True when a font was outside the package: frames stopped, and nothing below was written. */
  discovery: boolean;
  fonts: ArtifactFonts;
  /** How the tutorial's field changes reached the widget, for the manifest; absent without any. */
  fieldUpdate?: JsonObject;
  /** Tutorial videos only: the setup's layout and camera plan, for the manifest. */
  tutorialPlan?: TutorialPlanRecord;
  framesDirectory: string;
  framesManifest: string;
  frameFiles: string[];
  /** One per tutorial `still` step or stage video still: a copy of the first frame at or after it, kept with the video. */
  stills: VideoStill[];
  /** The exact frames.json content and text, so the manifest keeps them after the files are discarded. */
  sequence: JsonObject;
  sequenceText: string;
  /** `sampleAt` only: one PNG per requested instant, in order. */
  samples?: {timestampMs: number; png: Buffer}[];
}> {
  const tutorial: TutorialTimeline | undefined = options.video.mode === "tutorial"
    ? compileVariantTutorial(options.project, options.variant, options.video, await tutorialSamples(options.project, options.video))
    : undefined;
  const opened = await openScene(
    options.project,
    options.server,
    options.browser,
    options.variant.scene,
    {
      ...(tutorial
        ? {host: "tutorial" as const, camera: tutorialCamera(tutorial), background: {id: "tutorial-editor", color: "transparent"}}
        : {}),
      ...(options.fonts ? {fonts: options.fonts} : options.fontRoute ? {fontRoute: options.fontRoute} : {})
    }
  );
  const fontWarnings = new Set<string>();
  let fontFamilies: FontReport["families"] = [];
  // Font failures fail the frame where they happen, not the end of the video.
  const noteFonts = (report: FontReport | undefined, full: boolean) => {
    for (const warning of checkOpenedFonts(opened, report).warnings) fontWarnings.add(warning);
    if (report && full) fontFamilies = report.families;
  };
  const discovering = () => options.fonts?.hasMissing() ?? false;
  const framesDirectory = resolve(options.recipeDirectory, options.variant.id, "frames");
  const frameCount = videoFrameCount(options.video);
  const frames: {file: string; timestampMs: number; sha256: string}[] = [];
  const timestamps = options.sampleAt ?? Array.from({length: frameCount}, (_, index) => Math.round((index * 1000) / options.video.fps));
  const samples: {timestampMs: number; png: Buffer}[] = [];
  const stillTimes = tutorial?.stills ?? (options.video.stills ?? []).map((still) => ({...still, camera: "video" as const}));
  const stillPlan = stillTimes.map((still) => ({...still, frame: stillFrameIndex(still.atMs, options.video.fps, frameCount)}));
  const stills: VideoStill[] = [];
  const fieldUpdates: FieldUpdateRecord[] = [];
  let currentTime = 0;
  let eventIndex = 0;
  const events = videoWidgetEvents(options.variant, tutorial);
  let tutorialPlan: TutorialPlanRecord | undefined;
  // Where the recording is, for the message of a FONT_SETTLE_TIMEOUT.
  let step = tutorial ? "the first settle, before the tutorial setup" : "the first settle";
  try {
    noteFonts(await captureHostSettle(opened.page), true);
    if (tutorial) tutorialPlan = await setupTutorial(opened, tutorial, options.variant);
    for (const [index, timestampMs] of timestamps.entries()) {
      while (events[eventIndex] && events[eventIndex]!.atMs <= timestampMs) {
        const timelineEvent = events[eventIndex]!;
        step = timelineEvent.kind === "fields" ? `the field change at ${timelineEvent.atMs} ms` : `the ${timelineEvent.listener} event at ${timelineEvent.atMs} ms`;
        const delta = timelineEvent.atMs - currentTime;
        if (delta > 0) await opened.page.clock.fastForward(delta);
        await sampleFrameAnimations(opened.page, timelineEvent.atMs);
        let settledAtMs = timelineEvent.atMs;
        // Every path settles fonts in the frame before it returns, so the rAF of the next frame
        // already draws with the faces the event asked for.
        if (timelineEvent.kind === "fields") {
          const update = await opened.updateFields(timelineEvent.fieldData);
          noteFonts(update.fonts, true);
          // A reload whose ready selector needed virtual time used that much of the timeline, so the
          // widget's clock and the frame timestamps stay equal from the next frame on.
          settledAtMs += update.virtualMs;
          fieldUpdates.push({atMs: timelineEvent.atMs, virtualMs: update.virtualMs});
        } else {
          noteFonts(await captureHostDispatch(opened.page, timelineEvent.listener, timelineEvent.event), true);
        }
        await sampleFrameAnimations(opened.page, settledAtMs);
        await opened.page.clock.fastForward(1);
        currentTime = settledAtMs + 1;
        eventIndex += 1;
      }
      step = `frame ${index} (${timestampMs} ms)`;
      if (timestampMs > currentTime) {
        await opened.page.clock.fastForward(timestampMs - currentTime);
        currentTime = timestampMs;
      }
      await sampleFrameAnimations(opened.page, timestampMs);
      // A light settle catches stylesheet swaps made by timers; it costs next to nothing when idle.
      noteFonts(await captureHostSettle(opened.page, SETTLE_DEADLINE_MS, true), false);
      if (tutorial) await renderTutorialFrame(opened.page, timestampMs, false);
      // A discovery pass keeps the timeline running for the URLs it would still request, without frames.
      if (discovering()) continue;
      if (options.sampleAt) {
        step = `the sheet instant ${timestampMs} ms`;
        samples.push({timestampMs, png: await sceneScreenshot(opened.page, {...options.variant, output: {...options.variant.output, format: "png"}})});
        continue;
      }
      const target = resolve(framesDirectory, `frame-${String(index).padStart(4, "0")}.png`);
      await screenshotScene(
        opened.page,
        {...options.variant, output: {...options.variant.output, format: "png"}},
        options.outputRoot,
        target,
        options.temporaryFiles
      );
      frames.push({file: portable(framesDirectory, target), timestampMs, sha256: await hashFile(target)});
      for (const still of stillPlan) {
        if (still.frame !== index) continue;
        const path = resolve(options.recipeDirectory, `${options.variant.id}-still-${still.name}.png`);
        if (still.camera === "full") {
          // The same instant with the full editor and no pointer; the next frame draws the video again.
          await renderTutorialFrame(opened.page, timestampMs, true);
          await screenshotScene(opened.page, {...options.variant, output: {...options.variant.output, format: "png"}}, options.outputRoot, path, options.temporaryFiles);
        } else {
          await atomicWriteFile(options.outputRoot, path, await readFile(target), options.temporaryFiles);
        }
        stills.push({name: still.name, camera: still.camera, atMs: still.atMs, frame: index, timestampMs, path});
      }
      options.onFrame(frames.length);
    }
    const runtimeErrors = (await frameEvents(opened.page)).filter(
      (event) => event.type === "frame:error" || event.type === "frame:unhandled-rejection"
    );
    if (!discovering() && (runtimeErrors.length > 0 || opened.issues.errors.length > 0)) {
      throw new StudioError(
        "VIDEO_RUNTIME_ERROR",
        [...opened.issues.errors, ...runtimeErrors.map((event) => JSON.stringify(event.payload))].join("; ")
      );
    }
  } catch (error) {
    if (error instanceof StudioError && error.code === "FONT_SETTLE_TIMEOUT") {
      throw new StudioError(error.code, `${error.message} It happened at ${step}.`, error.hint, {cause: error});
    }
    throw error;
  } finally {
    await opened.context.close();
  }
  const framesManifest = resolve(framesDirectory, "frames.json");
  if (options.sampleAt && !discovering()) {
    return {discovery: false, fonts: {families: fontFamilies, warnings: [...fontWarnings], redrawMs: 0}, framesDirectory, framesManifest, frameFiles: [], stills: [], sequence: {}, sequenceText: "", samples};
  }
  if (discovering()) {
    return {discovery: true, fonts: {families: fontFamilies, warnings: [...fontWarnings], redrawMs: 0}, framesDirectory, framesManifest, frameFiles: [], stills: [], sequence: {}, sequenceText: ""};
  }
  const sequence: JsonObject = {
    schemaVersion: 1,
    fps: options.video.fps,
    durationMs: options.video.durationMs,
    width: options.variant.scene.crop?.width ?? options.variant.output.width,
    height: options.variant.scene.crop?.height ?? options.variant.output.height,
    pattern: "frame-%04d.png",
    frames
  };
  const sequenceText = `${stableStringify(sequence, 2)}\n`;
  await atomicWriteFile(options.outputRoot, framesManifest, sequenceText, options.temporaryFiles);
  return {
    discovery: false,
    fonts: {families: fontFamilies, warnings: [...fontWarnings], redrawMs: 0},
    ...(fieldUpdates.length > 0
      ? {fieldUpdate: JSON.parse(JSON.stringify({mode: opened.fieldUpdate, updates: fieldUpdates})) as JsonObject}
      : {}),
    ...(tutorialPlan ? {tutorialPlan} : {}),
    framesDirectory,
    framesManifest,
    frameFiles: frames.map((frame) => frame.file),
    stills,
    sequence,
    sequenceText
  };
}

/** Draws the tutorial editor at `timeMs`; `full` frames the whole editor without the pointer, for a still. */
async function renderTutorialFrame(page: Page, timeMs: number, full: boolean): Promise<void> {
  await page.evaluate(
    ({time, whole}) => (window as unknown as {__SWS_TUTORIAL__: {render: (value: number, options: {full: boolean}) => void}}).__SWS_TUTORIAL__.render(time, {full: whole}),
    {time: timeMs, whole: full}
  );
}

/** Deletes an earlier run's manifest.json when it is a regular file inside the output root; anything else stays. */
async function removeStaleManifest(outputRoot: string, manifestPath: string): Promise<void> {
  const safePath = assertOutputTarget(outputRoot, manifestPath);
  try {
    if ((await lstat(safePath)).isFile()) await unlink(safePath);
  } catch (error) {
    if ((error as {code?: unknown}).code !== "ENOENT") throw error;
  }
}

/** The effective frame-retention choice: the render option wins over the recipe; the default discards. */
export function effectiveKeepFrames(recipe: RecipeDefinition, options: Pick<RenderOptions, "keepFrames"> = {}): boolean {
  return options.keepFrames ?? recipe.outputs?.video?.keepFrames ?? false;
}

/**
 * Frames are discarded only after an encode that ffprobe validated. An unvalidated encode (FFmpeg without
 * ffprobe) or an intermediate result (no FFmpeg) keeps them, because the PNG sequence may be the deliverable.
 */
/**
 * Discards the frames of a validated video. The video is already valid, so a failed cleanup does not
 * fail the render: its message is returned for the manifest's `framesDiscardError`. A full disk still fails it.
 */
export async function discardFramesAfterEncode(discard: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await discard();
    return undefined;
  } catch (error) {
    if (isNoSpaceError(error)) throw error;
    return toErrorMessage(error);
  }
}

export function shouldDiscardFrames(keepFrames: boolean, encodedStatus: "final" | "intermediate" | "unvalidated"): boolean {
  return !keepFrames && encodedStatus === "final";
}

export async function planRecipe(
  project: ResolvedProject,
  recipe: RecipeDefinition,
  options: RenderOptions = {}
): Promise<{
  plan: RenderPlan;
  variants: CaptureVariant[];
  outputRoot: string;
  tooling: MediaTooling;
  marketplacePreset?: Awaited<ReturnType<typeof loadMarketplacePreset>>;
}> {
  assertPublicSafeProject(project);
  const outputRoot = await assertSafeOutputRoot(resolve(options.outputRoot ?? project.outputRoot), [
    process.cwd(),
    project.widgetRoot,
    project.inputDirectory,
    packageRoot
  ]);
  const matrixOptions = {
    ...(options.matrixLimit !== undefined ? {limit: options.matrixLimit} : {}),
    ...(options.allowLargeMatrix !== undefined ? {allowLargeMatrix: options.allowLargeMatrix} : {})
  };
  const variantCount = assertRecipeMatrixCardinality(project, recipe, matrixOptions);
  const tooling = await detectMediaTooling({
    ...(options.ffmpegPath ? {ffmpegPath: options.ffmpegPath} : {}),
    ...(options.ffprobePath ? {ffprobePath: options.ffprobePath} : {})
  });
  const workload = renderWorkload(recipe, variantCount, Boolean(tooling.ffmpegPath));
  assertRenderWorkload(recipe, workload, options.allowLargeRender ?? false);
  const variants = expandRecipe(project, recipe, {
    ...matrixOptions
  });
  const video = recipe.outputs?.video?.enabled ? recipe.outputs.video : undefined;
  if (video?.mode === "tutorial") {
    for (const variant of variants) compileVariantTutorial(project, variant, video);
  }
  for (const variant of variants) {
    const problem = variantVideoSizeProblem(recipe, variant);
    if (problem) throw new StudioError("VIDEO_DIMENSIONS_INVALID", problem);
  }
  const marketplacePreset = recipe.marketplacePreset
    ? await loadMarketplacePreset(recipe.marketplacePreset)
    : undefined;
  if (marketplacePreset) {
    const issues = marketplaceRecipeIssues(recipe, marketplacePreset, variants);
    if (issues.length > 0) {
      throw new StudioError(
        "MARKETPLACE_RECIPE_INVALID",
        `Recipe "${recipe.id}" does not satisfy preset "${marketplacePreset.id}": ${issues.join("; ")}.`
      );
    }
  }
  const targets = targetPaths(outputRoot, recipe, variants, Boolean(tooling.ffmpegPath));
  const estimate = estimateRenderBytes({
    outputs: recipe.outputs,
    variants: variants.map((variant) => ({
      id: variant.id,
      width: variant.scene.crop?.width ?? variant.output.width,
      height: variant.scene.crop?.height ?? variant.output.height
    })),
    framesPerVariant: video ? videoFrameCount(video) : 0,
    includeVideo: Boolean(tooling.ffmpegPath),
    discardFrames: Boolean(video && tooling.ffmpegPath && tooling.ffprobePath) && !effectiveKeepFrames(recipe, options),
    ...(marketplacePreset?.validation?.video?.maximumBytes !== undefined
      ? {maximumVideoBytes: marketplacePreset.validation.video.maximumBytes}
      : {})
  });
  const space = await measureFreeSpace(outputRoot, options.statfs);
  const warnings = fieldUpdateWarnings({
    mode: project.config.widget.fieldUpdate ?? "reload",
    changesFields: video?.mode === "tutorial" && (video.tutorial?.steps ?? []).some((step) => step.action === "setField"),
    widgetScript: video?.mode === "tutorial" ? await readFile(project.files.js, "utf8") : ""
  });
  const result = {
    outputRoot,
    variants,
    tooling,
    plan: {
      recipe: recipe.id,
      outputRoot,
      variants: variants.map((variant) => ({
        id: variant.id,
        scene: variant.scene.id,
        theme: variant.theme?.id ?? null,
        output: {
          width: variant.scene.crop?.width ?? variant.output.width,
          height: variant.scene.crop?.height ?? variant.output.height
        }
      })),
      targets,
      count: variants.length,
      totalFrames: Number(workload.totalFrames),
      totalTargets: Number(workload.totalTargets),
      estimate,
      disk: diskBudget(space.path, space.freeBytes, estimate.peakBytes),
      ...(warnings.length > 0 ? {warnings} : {})
    }
  };
  return marketplacePreset ? {...result, marketplacePreset} : result;
}

export async function renderRecipe(
  project: ResolvedProject,
  recipe: RecipeDefinition,
  options: RenderOptions = {}
): Promise<RenderResult> {
  const {plan, variants, outputRoot, tooling, marketplacePreset} = await planRecipe(project, recipe, options);
  if (options.dryRun) return {plan, status: "dry-run", artifacts: []};
  assertDiskBudget(recipe.id, plan.disk, options.allowLowDisk ?? false);
  await ensureOutputDirectory(outputRoot);
  await preflightOutputTargets(outputRoot, plan.targets, options.force ?? false);
  const renderProject: ResolvedProject = outputRoot === project.outputRoot ? project : {...project, outputRoot};
  const inputSnapshot = await captureInputSnapshot(renderProject, recipe);

  const server = await startStudioServer(renderProject, {port: 0, watch: false});
  const recipeDirectory = resolve(outputRoot, recipe.id);
  const keepFrames = effectiveKeepFrames(recipe, options);
  const temporaryFiles: TemporaryFiles = new Set();
  let staleManifestRemoved = false;
  const progress: RenderProgress = {
    recipeDirectory,
    totalVariants: variants.length,
    completedVariants: [],
    step: "browser launch",
    framesWritten: 0,
    framesPlanned: 0
  };
  const artifacts: string[] = [];
  const entries: CaptureManifestEntry[] = [];
  let status: RenderResult["status"] = "final";
  let browser: Browser | undefined;
  const started = Date.now();
  const trace = (phase: string, detail?: string): void => {
    options.trace?.({
      at: new Date().toISOString(),
      elapsedMs: Date.now() - started,
      phase,
      ...(progress.variant ? {variant: progress.variant} : {}),
      ...(detail ? {detail} : {})
    });
  };
  const step = (name: string): void => {
    progress.step = name;
    trace(name);
  };
  try {
    if (!options.browser) trace("browser launch");
    const launched = options.browser ?? await launchStudioBrowser({
      ...(options.browserPath ? {browserPath: options.browserPath} : {}),
      ...(options.headed !== undefined ? {headed: options.headed} : {})
    });
    browser = launched.browser;
    if (!options.browser) trace("browser ready");
    const detection = launched.detection;
    const contactItems: {id: string; path: string}[] = [];
    let contactSheetPath: string | undefined;
    const discovering = () => options.fonts?.hasMissing() ?? false;
    const fontAccount = {issues: new Set<string>(), redrawMs: 0};
    const sceneFonts = options.fonts ? {fonts: options.fonts} : options.fontRoute ? {fontRoute: options.fontRoute} : {};
    const activeBrowser = browser;
    const renderVariant = async (variant: CaptureVariant): Promise<void> => {
      progress.variant = variant.id;
      step("input check");
      progress.framesWritten = 0;
      progress.framesPlanned = recipe.outputs?.video?.enabled ? videoFrameCount(recipe.outputs.video) : 0;
      delete progress.framesDirectory;
      await assertInputsUnchanged(renderProject, recipe, inputSnapshot);
      let screenshotPath: string | undefined;
      let thumbnailPath: string | undefined;
      let videoPath: string | undefined;
      let videoStills: VideoStill[] = [];
      let framesPath: string | undefined;
      let framesManifestPath: string | undefined;
      let framesManifestHash: string | undefined;
      let frameSequence: JsonObject | undefined;
      let framesRetained = true;
      let framesDiscardError: string | undefined;
      let videoDimensions: {width: number; height: number} | undefined;
      let stillFonts: ArtifactFonts | undefined;
      let videoFonts: ArtifactFonts | undefined;
      let videoFieldUpdate: JsonObject | undefined;
      let videoTutorialPlan: TutorialPlanRecord | undefined;
      let videoEncoding: VideoEncoding | undefined;
      if (recipe.outputs?.screenshots !== false) {
        step("screenshot");
        const resolvedScene = await openScene(renderProject, server, activeBrowser, variant.scene, sceneFonts);
        try {
          await replayUntil(resolvedScene.page, variant, variant.scene.captureAtMs ?? 0);
          // Between the replay and the screenshot: stylesheets, layout and every face in use.
          stillFonts = await settleStill(resolvedScene);
          // A discovery pass takes no screenshot; the timeline above ran for the URLs it requests.
          if (discovering()) {
            stillFonts = undefined;
          } else {
            const runtimeErrors = (await frameEvents(resolvedScene.page)).filter(
              (event) => event.type === "frame:error" || event.type === "frame:unhandled-rejection"
            );
            if (runtimeErrors.length > 0 || resolvedScene.issues.errors.length > 0) {
              throw new StudioError(
                "CAPTURE_RUNTIME_ERROR",
                [...resolvedScene.issues.errors, ...runtimeErrors.map((event) => JSON.stringify(event.payload))].join("; ")
              );
            }
            const extension = (variant.output.format ?? "png") === "jpeg" ? "jpg" : "png";
            screenshotPath = resolve(recipeDirectory, `${variant.id}.${extension}`);
            await screenshotScene(resolvedScene.page, variant, outputRoot, screenshotPath, temporaryFiles);
            artifacts.push(screenshotPath);
            contactItems.push({id: variant.id, path: screenshotPath});
          }
        } finally {
          await resolvedScene.context.close();
        }
      }

      if (recipe.outputs?.thumbnails && screenshotPath) {
        step("thumbnail");
        const extension = recipe.outputs.thumbnails.format === "jpeg" ? "jpg" : "png";
        thumbnailPath = resolve(recipeDirectory, `${variant.id}-thumb.${extension}`);
        await renderThumbnail(activeBrowser, screenshotPath, outputRoot, thumbnailPath, recipe.outputs.thumbnails, temporaryFiles);
        artifacts.push(thumbnailPath);
      }

      const video = recipe.outputs?.video;
      if (video?.enabled) {
        step("video frames");
        progress.framesDirectory = resolve(recipeDirectory, variant.id, "frames");
        const renderedFrames = await renderVideoFrames({
          project: renderProject,
          server,
          browser: activeBrowser,
          variant,
          video,
          outputRoot,
          recipeDirectory,
          temporaryFiles,
          onFrame: (written) => {
            progress.framesWritten = written;
          },
          ...sceneFonts
        });
        // Nothing of a discovery pass is kept: no encode, no manifest entry.
        if (renderedFrames.discovery) return;
        videoFonts = renderedFrames.fonts;
        videoFieldUpdate = renderedFrames.fieldUpdate;
        videoTutorialPlan = renderedFrames.tutorialPlan;
        videoStills = renderedFrames.stills;
        for (const still of videoStills) artifacts.push(still.path);
        framesPath = renderedFrames.framesDirectory;
        framesManifestPath = renderedFrames.framesManifest;
        framesManifestHash = sha256(renderedFrames.sequenceText);
        frameSequence = renderedFrames.sequence;
        if (tooling.ffmpegPath) {
          step("video encoding");
          videoPath = resolve(recipeDirectory, `${variant.id}.${video.format ?? "mp4"}`);
          const encoded = await encodeFrameSequence({
            outputRoot,
            framePattern: resolve(renderedFrames.framesDirectory, "frame-%04d.png"),
            outputPath: videoPath,
            video,
            force: options.force ?? false,
            tooling,
            temporaryFiles,
            expectedFrames: videoFrameCount(video),
            expectedWidth: Math.round(
              variant.scene.crop?.width ?? variant.output.width
            ),
            expectedHeight: Math.round(
              variant.scene.crop?.height ?? variant.output.height
            ),
            ...(marketplacePreset?.validation?.video?.maximumBytes
              ? {maximumBytes: marketplacePreset.validation.video.maximumBytes}
              : {})
          });
          videoDimensions = {
            width: variant.scene.crop?.width ?? variant.output.width,
            height: variant.scene.crop?.height ?? variant.output.height
          };
          videoEncoding = encoded.encoding;
          status = encoded.status === "unvalidated" ? "unvalidated" : status;
          artifacts.push(videoPath);
          if (shouldDiscardFrames(keepFrames, encoded.status)) {
            step("frame cleanup");
            if (!staleManifestRemoved) {
              // A manifest from an earlier run lists frames this run is about to delete; remove it first so a
              // later failure never leaves a manifest pointing at missing frames. It is an exact planned target.
              await removeStaleManifest(outputRoot, resolve(recipeDirectory, "manifest.json"));
              staleManifestRemoved = true;
            }
            framesDiscardError = await discardFramesAfterEncode(() => discardFrameSequence({
              outputRoot,
              framesDirectory: renderedFrames.framesDirectory,
              frameFiles: renderedFrames.frameFiles
            }));
            if (framesDiscardError === undefined) framesRetained = false;
          }
        } else {
          status = "intermediate";
        }
        if (framesRetained) artifacts.push(renderedFrames.framesManifest);
      }

      if (discovering()) return;
      const hashes: JsonObject = {};
      if (screenshotPath) hashes.screenshot = await hashFile(screenshotPath);
      if (thumbnailPath) hashes.thumbnail = await hashFile(thumbnailPath);
      if (videoPath) hashes.video = await hashFile(videoPath);
      if (framesManifestHash) hashes.framesManifest = framesManifestHash;
      const files: JsonObject = {};
      if (screenshotPath) files.screenshot = await describeArtifact(outputRoot, screenshotPath);
      if (thumbnailPath) files.thumbnail = await describeArtifact(outputRoot, thumbnailPath);
      if (videoPath) files.video = await describeArtifact(outputRoot, videoPath, videoDimensions);
      if (framesManifestPath && framesRetained) files.framesManifest = await describeArtifact(outputRoot, framesManifestPath);
      const stillEntries: JsonObject[] = [];
      for (const still of videoStills) {
        stillEntries.push({
          name: still.name,
          camera: still.camera,
          atMs: still.atMs,
          frame: still.frame,
          timestampMs: still.timestampMs,
          file: await describeArtifact(outputRoot, still.path)
        });
      }
      for (const fonts of [stillFonts, videoFonts]) {
        if (!fonts) continue;
        fonts.warnings.forEach((warning) => fontAccount.issues.add(warning));
        fontAccount.redrawMs += fonts.redrawMs;
      }
      entries.push({
        id: variant.id,
        scene: variant.scene.id,
        theme: variant.theme?.id ?? null,
        fixture: variant.fixture?.id ?? null,
        screenshot: screenshotPath ? portable(outputRoot, screenshotPath) : null,
        thumbnail: thumbnailPath ? portable(outputRoot, thumbnailPath) : null,
        video: videoPath ? portable(outputRoot, videoPath) : null,
        frames: framesPath && framesRetained ? portable(outputRoot, framesPath) : null,
        ...(frameSequence ? {framesRetained, frameSequence} : {}),
        ...(framesDiscardError ? {framesDiscardError} : {}),
        ...(manifestFonts(stillFonts) ? {fonts: manifestFonts(stillFonts)!} : {}),
        ...(manifestFonts(videoFonts) ? {videoFonts: manifestFonts(videoFonts)!} : {}),
        ...(videoFieldUpdate ? {fieldUpdate: videoFieldUpdate} : {}),
        ...(videoTutorialPlan ? {tutorialPlan: videoTutorialPlan} : {}),
        ...(videoEncoding ? {videoEncoding} : {}),
        ...(stillEntries.length > 0 ? {stills: stillEntries} : {}),
        parameters: JSON.parse(JSON.stringify({
          background: variant.background,
          viewport: variant.viewport,
          output: variant.output,
          camera: variant.camera,
          crop: variant.scene.crop ?? null
        })) as JsonObject,
        hashes,
        files
      });
      progress.completedVariants.push(variant.id);
    };
    for (const variant of variants) {
      try {
        await renderVariant(variant);
      } catch (error) {
        // In a discovery pass a failure may only be the missing font; the pass result is discarded anyway.
        if (!discovering() || isNoSpaceError(error)) throw error;
      }
    }
    if (discovering()) throw new FontsMissingError(options.fonts!.missing());
    delete progress.variant;
    delete progress.framesDirectory;
    progress.framesPlanned = 0;

    // The widget's recipe order fixes the tag; a recipe outside it (capture, record) is tagged after them.
    const reviewTag = reviewTags([...project.recipes.map((item) => item.id), recipe.id]).get(recipe.id)!;
    const sheetPlanned = recipe.outputs?.contactSheet === true && contactItems.length > 0;
    const review = reviewItems(reviewTag, entries, sheetPlanned ? portable(outputRoot, resolve(recipeDirectory, "contact-sheet.png")) : null);
    if (sheetPlanned) {
      step("contact sheet");
      contactSheetPath = resolve(recipeDirectory, "contact-sheet.png");
      await renderContactSheet(browser, contactItems, review, outputRoot, contactSheetPath, temporaryFiles);
      artifacts.push(contactSheetPath);
    }
    step("manifest");
    await assertInputsUnchanged(renderProject, recipe, inputSnapshot);
    const manifestPath = resolve(recipeDirectory, "manifest.json");
    const manifest = {
      schemaVersion: 1,
      status,
      generatedAt: new Date().toISOString(),
      studio: {
        name: "se-widget-studio",
        version: STUDIO_VERSION,
        commit: buildInfo().commit,
        dirty: buildInfo().dirty,
        ...(options.cliFlags ? {cliFlags: options.cliFlags} : {})
      },
      runtime: {seed: DEFAULT_SEED, fixedTime: DEFAULT_FIXED_TIME, locale: "en-US", timezone: "UTC"},
      ...(options.fonts ? {fonts: jobFonts(options.fonts, fontAccount)} : {}),
      widget: {
        files: project.relativeFiles,
        resolvedConfig: renderProject.config,
        commit: await widgetCommit(renderProject.widgetRoot),
        inputDigest: inputSnapshot.digest,
        inputHashes: inputSnapshot.inputHashes,
        sourceHashes: inputSnapshot.sourceHashes,
        assetHashes: inputSnapshot.assetHashes,
        sampleMediaHashes: inputSnapshot.sampleMediaHashes
      },
      recipe,
      marketplacePreset: marketplacePreset ?? null,
      browser: {path: detection.executablePath ?? null, version: browser.version()},
      media: tooling,
      contactSheet: contactSheetPath
        ? await describeArtifact(outputRoot, contactSheetPath)
        : null,
      review: {tag: reviewTag, items: review},
      artifacts: entries
    };
    await atomicWriteFile(
      outputRoot,
      manifestPath,
      `${stableStringify(JSON.parse(JSON.stringify(manifest)), 2)}\n`,
      temporaryFiles
    );
    artifacts.push(manifestPath);
    trace("manifest written");
    return {plan, status, manifestPath, artifacts};
  } catch (error) {
    // Remove only the temporary files this render created; finished artifacts and unrelated files stay.
    const removedTemporaryFiles = await removeTemporaryFiles(temporaryFiles);
    if (!isNoSpaceError(error)) throw error;
    const freeBytes = await measureFreeSpace(outputRoot, options.statfs).then(
      (space) => space.freeBytes,
      () => undefined
    );
    throw diskFullError({
      progress,
      removedTemporaryFiles,
      peakBytes: plan.estimate.peakBytes,
      ...(freeBytes !== undefined ? {freeBytes} : {}),
      cause: error
    });
  } finally {
    if (browser && !options.browser) {
      trace("browser close");
      const closing = await closeStudioBrowser(browser);
      if (closing.closed) trace("browser closed", `${closing.elapsedMs} ms`);
      else trace("browser close timed out", closeTimeoutDetail(closing));
    }
    trace("server close");
    await server.close();
    trace("server closed");
  }
}

/** `render --plan-only`: each variant's tutorial layout and camera plan, from one browser and no frames. */
export interface TutorialPlanResult {
  recipe: string;
  status: "plan-only";
  /** The output plan's warnings; its targets and disk estimate belong to `--dry-run`. */
  warnings?: string[];
  variants: {id: string; tutorialPlan: TutorialPlanRecord; fontWarnings?: string[]}[];
}

/** At most this many instants per `render --sheet-at`; more is a render, not a look. */
export const SHEET_AT_LIMIT = 24;

/** `render --sheet-at`: one sheet of the video at chosen instants, from one browser and no frames. */
export interface SheetAtResult {
  recipe: string;
  status: "sheet";
  /** The sheet, relative to the output root. */
  sheet: string;
  timestampsMs: number[];
  /** Per variant, each instant's PNG hash: equal to the full render's `frameSequence` hash at that timestamp. */
  variants: {id: string; instants: {timestampMs: number; sha256: string}[]; fontWarnings?: string[]}[];
  warnings?: string[];
}

/** The instants of a sheet, ascending and without repeats; each must fall inside the video. */
export function sheetInstants(recipe: RecipeDefinition, instants: readonly number[]): number[] {
  const video = recipe.outputs?.video;
  if (!video?.enabled) {
    throw new StudioError("SHEET_AT_NEEDS_VIDEO", `Recipe "${recipe.id}" has no enabled video; --sheet-at draws instants of the video.`, "Use the recipe's screenshots and contactSheet for still images.");
  }
  const sorted = [...new Set(instants)].sort((left, right) => left - right);
  const invalid = sorted.filter((value) => !Number.isInteger(value) || value < 0 || value >= video.durationMs);
  if (sorted.length === 0 || sorted.length > SHEET_AT_LIMIT || invalid.length > 0) {
    throw new StudioError(
      "SHEET_AT_INVALID",
      invalid.length > 0
        ? `Recipe "${recipe.id}" lasts ${video.durationMs} ms; --sheet-at got ${invalid.join(", ")}.`
        : `--sheet-at takes from 1 to ${SHEET_AT_LIMIT} instants; it got ${sorted.length}.`,
      `Pass whole milliseconds from 0 to ${video.durationMs - 1}, separated by commas, for example --sheet-at 0,2500,5000.`
    );
  }
  return sorted;
}

/**
 * Draws each variant's video at the given instants only, as the full render draws them at those
 * timestamps, and writes them as one sheet, `<recipe>/sheet-at.png`. No frame, video, still, or manifest is written.
 */
export async function renderSheetAt(
  project: ResolvedProject,
  recipe: RecipeDefinition,
  instants: readonly number[],
  options: RenderOptions = {}
): Promise<SheetAtResult> {
  const timestampsMs = sheetInstants(recipe, instants);
  const video = recipe.outputs!.video!;
  const {plan, variants, outputRoot} = await planRecipe(project, recipe, options);
  const target = resolve(outputRoot, recipe.id, "sheet-at.png");
  await ensureOutputDirectory(outputRoot);
  await preflightOutputTargets(outputRoot, [target], options.force ?? false);
  const renderProject: ResolvedProject = outputRoot === project.outputRoot ? project : {...project, outputRoot};
  const sceneFonts = options.fonts ? {fonts: options.fonts} : options.fontRoute ? {fontRoute: options.fontRoute} : {};
  const temporaryFiles: TemporaryFiles = new Set();
  const server = await startStudioServer(renderProject, {port: 0, watch: false});
  let launched: Awaited<ReturnType<typeof launchStudioBrowser>> | undefined;
  try {
    launched = options.browser ? undefined : await launchStudioBrowser({
      ...(options.browserPath ? {browserPath: options.browserPath} : {}),
      ...(options.headed !== undefined ? {headed: options.headed} : {})
    });
    const browser = options.browser?.browser ?? launched!.browser;
    const cells: (SheetImage & {variant: string; timestampMs: number})[] = [];
    const results: SheetAtResult["variants"] = [];
    for (const variant of variants) {
      const drawn = await renderVideoFrames({
        project: renderProject,
        server,
        browser,
        variant,
        video,
        outputRoot,
        recipeDirectory: resolve(outputRoot, recipe.id),
        temporaryFiles,
        onFrame: () => undefined,
        sampleAt: timestampsMs,
        ...sceneFonts
      });
      if (drawn.discovery) throw new FontsMissingError(options.fonts!.missing());
      for (const sample of drawn.samples ?? []) {
        cells.push({variant: variant.id, timestampMs: sample.timestampMs, ...sheetImage(sample.png, "png")});
      }
      results.push({
        id: variant.id,
        instants: (drawn.samples ?? []).map((sample) => ({timestampMs: sample.timestampMs, sha256: sha256(sample.png)})),
        ...(drawn.fonts.warnings.length > 0 ? {fontWarnings: drawn.fonts.warnings} : {})
      });
    }
    await renderSheet(browser, sheetAtHtml(cells), 900, outputRoot, target, temporaryFiles);
    return {
      recipe: recipe.id,
      status: "sheet",
      sheet: portable(outputRoot, target),
      timestampsMs,
      variants: results,
      ...(plan.warnings ? {warnings: plan.warnings} : {})
    };
  } finally {
    await removeTemporaryFiles(temporaryFiles);
    if (launched) await closeStudioBrowser(launched.browser);
    await server.close();
  }
}

/** The recipe's enabled tutorial video; any other recipe has no camera to plan. */
export function tutorialVideo(recipe: RecipeDefinition): VideoDefinition {
  const video = recipe.outputs?.video;
  if (!video?.enabled || video.mode !== "tutorial") {
    throw new StudioError("PLAN_ONLY_NEEDS_TUTORIAL", `Recipe "${recipe.id}" has no tutorial video; --plan-only plans the tutorial camera.`, "Use --dry-run for the output plan of any recipe.");
  }
  return video;
}

/**
 * Opens each variant's tutorial in the editor replica and runs only its setup: the layout is measured
 * and the camera planned, as the render would, but no frame is drawn and no file is written.
 */
export async function planTutorialRecipe(
  project: ResolvedProject,
  recipe: RecipeDefinition,
  options: RenderOptions = {}
): Promise<TutorialPlanResult> {
  const video = tutorialVideo(recipe);
  const {plan, variants, outputRoot} = await planRecipe(project, recipe, options);
  const renderProject: ResolvedProject = outputRoot === project.outputRoot ? project : {...project, outputRoot};
  const sceneFonts = options.fonts ? {fonts: options.fonts} : options.fontRoute ? {fontRoute: options.fontRoute} : {};
  const server = await startStudioServer(renderProject, {port: 0, watch: false});
  let launched: Awaited<ReturnType<typeof launchStudioBrowser>> | undefined;
  try {
    launched = options.browser ? undefined : await launchStudioBrowser({
      ...(options.browserPath ? {browserPath: options.browserPath} : {}),
      ...(options.headed !== undefined ? {headed: options.headed} : {})
    });
    const browser = options.browser?.browser ?? launched!.browser;
    const results: TutorialPlanResult["variants"] = [];
    for (const variant of variants) {
      const tutorial = compileVariantTutorial(renderProject, variant, video, await tutorialSamples(renderProject, video));
      const opened = await openScene(renderProject, server, browser, variant.scene, {
        host: "tutorial" as const,
        camera: tutorialCamera(tutorial),
        background: {id: "tutorial-editor", color: "transparent"},
        ...sceneFonts
      });
      try {
        const fontWarnings = checkOpenedFonts(opened, await captureHostSettle(opened.page)).warnings;
        const tutorialPlan = await setupTutorial(opened, tutorial, variant);
        results.push({id: variant.id, tutorialPlan, ...(fontWarnings.length > 0 ? {fontWarnings} : {})});
      } finally {
        await opened.context.close();
      }
    }
    return {recipe: recipe.id, status: "plan-only", ...(plan.warnings ? {warnings: plan.warnings} : {}), variants: results};
  } finally {
    if (launched) await closeStudioBrowser(launched.browser);
    await server.close();
  }
}

export function singleSceneRecipe(
  scene: SceneDefinition,
  options: {video?: boolean; contactSheet?: boolean} = {}
): RecipeDefinition {
  return {
    schemaVersion: 1,
    id: options.video ? `record-${scene.id}` : `capture-${scene.id}`,
    name: options.video ? `Record ${scene.name}` : `Capture ${scene.name}`,
    scenes: [scene.id],
    outputs: options.video
      ? {
          screenshots: false,
          video: {
            enabled: true,
            durationMs: 5_000,
            fps: 30,
            format: "mp4",
            codec: "h264",
            pixelFormat: "yuv420p",
            audio: "none"
          }
        }
      : {screenshots: true, contactSheet: options.contactSheet ?? false}
  };
}
