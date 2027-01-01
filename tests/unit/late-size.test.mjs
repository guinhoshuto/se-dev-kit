// #104: a pack whose widgets read `window.innerWidth` once passed its 46 scenarios three times, and 2 of 5 loads in the
// real StreamElements editor (2026-12-23) left it smaller than its layers. `lateSize` is that load in a scenario. What
// needs Chrome is in tests/integration/late-size.test.mjs.
import assert from "node:assert/strict";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import test from "node:test";

import {CONFIG_FILE_NAME, loadProject} from "../../dist/config/load.js";
import {scenarioSchema} from "../../dist/config/schemas.js";
import {sceneAtSize, stuckElements, stuckMessage} from "../../dist/scenarios/late-size.js";
import {hasValidationErrors, validateProject} from "../../dist/validation/project.js";

/** One checkpoint from `{path: [width, height]}`. */
const at = (sizes) => Object.entries(sizes).map(([path, [width, height]]) => ({path, width, height}));
/** The stuck paths of runs with one checkpoint each. */
const stuckPaths = (late, expected, small) => stuckElements([at(late)], [at(expected)], [at(small)]).map(({path}) => path);

test("an element that kept the small width, or the small height, is stuck; one that grew is not", () => {
  assert.deepEqual(stuckPaths({a: [236, 536]}, {a: [736, 536]}, {a: [236, 86]}), ["a"]);
  assert.deepEqual(stuckPaths({b: [736, 86]}, {b: [736, 536]}, {b: [236, 86]}), ["b"]);
  assert.deepEqual(stuckPaths({c: [736, 536]}, {c: [736, 536]}, {c: [236, 86]}), []);
});

test("a stuck element comes with its size in the late run and in the run opened at the final size", () => {
  assert.deepEqual(stuckElements([at({a: [236, 86]})], [at({a: [736, 536]})], [at({a: [236, 86]})]), [
    {path: "a", late: {width: 236, height: 86}, expected: {width: 736, height: 536}}
  ]);
});

test("an element of one size in every window is not stuck", () => {
  assert.deepEqual(stuckPaths({badge: [24, 24]}, {badge: [24, 24]}, {badge: [24, 24]}), []);
});

test("an element whose size matches neither run is not stuck", () => {
  assert.deepEqual(stuckPaths({confetti: [13, 9]}, {confetti: [20, 31]}, {confetti: [7, 15]}), []);
});

test("an element that one of the runs does not have is skipped", () => {
  const size = {a: [236, 86]};
  assert.deepEqual(stuckPaths(size, {}, size), []);
  assert.deepEqual(stuckPaths(size, {a: [736, 536]}, {}), []);
  assert.deepEqual(stuckPaths({}, {a: [736, 536]}, size), []);
  assert.deepEqual(stuckElements([at(size), at(size)], [at(size)], [at(size)]), [], "a checkpoint the others did not reach");
});

test("only the outermost stuck element is reported, whatever lies between it and its descendant", () => {
  const late = {"body > a": [236, 86], "body > a > b": [736, 536], "body > a > b > c": [100, 40], "body > ab": [236, 86]};
  const expected = {"body > a": [736, 536], "body > a > b": [736, 536], "body > a > b > c": [300, 120], "body > ab": [736, 536]};
  const small = {"body > a": [236, 86], "body > a > b": [236, 86], "body > a > b > c": [100, 40], "body > ab": [236, 86]};
  assert.deepEqual(stuckPaths(late, expected, small), ["body > a", "body > ab"]);
});

test("within 0.5 px of the small size counts as it, and up to 1 px from the final size counts as grown", () => {
  const against = (late, expected, small) => stuckPaths({a: [late, 10]}, {a: [expected, 10]}, {a: [small, 10]}).length;
  assert.equal(against(100.5, 200, 100), 1);
  assert.equal(against(100.75, 200, 100), 0);
  assert.equal(against(100, 101, 100), 0);
  assert.equal(against(100, 101.25, 100), 1);
});

test("the same path at two checkpoints is reported once, and one stuck only at the second is found", () => {
  const small = {a: [236, 86]};
  const final = {a: [736, 536]};
  assert.equal(stuckElements([at(small), at(small)], [at(final), at(final)], [at(small), at(small)]).length, 1);
  assert.equal(stuckElements([at({}), at(small)], [at({}), at(final)], [at({}), at(small)]).length, 1);
});

const LATE = {width: 300, height: 150};
const FINAL = {width: 800, height: 600};
const stuck = (...paths) => paths.map((path) => ({path, late: {width: 236, height: 86.125}, expected: {width: 736.3333, height: 536}}));
const named = (path) => `${path} is 236x86.13, and 736.33x536 when the widget opens at 800x600`;

test("the message names one element, or three, and no message comes without any", () => {
  assert.equal(stuckMessage([], LATE, FINAL), undefined);
  assert.equal(
    stuckMessage(stuck("a"), LATE, FINAL),
    `LATE_SIZE: 1 element kept the size of 300x150 after the widget grew to 800x600: ${named("a")}. Measure the layer again on resize.`
  );
  assert.equal(
    stuckMessage(stuck("a", "b", "c"), LATE, FINAL),
    `LATE_SIZE: 3 elements kept the size of 300x150 after the widget grew to 800x600: ${named("a")}; ${named("b")}; ${named("c")}. Measure the layer again on resize.`
  );
});

