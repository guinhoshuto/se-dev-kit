import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

import { FLOOR, MAX_OFFSET, judge, largestStep } from "../../skills/se-widget-studio/scripts/motion-verdict.mjs";

// Gift Box Alerts reached the owner twice with the box rising before it opened, where the reference grows in place
// (#94, 2026-12-20). The residuals, steps and offsets below are the ones measured on that widget.
const skill = resolve(import.meta.dirname, "../../skills/se-widget-studio");
const root = mkdtempSync(join(tmpdir(), "sws-motion-verdict-"));
after(() => rmSync(root, { force: true, recursive: true }));

/** Three frames whose largest step is `step`: one still pair and one move. */
const track = (property, step) =>
  [0, 0, step].map((value) => ({ present: true, x: 0, y: 0, scale: 1, ...(property === "position" ? { x: value } : { scale: 1 + value }) }));
const measure = (residual, offset, extra = {}) => ({
  frames: 18, reason: null, offset, residual: residual === null ? null : { frames: 18, max_error: residual }, ...extra
});
const verdict = (property, step, measured) =>
  judge({ paired: 18, not_paired: 0, properties: { [property]: measured } }, track(property, step), property).reasons;

test("the jump before the box opened is blocked, and the approved growth passes", () => {
  assert.deepEqual(verdict("position", 0.54, measure(27.87, null)), ["residual over the limit"]);
  assert.deepEqual(verdict("position", 0.54, measure(0, null)), []);
  assert.deepEqual(verdict("scale", 0.0912, measure(0.0613, 0)), []);
});

test("the floor holds where the reference barely moves", () => {
  assert.deepEqual(verdict("position", 0.54, measure(2.9, null)), []);
  assert.deepEqual(verdict("position", 0.54, measure(3.1, null)), ["residual over the limit"]);
  assert.deepEqual(verdict("scale", 0.001, measure(0.029, null)), []);
  assert.deepEqual(verdict("scale", 0.001, measure(0.031, null)), ["residual over the limit"]);
});

test("a fast move is judged by the reference's own step, the approved drop", () => {
  assert.deepEqual(verdict("position", 28.3, measure(13.07, -1)), []);
  assert.deepEqual(verdict("position", 28.3, measure(28.4, -1)), ["residual over the limit"]);
});

test("more than one frame early or late is blocked, whatever the residual", () => {
  assert.deepEqual(verdict("scale", 0.1002, measure(0.0747, 3)), ["3 frames late"]);
  assert.deepEqual(verdict("scale", 0.1002, measure(0.0747, -2)), ["2 frames early"]);
  assert.deepEqual(verdict("scale", 0.1002, measure(0.0747, 1)), []);
});

test("a property that was not measured is blocked, with its reason", () => {
  assert.deepEqual(verdict("position", 28.3, measure(null, null, { reason: "SEEDS_DIFFER" })), ["not measured: SEEDS_DIFFER"]);
  assert.deepEqual(verdict("position", 28.3, measure(null, null, { reason: "clipped", residual: { frames: 0, max_error: null } })), ["not measured: clipped"]);
});

test("under half of the frames compared is blocked, the unpaired ones counted", () => {
  const judged = (frames) =>
    judge({ paired: 12, not_paired: 6, properties: { position: measure(0, null, { frames }) } }, track("position", 0), "position").reasons;
  assert.deepEqual(judged(8), ["too few frames compared"]);
  assert.deepEqual(judged(9), []);
});

test("a step needs two consecutive frames that show the element", () => {
  const at = (x, y, present = true) => ({ present, x, y, scale: 1 + x / 100 });
  assert.equal(largestStep([at(0, 0), at(3, 4), at(3, 4)], "position"), 5);
  assert.equal(largestStep([at(0, 0), at(50, 0, false), at(90, 0), at(91, 0)], "position"), 1);
  assert.equal(largestStep([at(0, 0), { present: true, x: null, y: null, scale: null }, at(90, 0)], "position"), 0);
  assert.ok(Math.abs(largestStep([at(10, 0), at(2, 0)], "scale") - 0.08) < 1e-9);
});

