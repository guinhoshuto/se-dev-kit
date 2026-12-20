import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {existsSync} from "node:fs";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {detectBrowser} from "../../dist/capture/browser.js";
import {loadProject} from "../../dist/config/load.js";
import {slotHistory} from "../../dist/shared/render-slot.js";
import {chromeTimeout, withinLoad} from "../unit/load.mjs";

test("a test worker exits and releases its slot after publishing a result despite an open pipe", {timeout: chromeTimeout(120_000)}, async t => {
  if (!(await detectBrowser()).executablePath) return t.skip("No local Chrome installed.");
  const root = await mkdtemp(join(tmpdir(), "sws-test-worker-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const slot = join(root, "slot");
  const project = await loadProject({inputDirectory: "examples/basic-chat"});
  project.outputRoot = join(root, "output");
  const job = {id: "worker-test", kind: "test", selection: "all", revisionId: "revision-test"};
  const input = join(root, "input.json");
  await writeFile(input, JSON.stringify({job, project, sampleMedia: {}}));

  // Model a helper holding Chrome's stderr open with a referenced pipe we control.
  // No orphan helper or real browser-close timeout is needed to trigger the leak.
  const child = spawn(process.execPath, [
    "--import", "data:text/javascript,process.stdin.resume()", "scripts/job-worker.mjs", input, "1"
  ], {
    env: {...process.env, STUDIO_EXECUTION: "local", RENDER_SLOT_DIR: slot, RENDER_SLOT_HELD: "", MACHINE_CHECK: join(root, "absent")},
    stdio: ["pipe", "ignore", "inherit"]
  });
  const closed = once(child, "close");
  const resultPath = join(root, "result-1.json");
  try {
    while (!existsSync(resultPath) && child.exitCode === null && !child.signalCode) await delay(50);
    const result = JSON.parse(await readFile(resultPath, "utf8"));
    // Give the worker time to exit only after publication, independent of Chrome startup.
    assert.deepEqual(await withinLoad(closed, "the worker's exit after its result", 5_000), [0, null]);
    assert.equal(existsSync(slot), false);
    assert.deepEqual(slotHistory(slot).map(event => [event.pid, event.evento]), [[child.pid, "toma"], [child.pid, "solta"]]);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.artifacts[0].name, "test-report.json");
    const report = JSON.parse(await readFile(join(project.outputRoot, "pass-1", "test-report.json"), "utf8"));
    assert.equal(report.smoke.status, "passed");
    assert.equal(report.scenarios[0].status, "passed");
  } finally {
    child.stdin.end();
    await closed;
  }
});
