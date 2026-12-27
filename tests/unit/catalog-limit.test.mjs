// #113: a config of 50 scenes and 50 fixtures passed `validate` without a word, waited 1 h 42 min in the render slot
// queue and was refused by the Studio import. The import's side of the limit is in tests/web/schema.test.ts.
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import test from "node:test";

import {CONFIG_FILE_NAME, loadProject} from "../../dist/config/load.js";
import {hasValidationErrors, validateProject} from "../../dist/validation/project.js";

const execFileAsync = promisify(execFile);
const KINDS = ["themes", "fixtures", "scenes", "scenarios", "recipes"];
const PARTS = {themes: {fieldData: {}}, scenarios: {steps: [{action: "wait", ms: 0}]}, recipes: {scenes: ["scenes-0"]}};

/** A temporary index-layout widget with `counts[kind]` items of each kind, removed after the test. Recipes need one scene. */
async function widgetWith(t, counts) {
  const root = await mkdtemp(join(tmpdir(), "sws-catalog-limit-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const globs = Object.fromEntries(KINDS.map((kind) => [kind, {glob: `studio/${kind}/*.json`}]));
  await Promise.all(Object.entries({
    "index.html": '<main id="widget">Widget</main>\n',
    "style.css": "#widget { color: white; }\n",
    "script.js": "window.__widgetLoaded = true;\n",
    "fields.json": "{}\n",
    [CONFIG_FILE_NAME]: `export default ${JSON.stringify({schemaVersion: 1, widget: {root: "."}, ...globs}, null, 2)};\n`
  }).map(([name, text]) => writeFile(join(root, name), text)));
  for (const kind of KINDS) {
    await mkdir(join(root, "studio", kind), {recursive: true});
    await Promise.all(Array.from({length: counts[kind] ?? 0}, (_, index) => {
      const id = `${kind}-${index}`;
      return writeFile(join(root, "studio", kind, `${id}.json`), JSON.stringify({schemaVersion: 1, id, name: id, ...PARTS[kind]}));
    }));
  }
  return root;
}

const diagnosticsFor = async (root) => validateProject(await loadProject({inputDirectory: root}));
const limitsIn = (diagnostics) => diagnostics.filter((item) => item.code === "CATALOG_IMPORT_LIMIT");

// Written out, not built from the module's constant: a changed limit must fail here.
const warning = (counts) => ({
  status: "warning",
  code: "CATALOG_IMPORT_LIMIT",
  detail: `This config has ${counts}; the Studio import takes at most 48 of each kind.`,
  hint: "Import a part of it with --recipes <id,...>: those recipes and the scenes, themes, and fixtures they use, without scenarios. A local render has no such limit."
});

test("50 scenes and 50 fixtures are one warning, not an error", async (t) => {
  const diagnostics = await diagnosticsFor(await widgetWith(t, {scenes: 50, fixtures: 50}));

  assert.deepEqual(limitsIn(diagnostics), [warning("50 fixtures, 50 scenes")]);
  assert.equal(hasValidationErrors(diagnostics), false);
});

test("exactly 48 of every kind gets no warning", async (t) => {
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, 48]));

  assert.deepEqual(limitsIn(await diagnosticsFor(await widgetWith(t, counts))), []);
});

test("each kind counts by itself", async (t) => {
  for (const kind of KINDS) {
    const root = await widgetWith(t, {scenes: 1, [kind]: 49});

    assert.deepEqual(limitsIn(await diagnosticsFor(root)), [warning(`49 ${kind}`)], kind);
  }
});

test("the validate command warns, with the way out, and exits 0", async (t) => {
  const root = await widgetWith(t, {scenes: 50});
  const cliPath = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

  const {stdout} = await execFileAsync(process.execPath, [cliPath, "validate", root]);

  const lines = stdout.split("\n");
  const at = lines.findIndex((line) => line.includes("CATALOG_IMPORT_LIMIT"));
  assert.deepEqual(lines.slice(at, at + 2), [
    "WARNING CATALOG_IMPORT_LIMIT         This config has 50 scenes; the Studio import takes at most 48 of each kind.",
    "        Hint: Import a part of it with --recipes <id,...>: those recipes and the scenes, themes, and fixtures they use, without scenarios. A local render has no such limit."
  ]);
});