/** Writes a track and a track-diff with both properties, and returns the diff's path. */
const save = (name, { position, scale }) => {
  const frames = track("position", position.step).map((frame, index) => ({ ...frame, scale: index === 2 ? 1 + scale.step : 1 }));
  const [trackPath, diffPath] = [join(root, `${name}-track.json`), join(root, `${name}.json`)];
  writeFileSync(trackPath, JSON.stringify({ frames }));
  writeFileSync(diffPath, JSON.stringify({
    command: "track-diff", reference: { track: trackPath }, paired: 18, not_paired: 0,
    properties: { position: measure(position.residual, position.offset), scale: measure(scale.residual, scale.offset) }
  }));
  return diffPath;
};
const run = (args, script = join(skill, "scripts/motion-verdict.mjs")) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status, stdout, stderr };
};
const both = (phase, path) => [`${phase}:position=${path}`, `${phase}:scale=${path}`];
const scale = { residual: 0.0613, step: 0.0912, offset: 0 };
const growth = save("growth", { position: { residual: 0, step: 0.54, offset: null }, scale });
const drop = save("drop", { position: { residual: 13.07, step: 28.3, offset: -1 }, scale });
const jump = save("jump", { position: { residual: 27.87, step: 0.54, offset: null }, scale });

test("the command prints one row per phase and property, and exits 0 only when every row is OK", () => {
  const approved = run([...both("growth", growth), ...both("drop", drop)]);
  assert.equal(approved.status, 0, approved.stderr);
  assert.deepEqual(approved.stdout.trim().split("\n").slice(2), [
    "| growth | position | 0.00 px | 3.00 px | none | 18/18 | OK |",
    "| growth | scale | 0.0613 | 0.0912 | 0 | 18/18 | OK |",
    "| drop | position | 13.07 px | 28.30 px | -1 | 18/18 | OK |",
    "| drop | scale | 0.0613 | 0.0912 | 0 | 18/18 | OK |"
  ]);
  const blocked = run([...both("growth", jump), ...both("drop", drop)]);
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stdout, /^\| growth \| position \| 27\.87 px \| 3\.00 px \| none \| 18\/18 \| BLOCKED: residual over the limit \|$/m);
});

test("the command runs through a linked skill folder", () => {
  const link = join(root, "linked-skill");
  symlinkSync(skill, link);
  const linked = run(both("growth", jump), join(link, "scripts/motion-verdict.mjs"));
  assert.equal(linked.status, 1, linked.stderr);
  assert.match(linked.stdout, /BLOCKED/);
});

test("a wrong argument or file exits 2 and prints no table", () => {
  const other = join(root, "other.json");
  writeFileSync(other, JSON.stringify({ command: "track", frames: [] }));
  const broken = join(root, "broken.json");
  writeFileSync(broken, "{");
  const lost = join(root, "lost-track.json");
  writeFileSync(lost, JSON.stringify({ ...JSON.parse(readFileSync(growth, "utf8")), reference: { track: join(root, "gone.json") } }));
  for (const [args, message] of [
    [[], /Usage/],
    [[growth], /Malformed argument/],
    [[`growth:rotation=${growth}`], /Malformed argument/],
    [[`growth:position=${growth}`], /growth has no scale/],
    [[...both("growth", growth), `growth:scale=${growth}`], /growth:scale is given twice/],
    [both("growth", join(root, "missing.json")), /Cannot read .*missing\.json/],
    [both("growth", broken), /Cannot read .*broken\.json/],
    [both("growth", other), /Not a track-diff output/],
    [both("growth", lost), /Cannot read .*gone\.json/]
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, message);
    assert.equal(result.stdout, "");
  }
});

test("the section names the commands and states the tolerance the script applies", () => {
  const text = readFileSync(join(skill, "references/studio-workflow.md"), "utf8");
  const section = /^## Motion against a reference\n([\s\S]*?)^## /m.exec(text)?.[1] ?? "";
  for (const command of ['"$EXTRACTOR" track ', '"$EXTRACTOR" track-diff ', "scripts/motion-verdict.mjs"]) {
    assert.ok(section.includes(command), `the section does not give ${command}`);
  }
  assert.ok(section.includes(`at most ${FLOOR.position} px of position`), "position floor");
  assert.ok(section.includes(`${FLOOR.scale} of scale`), "scale floor");
  assert.ok(section.includes(`at most ${MAX_OFFSET} frame early or late`), "offset");
});
