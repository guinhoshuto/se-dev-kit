// #113: a recipe whose clip is 900x171 passed `validate`, waited 2 h 14 min in the render slot queue and failed with
// VIDEO_DIMENSIONS_INVALID. The renderer's side of the same check is in tests/unit/presets.test.mjs.
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import test from "node:test";

import {CONFIG_FILE_NAME, loadProject} from "../../dist/config/load.js";
import {hasValidationErrors, validateProject} from "../../dist/validation/project.js";

const execFileAsync = promisify(execFile);
const VIDEO = {enabled: true, durationMs: 1000, fps: 30};
const size = (width, height) => ({width, height});
const crop = (width, height, x = 0, y = 0) => ({x, y, width, height});
const output = (width, height) => ({width, height, format: "png"});

/** A temporary index-layout widget with the scenes `{id: part}` and one recipe, "clip", over them, removed after the test. */
async function widgetWith(t, scenes, {video = VIDEO, ...recipe} = {}) {
  const root = await mkdtemp(join(tmpdir(), "sws-video-size-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const catalog = {scenes: {glob: "scenes/*.json"}, themes: {glob: "looks/*.json"}, recipes: {glob: "recipes/*.json"}};
  const contents = {
    "index.html": '<main id="widget">Widget</main>\n',
    "style.css": "#widget { color: white; }\n",
    "script.js": "window.__widgetLoaded = true;\n",
    "fields.json": "{}\n",
    [CONFIG_FILE_NAME]: `export default ${JSON.stringify({schemaVersion: 1, widget: {root: "."}, ...catalog}, null, 2)};\n`,
    "recipes/clip.json": JSON.stringify({schemaVersion: 1, id: "clip", name: "Clip", scenes: Object.keys(scenes), outputs: {video}, ...recipe})
  };
  for (const id of ["day", "night"]) contents[`looks/${id}.json`] = JSON.stringify({schemaVersion: 1, id, name: id, fieldData: {}});
  for (const [id, part] of Object.entries(scenes)) {
    contents[`scenes/${id}.json`] = JSON.stringify({schemaVersion: 1, id, name: id, ...part});
  }
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(dirname(join(root, name)), {recursive: true});
    await writeFile(join(root, name), text);
  }
  return root;
}

const diagnosticsFor = async (root) => validateProject(await loadProject({inputDirectory: root}));
const sizesIn = (diagnostics) => diagnostics.filter((item) => item.code === "VIDEO_DIMENSIONS_INVALID");
const oddSizes = async (...args) => sizesIn(await diagnosticsFor(await widgetWith(...args)));
const oddError = (scene, actual, even) => ({
  status: "error",
  code: "VIDEO_DIMENSIONS_INVALID",
  detail: `Recipe "clip", scene "${scene}" is ${actual}; 4:2:0 video requires even width and height. The nearest even size is ${even}.`
});

test("a 900x171 video is an error that names 900x172, from the crop or from the output, and 900x172 is not", async (t) => {
  const diagnostics = await diagnosticsFor(await widgetWith(t, {
    cropped: {output: output(1920, 1080), crop: crop(900, 171)},
    "cropped-even": {output: output(1920, 1080), crop: crop(900, 172)},
    full: {output: output(900, 171)},
    "full-even": {output: output(900, 172)}
  }));

  assert.deepEqual(sizesIn(diagnostics), [oddError("cropped", "900x171", "900x172"), oddError("full", "900x171", "900x172")]);
  assert.equal(hasValidationErrors(diagnostics), true);
});

test("an odd width is an error too, and both sides are corrected at once", async (t) => {
  assert.deepEqual(
    await oddSizes(t, {wide: {output: output(431, 640)}, both: {output: output(431, 641)}}),
    [oddError("wide", "431x640", "432x640"), oddError("both", "431x641", "432x642")]
  );
});

test("an even crop of an odd output is not an error", async (t) => {
  assert.deepEqual(await oddSizes(t, {hero: {output: output(901, 601), crop: crop(900, 600)}}), []);
});

test("without an output the size is the recipe's viewports, else the scene's, else the widget's", async (t) => {
  const viewports = [{id: "odd", ...size(301, 200)}, {id: "even", ...size(300, 200)}];

  assert.deepEqual(await oddSizes(t, {hero: {viewport: size(500, 401)}}), [oddError("hero", "500x401", "500x402")]);
  assert.deepEqual(await oddSizes(t, {hero: {}}), [], "the default viewport is 430x640");
  assert.deepEqual(
    await oddSizes(t, {hero: {viewport: size(500, 401)}}, {matrix: {viewports}}),
    [oddError("hero", "301x200", "302x200")]
  );
});

test("a crop at the edge of its output is corrected down, since one pixel more would leave the output", async (t) => {
  assert.deepEqual(
    await oddSizes(t, {
      bottom: {output: output(1000, 271), crop: crop(900, 171, 0, 100)},
      right: {output: output(1001, 400), crop: crop(901, 200, 100, 0)},
      "one-left": {output: output(1000, 272), crop: crop(900, 171, 0, 100)},
      single: {output: output(1, 100), crop: crop(1, 100)}
    }),
    [
      oddError("bottom", "900x171", "900x170"),
      oddError("right", "901x200", "900x200"),
      oddError("one-left", "900x171", "900x172"),
      oddError("single", "1x100", "2x100")
    ]
  );
});

test("a crop without an output is one error, and its even size fits the smallest viewport", async (t) => {
  const viewports = [{id: "wide", ...size(6, 9)}, {id: "narrow", ...size(5, 20)}];

  assert.deepEqual(
    await oddSizes(t, {hero: {crop: crop(5, 9)}}, {matrix: {viewports}}),
    [oddError("hero", "5x9", "4x8")]
  );
});

test("both pixel formats of the schema need an even size, and so does a recipe that names none", async (t) => {
  const odd = {hero: {output: output(900, 171)}};
  const expected = [oddError("hero", "900x171", "900x172")];

  assert.deepEqual(await oddSizes(t, odd), expected);
  assert.deepEqual(await oddSizes(t, odd, {video: {...VIDEO, pixelFormat: "yuv420p"}}), expected);
  assert.deepEqual(await oddSizes(t, odd, {video: {...VIDEO, format: "webm", codec: "vp9", pixelFormat: "yuva420p"}}), expected);
});

test("a recipe with no video takes an odd size", async (t) => {
  const odd = {hero: {output: output(900, 171)}};

  assert.deepEqual(await oddSizes(t, odd, {video: {...VIDEO, enabled: false}}), []);
  assert.deepEqual(await oddSizes(t, odd, {outputs: {screenshots: true}}), []);
});

test("one error per scene and size, also above the matrix limit, which stops the expansion", async (t) => {
  const cameras = Array.from({length: 30}, (_, index) => ({id: `camera-${index}`, scale: 1, x: 0, y: 0}));
  const viewports = [{id: "a", ...size(301, 200)}, {id: "b", ...size(301, 200)}];

  assert.deepEqual(
    await oddSizes(t, {hero: {output: output(900, 171)}, open: {}}, {matrix: {themes: ["*"], cameras, viewports}}),
    [oddError("hero", "900x171", "900x172"), oddError("open", "301x200", "302x200")]
  );
});

test("a missing scene is reported as missing, and the others are still checked", async (t) => {
  const diagnostics = await diagnosticsFor(
    await widgetWith(t, {hero: {output: output(900, 171)}}, {scenes: ["gone", "hero"]})
  );

  assert.deepEqual(
    diagnostics.filter((item) => item.status === "error").map((item) => item.code),
    ["RECIPE_SCENE_MISSING", "VIDEO_DIMENSIONS_INVALID"]
  );
});

test("the validate command exits 1 for 900x171 and 0 for 900x172", async (t) => {
  const cliPath = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));
  const validate = async (height) => {
    const root = await widgetWith(t, {hero: {output: output(1920, 1080), crop: crop(900, height)}});
    return execFileAsync(process.execPath, [cliPath, "validate", root]).then(
      ({stdout}) => ({code: 0, stdout}),
      (error) => ({code: error.code, stdout: error.stdout})
    );
  };

  const [odd, even] = await Promise.all([validate(171), validate(172)]);

  assert.equal(odd.code, 1);
  assert.match(odd.stdout, /^ERROR   VIDEO_DIMENSIONS_INVALID {5}Recipe "clip", scene "hero" is 900x171; .* The nearest even size is 900x172\.$/m);
  assert.equal(even.code, 0);
  assert.doesNotMatch(even.stdout, /VIDEO_DIMENSIONS_INVALID/);
});
