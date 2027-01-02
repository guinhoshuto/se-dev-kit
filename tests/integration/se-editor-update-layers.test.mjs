import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import test from "node:test";

import {tabHash} from "../../skills/se-widget-studio/scripts/se-editor-plan.mjs";
import {call, load, privateJSON, readJSON} from "../../skills/se-widget-studio/scripts/se-editor-transaction.mjs";
import {chromeTimeout} from "../unit/load.mjs";
import {editorAccounts, egoPage} from "./se-editor-account.mjs";

// One update for the layers of different widgets of one overlay (#121), plan, apply and verify through runEgo on the
// stand-ins of se-editor-account.mjs: each layer takes its own folder's code, Save is clicked once, and the layers left
// out read back as they were. The editor is the build whose closed Layers section takes the list out of the page.
const {folder: temporary, repository, account} = editorAccounts("sws-se-update-layers-");
const ID = "a".repeat(24);
const EDITOR = `https://streamelements.com/overlay/${ID}/editor`;
const TABS = ["html", "css", "js", "fields"];
/** A widget's code at each commit: the JS changes in every kind, and with `label` the FIELDS gain a field. */
const widget = (kind, version, label) => ({
  html: `<div class="${kind}"></div>\n`,
  css: `.${kind} { color: blue; }\n`,
  js: `window.addEventListener('onWidgetLoad', () => { ${kind}(${version}); });\n`,
  // As the editor gives FIELDS back: two spaces, and no final newline.
  fields: JSON.stringify({size: {type: "number", label: "Size", value: 24}, ...(label && version === 2 ? {speed: {type: "number", label, value: 1}} : {})}, null, 2)
});
const KINDS = {"": ["chat", "Chat speed"], "widgets/latest": ["latest"], "widgets/alerts": ["alerts", "Alert speed"]};
const code = (dir, version) => widget(KINDS[dir][0], version, KINDS[dir][1]);
let shared;
const source = () => (shared ??= repository("pack", ...[1, 2].map((version) => Object.fromEntries(Object.keys(KINDS).map((dir) => [dir, code(dir, version)])))));

const layer = (name, dir, fieldData, version = 1) => ({name, ...code(dir, version), fieldData, box: {width: 300, height: 200, left: 0, top: 0}});
/** The layers an update leaves out: a widget of its own, two that share a name, and one that is not a custom widget. */
const TIMER = {...layer("Timer", "", {goal: "PRIVATEGOAL"}), html: "<p>timer</p>", js: "timer();\n", fields: JSON.stringify({goal: {type: "text", label: "Goal", value: ""}}, null, 2)};
const FRAMES = [layer("Frame", "", {size: 1}), layer("Frame", "widgets/latest", {size: 2})];
const IMAGE = {name: "Image", plain: true, html: "", css: "", js: "", fields: "{}", fieldData: {}, box: {width: 10, height: 10, left: 0, top: 0}};
/** What the server keeps of each layer, but the open field groups, which the editor records as it draws a panel. */
const kept = (widgets) => widgets.map((entry) => ({...entry, expandedGroups: undefined, frame: undefined}));

/** An account whose one overlay holds `widgets`, and one request on it: `run` keeps the folder and the approval. */
async function overlay(t, widgets, options) {
  const session = await account(t, {options, overlays: [{id: ID, name: "[WIDGET] Fixture", widgets}]});
  if (!session) return undefined;
  let requests = 0;
  return {
    ...session,
    widgets: async () => (await session.server()).overlays[0].widgets,
    saves: async () => (await session.server()).saveClicks,
    async plan(layers) {
      const folder = join(temporary(), `${ID}-${Date.now()}-${requests += 1}`);
      mkdirSync(folder);
      privateJSON(join(folder, "request.json"), {mode: "update", product: "Fixture", ...source(), editor: EDITOR, layers});
      const plan = await session.run("plan", folder);
      return {plan, phase: () => readJSON(join(folder, "checkpoint.json")).phase, text: () => readFileSync(join(folder, "plan.json"), "utf8"),
        apply: () => session.run("apply", folder, plan.approval), verify: () => session.run("verify", folder, plan.approval)};
    }
  };
}
const stop = ({ok, error, keys}) => [ok, error, keys];