test("the message names three elements and counts the rest", () => {
  assert.equal(
    stuckMessage(stuck("a", "b", "c", "d", "e"), LATE, FINAL),
    `LATE_SIZE: 5 elements kept the size of 300x150 after the widget grew to 800x600: ${named("a")}; ${named("b")}; ${named("c")}; and 2 more. Measure the layer again on resize.`
  );
});

test("the widget opens small on the stage its scene has without lateSize", () => {
  const scene = {schemaVersion: 1, id: "s", name: "S"};
  const viewport = {...FINAL, deviceScaleFactor: 2};
  assert.deepEqual(sceneAtSize(scene, viewport, LATE), {
    ...scene,
    viewport: {...LATE, deviceScaleFactor: 2},
    output: {...FINAL, format: "png"}
  });
  const output = {width: 1920, height: 1080, format: "png"};
  assert.deepEqual(sceneAtSize({...scene, viewport, output}, viewport, LATE).output, output);
});

test("the schema takes whole sizes from 1 to 4096 and nothing else in lateSize", () => {
  const parse = (lateSize) => scenarioSchema.safeParse({schemaVersion: 1, id: "late", name: "Late", steps: [], lateSize}).success;
  for (const size of [LATE, {width: 1, height: 1}, {width: 4096, height: 4096}]) assert.equal(parse(size), true, JSON.stringify(size));
  for (const size of [{width: 0, height: 150}, {width: 300, height: 0}, {width: 4097, height: 150}, {width: 300, height: 4097}, {width: 300.5, height: 150}, {width: 300}, {...LATE, scale: 2}]) {
    assert.equal(parse(size), false, JSON.stringify(size));
  }
});

/** The lateSize diagnostics of a temporary widget of 430x640 with two scenes of its own, and whether it has errors. */
async function lateSizeErrors(t, scenarios, {scenes = true} = {}) {
  const root = await mkdtemp(join(tmpdir(), "sws-late-size-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const config = {schemaVersion: 1, widget: {root: "."}, scenarios: {glob: "scenarios/*.json"}, ...(scenes ? {scenes: {glob: "scenes/*.json"}} : {})};
  const contents = {
    "index.html": '<main id="widget">Widget</main>\n',
    "style.css": "",
    "script.js": "",
    "fields.json": "{}\n",
    [CONFIG_FILE_NAME]: `export default ${JSON.stringify(config)};\n`
  };
  if (scenes) {
    contents["scenes/a-wide.json"] = JSON.stringify({schemaVersion: 1, id: "a-wide", name: "Wide", viewport: FINAL});
    contents["scenes/b-default.json"] = JSON.stringify({schemaVersion: 1, id: "b-default", name: "Default"});
  }
  for (const [id, value] of Object.entries(scenarios)) contents[`scenarios/${id}.json`] = JSON.stringify({schemaVersion: 1, id, name: id, steps: [], ...value});
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(dirname(join(root, name)), {recursive: true});
    await writeFile(join(root, name), text);
  }
  const diagnostics = await validateProject(await loadProject({inputDirectory: root}));
  return {found: diagnostics.filter(({code}) => code.startsWith("SCENARIO_")), failed: hasValidationErrors(diagnostics)};
}

const invalid = (id, size, viewport) => ({
  status: "error",
  code: "SCENARIO_LATE_SIZE_INVALID",
  detail: `Scenario "${id}" has a lateSize of ${size}; it must fit the scene's viewport of ${viewport} and be smaller on at least one side.`,
  hint: "Use about half the scene's viewport."
});

test("validate refuses a lateSize larger than the scene's viewport on a side, or equal to it", async (t) => {
  const {found, failed} = await lateSizeErrors(t, {
    "a-wider": {scene: "a-wide", lateSize: {width: 801, height: 150}},
    "b-taller": {scene: "a-wide", lateSize: {width: 300, height: 601}},
    "c-equal": {scene: "a-wide", lateSize: FINAL}
  });
  assert.deepEqual(found, [invalid("a-wider", "801x150", "800x600"), invalid("b-taller", "300x601", "800x600"), invalid("c-equal", "800x600", "800x600")]);
  assert.equal(failed, true);
});

test("validate takes a lateSize smaller on one side only", async (t) => {
  const {found, failed} = await lateSizeErrors(t, {
    narrow: {scene: "a-wide", lateSize: {width: 300, height: 600}},
    short: {scene: "a-wide", lateSize: {width: 800, height: 150}}
  });
  assert.deepEqual(found, []);
  assert.equal(failed, false);
});

test("validate compares with the first scene without a scene, and with the widget's viewport where a scene has none", async (t) => {
  const size = {width: 800, height: 600};
  const withScenes = await lateSizeErrors(t, {"a-first": {lateSize: size}, "b-own": {scene: "b-default", lateSize: size}});
  assert.deepEqual(withScenes.found, [invalid("a-first", "800x600", "800x600"), invalid("b-own", "800x600", "430x640")]);
  const without = await lateSizeErrors(t, {alone: {lateSize: size}}, {scenes: false});
  assert.deepEqual(without.found, [invalid("alone", "800x600", "430x640")]);
});

test("validate reports a missing scene once, with no word on its lateSize", async (t) => {
  const {found} = await lateSizeErrors(t, {lost: {scene: "nowhere", lateSize: {width: 4000, height: 4000}}});
  assert.deepEqual(found.map(({code}) => code), ["SCENARIO_SCENE_MISSING"]);
});
