import assert from "node:assert/strict";
import {mkdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";

import {privateJSON, readJSON} from "../../skills/se-widget-studio/scripts/se-editor-transaction.mjs";
import {chromeTimeout} from "../unit/load.mjs";
import {editorAccounts} from "./se-editor-account.mjs";

// An update whose code changes a default (#105), through runEgo with the real page scripts on the stand-ins of
// se-editor-account.mjs: what the plan lists, the stored values it moves in its one Save, the commit of a layer that is
// at neither, and the field write on a type it cannot write. On 2026-12-27 two packs changed the text of the sub alert,
// and both product overlays, updated, still held the old text, which is what a buyer imports.
const {folder: temporary, repository, account} = editorAccounts("sws-se-update-defaults-");
const ID = "b".repeat(24);
const EDITOR = `https://streamelements.com/overlay/${ID}/editor`;
const OLD = "{name} just subscribed", NEW = "{name} joined the crew";
const code = (version, fields) => ({
  html: "<div class=\"alert\"></div>\n",
  css: ".alert { color: blue; }\n",
  js: `window.addEventListener('onWidgetLoad', () => { start(${version}); });\n`,
  // As the editor gives FIELDS back: two spaces, and no final newline.
  fields: JSON.stringify(fields, null, 2)
});
const FIELDS = {
  text: {type: "text", label: "Sub text", value: OLD},
  size: {type: "number", label: "Size", value: 24},
  color: {type: "colorpicker", label: "Color", value: "#ff0000"},
  logo: {type: "image-input", label: "Logo", value: ""}
};
const FROM = code(1, FIELDS);
const MIDDLE = code(2, FIELDS);
const TO = code(3, {...FIELDS, text: {...FIELDS.text, value: NEW}});
const MORE = code(4, {...FIELDS, speed: {type: "number", label: "Speed", value: 7}});
const sources = {};
/** The widget's repository: FROM, MIDDLE, and the commit an update goes to. */
const source = (name, last) => (sources[name] ??= repository(name, ...[FROM, MIDDLE, last].map((version) => ({"": version}))));
const layer = (name, fieldData, version = FROM) => ({name, ...version, fieldData, box: {width: 300, height: 200, left: 0, top: 0}});

/** An account whose one overlay holds `widgets`, and one request on it: `plan` keeps the folder and the approval. */
async function overlay(t, widgets, options) {
  const session = await account(t, {options, overlays: [{id: ID, name: "[WIDGET] Fixture", widgets}]});
  if (!session) return undefined;
  let requests = 0;
  return {
    ...session,
    data: async () => (await session.server()).overlays[0].widgets.map(({fieldData}) => fieldData),
    scripts: async () => (await session.server()).overlays[0].widgets.map(({js}) => js),
    saves: async () => (await session.server()).saveClicks,
    async plan(request) {
      const folder = join(temporary(), `${ID}-${Date.now()}-${requests += 1}`);
      mkdirSync(folder);
      privateJSON(join(folder, "request.json"), {editor: EDITOR, ...request});
      const plan = await session.run("plan", folder);
      return {plan, phase: () => readJSON(join(folder, "checkpoint.json")).phase, text: () => readFileSync(join(folder, "plan.json"), "utf8"),
        apply: () => session.run("apply", folder, plan.approval), verify: () => session.run("verify", folder, plan.approval)};
    }
  };
}
const update = (repo, layers, extra) => ({mode: "update", product: "Fixture", ...repo, layers, ...extra});
const stop = ({ok, error, keys}) => [ok, error, keys];
const CHANGED = [{key: "text", label: "Sub text", old: OLD, new: NEW}];

test("six layers take a changed text default in one Save: the values at the old default move, an edited one stays and is listed", {timeout: chromeTimeout(360_000)}, async (t) => {
  const stored = [{text: OLD, size: 30}, {text: "PRIVATE words", size: 31}, {text: OLD, size: 32, color: "#00ff00"}, {text: NEW}, {size: 34}, {text: OLD}];
  const names = ["Left", "Edited", "Center", "Moved", "Bare", "Right"];
  const session = await overlay(t, names.map((name, index) => layer(name, stored[index])));
  if (!session) return;
  const work = await session.plan(update(source("text", TO), names, {replaceDefaults: true}));
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  const holds = [["old default", "replace"], ["edited", "keep"], ["old default", "replace"], ["new default", "keep"], ["missing", "keep"], ["old default", "replace"]];
  assert.deepEqual([work.plan.changedDefaults, work.plan.newFields], [CHANGED, []]);
  assert.deepEqual(work.plan.storedDefaults, names.map((name, index) => ({layer: name, key: "text", stored: holds[index][0], action: holds[index][1]})));
  assert.match(work.plan.warning, /DATA keeps the previous value/);
  assert.doesNotMatch(JSON.stringify(work.plan) + work.text(), /PRIVATE|#00ff00/, "no stored value leaves the page");
  assert.deepEqual([await session.saves(), await session.data()], [0, stored], "a plan writes nothing");

  const result = await work.apply();
  assert.deepEqual([result.state, await session.saves(), work.phase()], ["saved-and-reopened", 1, "verified"], JSON.stringify(result));
  const data = await session.data();
  assert.deepEqual(data.map(({text}) => text), [NEW, "PRIVATE words", NEW, NEW, undefined, NEW]);
  // The editor fills what the DATA lacks only in a layer whose Data tab changed.
  assert.deepEqual(data.map(({size, color}) => [size, color]), [[30, "#ff0000"], [31, undefined], [32, "#00ff00"], [undefined, undefined], [34, undefined], [24, "#ff0000"]]);
  assert.deepEqual(await session.scripts(), names.map(() => TO.js));
  assert.deepEqual([(await work.apply()).state, (await work.verify()).state, await session.saves()], ["already-applied", "verified-without-save", 1]);
});

test("an update that changes no default opens no DATA and lists nothing, and a field it creates is listed and in DATA after the Save", {timeout: chromeTimeout(180_000)}, async (t) => {
  const session = await overlay(t, [layer("Chat", {text: "PRIVATE words"})], {newFieldsEnterData: true});
  if (!session) return;
  const work = await session.plan(update(source("more", MORE), ["Chat"]));
  assert.deepEqual([work.plan.changedDefaults, work.plan.newFields], [[], [{key: "speed", label: "Speed", value: 7}]], JSON.stringify(work.plan));
  for (const name of ["storedDefaults", "warning", "next"]) assert.equal(Object.hasOwn(work.plan, name), false, name);
  assert.equal((await work.apply()).state, "saved-and-reopened");
  assert.deepEqual([await session.data(), await session.saves()], [[{text: "PRIVATE words", speed: 7}], 1]);
});

test("DATA that changes after the plan stops the apply before it writes, and a Data tab that does not take the text is put back", {timeout: chromeTimeout(300_000)}, async (t) => {
  const session = await overlay(t, [layer("Chat", {text: OLD, size: 30})]);
  if (!session) return;
  const work = await session.plan(update(source("text", TO), ["Chat"], {replaceDefaults: true}));
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  await session.meanwhile((saved) => { saved.widgets[0].fieldData.size = 31; });
  assert.deepEqual(stop(await work.apply()), [false, "BASELINE_CHANGED", ["Chat: data"]]);
  assert.equal(session.faults.calls.filter((name) => name === "setInputFiles").length, 2, "only the page scripts went up, never the new files");
  await session.meanwhile((saved) => { saved.widgets[0].fieldData.size = 30; });

  // As the new files go up, after the DATA was checked: first the page holds another DATA, then its Data tab cuts the text.
  const refused = async (change) => {
    let changed;
    session.faults.lose = (name, selector) => {
      if (name === "setInputFiles" && selector === "#se-editor-update-files") changed ??= session.firstPage().evaluate(change);
    };
    assert.deepEqual(stop(await work.apply()), [false, "DEFAULTS_WRITE_REFUSED", ["Chat"]]);
    await changed;
    session.faults.lose = undefined;
    return session.firstPage().evaluate(() => JSON.parse(window.monaco.editor.getModels().find((model) => model.tab === "fieldData").getValue()));
  };
  assert.deepEqual(await refused(() => { window.__fixture.widgets[0].fieldData = {text: "typed", size: 30}; }), {text: "typed", size: 30});
  assert.deepEqual(await refused(() => { window.__fixture.mangle = "fieldData"; }), {text: OLD, size: 30});
  assert.deepEqual([await session.saves(), await session.data(), await session.scripts()], [0, [{text: OLD, size: 30}], [FROM.js]]);
});

test("an overlay at a commit other than `from` stops with that commit, and one edited by hand with none", {timeout: chromeTimeout(180_000)}, async (t) => {
  const repo = source("text", TO);
  const diverged = async (version) => {
    const session = await overlay(t, [layer("Chat", {}, version)]);
    return session && (await session.plan(update(repo, ["Chat"]))).plan;
  };
  const behind = await diverged(MIDDLE);
  if (!behind) return;
  assert.deepEqual(stop(behind), [false, "CODE_DIVERGED", ["Chat: js OTHER"]]);
  const {commit, subject} = behind.layerCommit;
  assert.deepEqual([behind.layerCommit.layer, subject, [repo.from, repo.to].includes(commit)], ["Chat", "widget", false]);
  assert.match(commit, /^[0-9a-f]{40}$/);
  const {layerCommit: edited} = await diverged({...MIDDLE, js: "mine();\n"});
  assert.deepEqual([edited.layer, edited.commit, edited.searched], ["Chat", null, 3]);
  assert.match(edited.reason, /edited by hand/);
});

test("a field write on a color or an image says the type is not supported and points to export, and a label no field has is still missing", {timeout: chromeTimeout(180_000)}, async (t) => {
  const session = await overlay(t, [layer("Chat", {color: "#00ff00"})]);
  if (!session) return;
  const write = async (label) => (await session.plan({mode: "field", layer: "Chat", label, value: "#0000ff"})).plan;
  for (const label of ["Color", "Logo"]) {
    const answer = await write(label);
    assert.deepEqual(stop(answer), [false, "FIELD_TYPE_UNSUPPORTED", [`Chat: "${label}"`]]);
    assert.match(answer.next, /`export`/);
    assert.doesNotMatch(JSON.stringify(answer), /#00ff00/);
  }
  assert.deepEqual(stop(await write("Colour")), [false, "FIELD_MISSING_OR_AMBIGUOUS", undefined]);
});
