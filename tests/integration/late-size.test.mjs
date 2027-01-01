// A scenario with `lateSize` opens the widget small and gives it the scene's viewport after onWidgetLoad, as StreamElements
// did in 2 of 5 loads of the real editor on 2026-12-23: a pack whose widgets read `window.innerWidth` once stayed
// smaller than its layers there, after its 46 scenarios had passed three times (#104). The fixture widget has one mode
// for each way to take its size.
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import test from "node:test";

import {detectBrowser} from "../../dist/capture/browser.js";
import {loadProject} from "../../dist/config/load.js";
import {runScenarios} from "../../dist/scenarios/runner.js";
import {chromeTimeout} from "../unit/load.mjs";

const FIXTURE = fileURLToPath(new URL("../fixtures/late-size/", import.meta.url));
const SMALL = {width: 300, height: 150};
const TIMEOUT = {timeout: chromeTimeout(120_000)};

const FOLLOWER = {listener: "follower-latest", event: {name: "Synthetic viewer"}};
const DISPATCH = {action: "dispatch", ...FOLLOWER};

/** Runs one scenario per entry of `scenarios` (`{id: {mode, ...scenario}}`) and returns the errors of each, by ID. */
async function errorsOf(t, scenarios) {
  const {executablePath} = await detectBrowser();
  if (!executablePath) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return undefined;
  }
  const project = await loadProject({inputDirectory: FIXTURE});
  project.fixtures.push({id: "one-event", filePath: "", value: {schemaVersion: 1, id: "one-event", name: "One event", events: [{atMs: 100, ...FOLLOWER}]}});
  for (const [id, {mode, ...scenario}] of Object.entries(scenarios)) {
    project.scenes.push({id: mode, filePath: "", value: {schemaVersion: 1, id: mode, name: mode, fieldData: {mode}}});
    project.scenarios.push({id, filePath: "", value: {schemaVersion: 1, id, name: id, scene: mode, steps: [], ...scenario}});
  }
  const {results} = await runScenarios(project, {browserPath: executablePath});
  for (const result of results) assert.equal(result.status, result.errors.length === 0 ? "passed" : "failed");
  return Object.fromEntries(results.map((result) => [result.id, result.errors]));
}

const stuckRoot =
  "LATE_SIZE: 1 element kept the size of 300x150 after the widget grew to 800x600: body > div#root:nth-child(1) is 236x86, and 736x536 when the widget opens at 800x600. Measure the layer again on resize.";

test("a widget that reads the window only on load fails once its content is drawn, by the fixture or by a step", TIMEOUT, async (t) => {
  const errors = await errorsOf(t, {
    "by-fixture": {mode: "once", lateSize: SMALL, fixture: "one-event"},
    "by-step": {mode: "once", lateSize: SMALL, steps: [DISPATCH]}
  });
  if (!errors) return;
  assert.deepEqual(errors, {"by-fixture": [stuckRoot], "by-step": [stuckRoot]});
});

test("a widget that measures again 150 ms after the resize passes, and so does one sized by CSS", TIMEOUT, async (t) => {
  const errors = await errorsOf(t, {
    resize: {mode: "resize", lateSize: SMALL, fixture: "one-event", steps: [DISPATCH]},
    fluid: {mode: "fluid", lateSize: SMALL, fixture: "one-event", steps: [DISPATCH]}
  });
  if (!errors) return;
  assert.deepEqual(errors, {resize: [], fluid: []});
});

test("the fixture's events reach the grown widget on a clock that only goes forward, and the scenario's asserts count", TIMEOUT, async (t) => {
  const item = "#events li";
  const errors = await errorsOf(t, {
    // The event comes 100 ms after the 1000 ms the widget got to grow: 11 twelfths of its 1200 ms animation.
    right: {mode: "resize", lateSize: SMALL, fixture: "one-event", steps: [
      {action: "assert", selector: item, count: 1, attribute: {name: "data-window", value: "800x600"}},
      {action: "assert", selector: item, attribute: {name: "data-clock", value: "11"}}
    ]},
    wrong: {mode: "once", lateSize: SMALL, fixture: "one-event", steps: [{action: "assert", selector: item, count: 2}]}
  });
  if (!errors) return;
  assert.deepEqual(errors, {right: [], wrong: [`Expected selector "${item}" count 2, received 1.`]});
});

test("without lateSize the same widget opens at its scene's viewport and passes", TIMEOUT, async (t) => {
  const errors = await errorsOf(t, {
    plain: {mode: "once", fixture: "one-event", steps: [
      {action: "assert", selector: "#events li", attribute: {name: "data-window", value: "800x600"}},
      // No wait before the fixture: its event comes at 100 ms, 1 twelfth of the animation.
      {action: "assert", selector: "#events li", attribute: {name: "data-clock", value: "1"}}
    ]}
  });
  if (!errors) return;
  assert.deepEqual(errors, {plain: []});
});

test("a lateSize the scene cannot take, and an error of a comparison run, fail the scenario by name", TIMEOUT, async (t) => {
  const errors = await errorsOf(t, {
    large: {mode: "once", lateSize: {width: 900, height: 600}},
    throws: {mode: "throws", lateSize: SMALL}
  });
  if (!errors) return;
  assert.deepEqual(errors.large, [
    'SCENARIO_LATE_SIZE_INVALID: Scenario "large" has a lateSize of 900x600; it must fit the scene\'s viewport of 800x600 and be smaller on at least one side.'
  ]);
  assert.equal(errors.throws.length, 1);
  assert.match(errors.throws[0], /^Comparison run opened at 800x600: .*Loaded at 800 px/);
});