test("six layers of three widgets take their own folder's code in one Save, with a closed Layers section, and the four left out stay as they were", {timeout: chromeTimeout(360_000)}, async (t) => {
  const asked = [["Chat left", ""], ["Follower", "widgets/latest"], ["Alerts left", "widgets/alerts"], ["Chat right", ""], ["Cheer", "widgets/latest"], ["Alerts right", "widgets/alerts"]];
  const [chatLeft, follower, alertsLeft, chatRight, cheer, alertsRight] = asked.map(([name, dir], index) => layer(name, dir, {size: 30 + index}));
  const widgets = [TIMER, chatLeft, follower, FRAMES[0], alertsLeft, IMAGE, chatRight, FRAMES[1], cheer, alertsRight];
  const session = await overlay(t, widgets, {expanded: "Settings"});
  if (!session) return;
  const work = await session.plan(asked.map(([name, dir]) => ({name, ...(dir ? {dir} : {})})));
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  const each = asked.map(([name, dir]) => ({name, commit: source().to, dir: dir || undefined, changedTabs: KINDS[dir][1] ? ["js", "fields"] : ["js"]}));
  const out = [["Timer", true], ["Frame", true], ["Image", false], ["Frame", true]].map(([name, custom]) => ({name, custom}));
  const lists = (dir) => ({changedDefaults: [], newFields: KINDS[dir][1] ? [{key: "speed", label: KINDS[dir][1], value: 1}] : []});
  assert.deepEqual([work.plan.layers, work.plan.leftOut, work.plan.saveCount], [each.map((entry) => ({...entry, ...lists(entry.dir ?? "")})), out, 1]);
  assert.doesNotMatch(work.text(), /PRIVATEGOAL|timer\(\)/, "a layer left out leaves the page as hashes only");
  assert.deepEqual([await session.saves(), kept(await session.widgets())], [0, kept(widgets)], "a plan writes nothing");

  const result = await work.apply();
  assert.equal(result.state, "saved-and-reopened", JSON.stringify(result));
  assert.deepEqual([result.layers, result.leftOut, await session.saves(), work.phase()], [each, out, 1, "verified"]);
  const folders = Object.fromEntries(asked);
  const updated = widgets.map((was) => (Object.hasOwn(folders, was.name) ? {...was, ...code(folders[was.name], 2)} : was));
  assert.deepEqual(kept(await session.widgets()), kept(updated), "each one its own folder's code, every DATA and every layer left out as before");
  assert.deepEqual(Object.fromEntries(Object.entries(result.labels).map(([name, {labels}]) => [name, labels.map(({text, status}) => `${text} ${status}`)])),
    Object.fromEntries(asked.map(([name, dir]) => [name, KINDS[dir][1] ? [`${KINDS[dir][1]} whole`] : []])));

  const again = await work.apply();
  assert.deepEqual([again.state, again.layers, again.leftOut], ["already-applied", each, out], JSON.stringify(again));
  const verified = await work.verify();
  assert.deepEqual([verified.state, verified.layers, verified.leftOut], ["verified-without-save", each, out], JSON.stringify(verified));
  assert.equal(await session.saves(), 1);
  assert.deepEqual(kept(await session.widgets()), kept(updated));
});

const TWO = [{name: "Chat"}, {name: "Alerts", dir: "widgets/alerts"}];
const small = () => [layer("Chat", "", {size: 30}), TIMER, layer("Alerts", "widgets/alerts", {size: 31})];

test("a layer that is not at `from` stops the plan by its name and tab, and code or DATA changed since the plan stops the apply", {timeout: chromeTimeout(240_000)}, async (t) => {
  const foreign = await overlay(t, small().map((entry) => (entry.name === "Alerts" ? {...entry, js: "mine();\n"} : entry)));
  if (!foreign) return;
  assert.deepEqual(stop((await foreign.plan(TWO)).plan), [false, "CODE_DIVERGED", ["Alerts: js OTHER"]]);
  const ahead = await overlay(t, small().map((entry) => (entry.name === "Alerts" ? {...entry, ...code("widgets/alerts", 2)} : entry)));
  assert.deepEqual(stop((await ahead.plan(TWO)).plan), [false, "LAYER_NOT_AT_FROM", ["Alerts: js NEW", "Alerts: fields NEW"]]);
  assert.deepEqual([await foreign.saves(), await ahead.saves()], [0, 0]);

  const session = await overlay(t, small());
  const work = await session.plan(TWO);
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  await session.meanwhile((saved) => { saved.widgets[2].js = "mine();\n"; });
  assert.deepEqual(stop(await work.apply()), [false, "CODE_DIVERGED", ["Alerts: js OTHER"]]);
  await session.meanwhile((saved) => { saved.widgets[2].js = saved.widgets[2].js.replace("mine();\n", "window.addEventListener('onWidgetLoad', () => { alerts(1); });\n"); saved.widgets[1].fieldData.goal = "another"; });
  assert.deepEqual(stop(await work.apply()), [false, "BASELINE_CHANGED", ["Timer: data"]]);
  assert.equal(await session.saves(), 0);
  assert.deepEqual((await session.widgets()).map(({js}) => js), small().map(({js}) => js), "nothing was written");
});

