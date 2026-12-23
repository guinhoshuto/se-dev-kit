// #98: four scenarios of 121 to 200 steps (se-corner-store, 2026-12-22) passed `validate`, and the Studio import refused
// them with HTTP 422. The import's side of the same limits is in tests/web/schema.test.ts.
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

/** A temporary index-layout widget with one scenario file per entry of `scenarios` (`{id: steps}`), removed after the test. */
async function widgetWith(t, scenarios) {
  const root = await mkdtemp(join(tmpdir(), "sws-scenario-limits-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const config = {schemaVersion: 1, widget: {root: "."}, scenarios: {glob: "scenarios/*.json"}};
  const contents = {
    "index.html": '<main id="widget">Widget</main>\n',
    "style.css": "#widget { color: white; }\n",
    "script.js": "window.__widgetLoaded = true;\n",
    "fields.json": "{}\n",
    [CONFIG_FILE_NAME]: `export default ${JSON.stringify(config, null, 2)};\n`
  };
  for (const [id, steps] of Object.entries(scenarios)) {
    contents[`scenarios/${id}.json`] = `${JSON.stringify({schemaVersion: 1, id, name: id, steps}, null, 2)}\n`;
  }
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(dirname(join(root, name)), {recursive: true});
    await writeFile(join(root, name), text);
  }
  return root;
}

const diagnosticsFor = async (root) => validateProject(await loadProject({inputDirectory: root}));
const limitsIn = (diagnostics) => diagnostics.filter((item) => /^SCENARIO_(STEPS|WAIT)_LIMIT$/.test(item.code));

const wait = (ms) => ({action: "wait", ms});
/** `count` waits of `ms` each. */
const waits = (count, ms = 0) => Array.from({length: count}, () => wait(ms));

// Written out, not built from the module's constants: a changed limit must fail here.
const stepsError = (id, count) => ({
  status: "error",
  code: "SCENARIO_STEPS_LIMIT",
  detail: `Scenario "${id}" has ${count} steps; the Studio import takes at most 100.`,
  hint: "Split it into scenarios of 100 steps or fewer."
});
const waitError = (id, ms) => ({
  status: "error",
  code: "SCENARIO_WAIT_LIMIT",
  detail: `Scenario "${id}" waits ${ms} ms in all; the Studio import takes at most 30000 ms.`,
  hint: "Shorten its waits, or split it into scenarios that wait 30000 ms or less each."
});

test("a scenario of exactly 100 steps that waits exactly 30000 ms gets no new diagnostic", async (t) => {
  const diagnostics = await diagnosticsFor(await widgetWith(t, {full: waits(100, 300)}));

  assert.deepEqual(
    diagnostics.map((item) => item.code),
    ["WIDGET_LAYOUT", "FIELDS_PARSED", "WIDGET_SCRIPT_SYNTAX", "CATALOG", "PARITY_BOUNDARY"]
  );
  assert.equal(hasValidationErrors(diagnostics), false);
});

test("a scenario of 101 steps is an error with its ID and count", async (t) => {
  const diagnostics = await diagnosticsFor(await widgetWith(t, {walk: waits(101)}));

  assert.deepEqual(limitsIn(diagnostics), [stepsError("walk", 101)]);
  assert.equal(hasValidationErrors(diagnostics), true);
});

test("a scenario that waits 30001 ms is an error with its ID and total", async (t) => {
  const diagnostics = await diagnosticsFor(await widgetWith(t, {idle: [wait(30_000), wait(1)]}));

  assert.deepEqual(limitsIn(diagnostics), [waitError("idle", 30_001)]);
  assert.equal(hasValidationErrors(diagnostics), true);
});

test("a scenario over both limits gets both errors, steps before waits", async (t) => {
  const diagnostics = await diagnosticsFor(await widgetWith(t, {both: waits(121, 250)}));

  assert.deepEqual(limitsIn(diagnostics), [stepsError("both", 121), waitError("both", 30_250)]);
});

test("every scenario over a limit is named, in catalog order", async (t) => {
  const diagnostics = await diagnosticsFor(
    await widgetWith(t, {"a-steps": waits(200), "b-short": waits(3, 100), "c-waits": waits(2, 20_000)})
  );

  assert.deepEqual(limitsIn(diagnostics), [stepsError("a-steps", 200), waitError("c-waits", 40_000)]);
});

test("only wait steps count toward the wait limit", async (t) => {
  const others = [
    {action: "dispatch", listener: "message", event: {ms: 60_000}},
    {action: "updateFields", fieldData: {ms: 60_000}},
    {action: "assert", selector: "#widget", exists: true}
  ];

  const diagnostics = await diagnosticsFor(await widgetWith(t, {mixed: [wait(30_000), ...others]}));

  assert.deepEqual(limitsIn(diagnostics), []);
});

test("the validate command prints the error and exits 1", async (t) => {
  const root = await widgetWith(t, {walk: waits(121)});
  const cliPath = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

  const result = await execFileAsync(process.execPath, [cliPath, "validate", root]).then(
    ({stdout}) => ({code: 0, stdout}),
    (error) => ({code: error.code, stdout: error.stdout})
  );

  assert.equal(result.code, 1);
  assert.deepEqual(
    result.stdout.split("\n").filter((line) => line.includes("SCENARIO_")),
    ['ERROR   SCENARIO_STEPS_LIMIT         Scenario "walk" has 121 steps; the Studio import takes at most 100.']
  );
});