test("a layer left out that changes before Save stops it, and one that the Save changes leaves the checkpoint at its save intent", {timeout: chromeTimeout(300_000)}, async (t) => {
  const session = await overlay(t, small());
  if (!session) return;
  const work = await session.plan(TWO);
  assert.equal(work.plan.ok, true, JSON.stringify(work.plan));
  // As the first plan's files go up, the page shows another DATA for the layer nobody asked to change.
  let changed;
  session.faults.lose = (name, selector) => {
    if (name !== "setInputFiles" || selector !== "#se-editor-update-files") return;
    changed ??= session.firstPage().evaluate(() => { window.__fixture.widgets[1].fieldData = {goal: "moved"}; });
  };
  assert.deepEqual(stop(await work.apply()), [false, "LEFT_OUT_LAYER_CHANGED", ["Timer: data"]]);
  await changed;
  assert.equal(await session.saves(), 0);
  assert.deepEqual(kept(await session.widgets()), kept(small()));

  // The same change made by the Save click itself, after everything was checked.
  changed = undefined;
  session.faults.lose = (name, selector) => {
    if (name !== "setInputFiles" || selector !== "#se-editor-update-files") return;
    changed ??= session.firstPage().evaluate(() => {
      document.getElementById("save").addEventListener("click", () => { window.__fixture.widgets[1].fieldData = {goal: "moved"}; }, {capture: true});
    });
  };
  const lost = [false, "LEFT_OUT_LAYER_CHANGED_NO_RETRY", ["Timer: data"]];
  assert.deepEqual(stop(await work.apply()), lost);
  await changed;
  session.faults.lose = undefined;
  assert.deepEqual([await session.saves(), work.phase()], [1, "save-intent"]);
  assert.deepEqual(stop(await work.verify()), lost);
  assert.deepEqual([await session.saves(), work.phase()], [1, "save-intent"]);
});

test("hashLayer gives a layer's hashes by its place and no text, waits for a late panel, and says which layer is not a custom widget", {timeout: chromeTimeout(120_000)}, async (t) => {
  const hashes = (entry) => ({...Object.fromEntries(TABS.map((tab) => [tab, tabHash(tab, entry[tab])])), data: createHash("sha256").update(JSON.stringify(entry.fieldData)).digest("hex")});
  const widgets = [FRAMES[0], FRAMES[1], IMAGE];
  const opened = async (options) => {
    const session = await overlay(t, widgets, options);
    if (!session) return undefined;
    const page = egoPage(session.watcher, session.faults);
    await page.goto(EDITOR);
    await load(page);
    return page;
  };
  const page = await opened({});
  if (!page) return;
  const names = widgets.map(({name}) => name);
  assert.deepEqual(await call(page, "seEditor.hashLayer", {index: 1, names}), {ok: true, custom: true, hashes: hashes(FRAMES[1])});
  assert.deepEqual(await call(page, "seEditor.hashLayer", {index: 0, names}), {ok: true, custom: true, hashes: hashes(FRAMES[0])});
  assert.deepEqual(await call(page, "seEditor.hashLayer", {index: 2, names}), {ok: true, custom: false});
  assert.deepEqual(await call(page, "seEditor.hashLayer", {index: 0, names: names.slice(1)}), {ok: false}, "another list is another overlay");
  // The build that keeps Settings open: the list marks the layer long before its panel, and nothing else waits for it.
  const late = await opened({ui: "new", expanded: "Settings", panelMs: 800});
  assert.deepEqual(await call(late, "seEditor.hashLayer", {index: 0, names}), {ok: true, custom: true, hashes: hashes(FRAMES[0])});
  // From one layer to the next, the page holds the first one's button after the list marks the second. The panel that
  // Done draws again comes first: drawn after the click, it would already be the second layer's.
  const next = async (index) => {
    await late.evaluate(() => new Promise((done) => { setTimeout(done, 400); }));
    return call(late, "seEditor.hashLayer", {index, names});
  };
  assert.deepEqual(await next(1), {ok: true, custom: true, hashes: hashes(FRAMES[1])});
  assert.deepEqual(await next(2), {ok: true, custom: false});
  assert.deepEqual(await next(0), {ok: true, custom: true, hashes: hashes(FRAMES[0])});
  // A panel that does not come within the wait: the button still there is the other layer's, and is not read.
  await late.evaluate(() => { window.__FIXTURE_OPTIONS.panelMs = 60_000; });
  assert.deepEqual(await next(1), {ok: false});
});
