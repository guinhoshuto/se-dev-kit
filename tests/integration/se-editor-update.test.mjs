import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test, {after, before} from "node:test";

import {closeStudioBrowser, createIsolatedContext, detectBrowser, launchStudioBrowser} from "../../dist/capture/browser.js";
import {plan as makePlan} from "../../skills/se-widget-studio/scripts/se-editor-plan.mjs";
import {chromeTimeout} from "../unit/load.mjs";

// The page scripts that update a sold widget's overlay, run on a hand-written stand-in for the StreamElements overlay
// editor (tests/fixtures/se-editor/editor.html) served at an editor URL, with every other request blocked.
const SCRIPTS = fileURLToPath(new URL("../../skills/se-widget-studio/scripts/", import.meta.url));
const LOAD = readFileSync(join(SCRIPTS, "se-editor-load.js"), "utf8");
const READ_FILE = join(SCRIPTS, "se-editor-read.js");
const UPDATE_FILE = join(SCRIPTS, "se-editor-update.js");
const READ = readFileSync(READ_FILE, "utf8");
const UPDATE = readFileSync(UPDATE_FILE, "utf8");
const FIXTURE = readFileSync(fileURLToPath(new URL("../fixtures/se-editor/editor.html", import.meta.url)), "utf8");
const EDITOR = "https://streamelements.com/overlay/0123456789abcdef01234567/editor";

const OLD = {
  html: "<div id=\"wrap\"></div>\n",
  css: "#wrap { color: red; }\n",
  js: "window.addEventListener('onWidgetLoad', () => {});\n",
  fields: JSON.stringify({speed: {type: "slider", label: "Speed", value: 1}}, null, 2) + "\n"
};
const LONG = "Hide the whole widget this many seconds after each result is shown";
const NEW = {
  html: "<div id=\"wrap\" class=\"stealth\"></div>\n",
  css: "#wrap { color: blue; }\n",
  js: "window.addEventListener('onWidgetLoad', () => { start(); });\n",
  fields: JSON.stringify({
    speed: {type: "slider", label: "Speed", value: 1},
    results: {type: "text", label: "Results command (empty = off)", value: ""},
    hide: {type: "number", label: LONG, value: 0}
  }, null, 2) + "\n"
};
const FILES = {html: "index.html", css: "style.css", js: "script.js", fields: "fields.json"};
// {{field}} placeholders in the CSS at both commits, and {{field}} and a FIELDS key's {field} in the JS at the new one,
// which the canvas shows filled.
const STYLE = {color: {type: "colorpicker", label: "Color", value: "red"}, size: {type: "number", label: "Size", value: 24}};
const OLD_FILLED = {
  ...OLD,
  css: "#wrap { color: {{color}}; }\n#wrap .name { font-weight: 700; letter-spacing: 1px; font-size: {{size}}px; }\n",
  fields: JSON.stringify({...JSON.parse(OLD.fields), ...STYLE}, null, 2) + "\n"
};
const NEW_FILLED = {
  ...NEW,
  css: "#wrap { border: 2px solid {{ color }}; color: {{color}}; }\n#wrap .name { font-weight: 700; letter-spacing: 1px; font-size: {{size}}px; }\n",
  js: "window.addEventListener('onWidgetLoad', () => { start({{speed}}, `${color}`); });\n",
  fields: JSON.stringify({...JSON.parse(NEW.fields), ...STYLE}, null, 2) + "\n"
};
// A change next to a placeholder only: once filled, the new CSS fits both commits.
const OLD_UNIT = {...OLD, css: "#wrap { font-size: {{size}}; }\n"};
const NEW_UNIT = {...OLD, css: "#wrap { font-size: {{size}}px; }\n"};

let browser;
let root;
let plan;
let filled;
let unit;

/** The plan from `first` to `second`, committed in a new widget repository named `name`. */
async function planOf(name, first, second) {
  const repo = join(root, name);
  await mkdir(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]).toString().trim();
  git("init", "-q");
  const commit = async (code) => {
    for (const tab of Object.keys(FILES)) await writeFile(join(repo, FILES[tab]), code[tab]);
    git("add", "-A");
    git("commit", "-q", "-m", "widget");
    return git("rev-parse", "HEAD");
  };
  const from = await commit(first);
  await commit(second);
  return makePlan({repo, from, out: join(root, `${name}-upload`)});
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "sws-se-editor-"));
  plan = await planOf("widget", OLD, NEW);
  filled = await planOf("filled", OLD_FILLED, NEW_FILLED);
  unit = await planOf("unit", OLD_UNIT, NEW_UNIT);
  const detection = await detectBrowser();
  if (detection.executablePath) ({browser} = await launchStudioBrowser({browserPath: detection.executablePath}));
});

after(async () => {
  if (browser) await closeStudioBrowser(browser);
  if (root) await rm(root, {recursive: true, force: true});
});

const widget = (name, code = OLD, fieldData = {speed: 3}) => ({name, ...code, fieldData});

/** The fixture editor at `url` with these widgets, the page scripts pasted, and every request it made. */
async function editor(t, widgets, {url = EDITOR, update = true, using = plan, ui} = {}) {
  const session = await fixture(t, widgets, {url, ui});
  if (!session) return undefined;
  const pasted = await session.call(READ);
  if (pasted.ok && update) {
    if (using) assert.equal((await session.call(`seEditor.use(${JSON.stringify(using)})`)).ok, true);
    assert.equal((await session.call(UPDATE)).ok, true);
  }
  return {...session, pasted};
}

/**
 * The fixture editor at `url` with these widgets, nothing pasted yet, served with these response headers. `ui` is the
 * fixture's code editor markup: "react" loads the page at `?ui=react`, the React dialog of StreamElements' 2026-11-11
 * redesign; "new" loads it at `?ui=new`, that dialog and the layer panel of the redesign, whose Settings section starts
 * closed; "collapsible" loads it at `?ui=collapsible`, the build of that panel seen on 2026-11-30, where a closed
 * section's content is out of the page; without it the page is the AngularJS Material editor.
 */
async function fixture(t, widgets, {url = EDITOR, headers = {}, ui, options} = {}) {
  if (!browser) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return undefined;
  }
  const context = await createIsolatedContext({browser, allowedOrigins: [], viewport: {width: 1280, height: 800}});
  t.after(() => context.close());
  const page = await context.newPage();
  const requests = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.route((target) => `${target.origin}${target.pathname}` === url, (route) => route.fulfill({status: 200, contentType: "text/html", headers, body: FIXTURE}));
  await page.addInitScript((list) => { window.__FIXTURE_WIDGETS = list; }, widgets);
  // Timings for every load of the tab (the fixture's header lists them).
  if (options) await page.addInitScript((given) => { window.__FIXTURE_OPTIONS = given; }, options);
  await page.goto(ui ? `${url}?ui=${ui}` : url);
  const call = async (expression) => JSON.parse(await page.evaluate(expression));
  return {page, call, requests, state: () => page.evaluate(() => {
    const {widgets: list, ...counts} = window.__fixture;
    return {...counts, widgets: list.map(({name, html, css, js, fields, fieldData}) => ({name, html, css, js, fields, fieldData}))};
  })};
}

async function upload(session, paths = plan.upload) {
  assert.deepEqual(await session.call("seEditor.attach()"), {ok: true, label: "se-editor-update files", files: Object.values(FILES)});
  await session.page.getByLabel("se-editor-update files").setInputFiles(paths);
  return session.call("seEditor.files()");
}

const codeOf = (state, name) => {
  const {html, css, js, fields} = state.widgets.find((entry) => entry.name === name);
  return {html, css, js, fields: JSON.stringify(JSON.parse(fields))};
};
const normalized = (code) => ({...code, fields: JSON.stringify(JSON.parse(code.fields))});
const count = (counts) => ({NEW: 0, OLD: 0, UNVERIFIABLE: 0, OTHER: 0, UNREADABLE: 0, ...counts});

test("the read-only half refuses any page that is not a StreamElements overlay editor, the Studio's among them", {timeout: chromeTimeout(60_000)}, async (t) => {
  for (const url of ["http://127.0.0.1:4310/overlay/0123456789abcdef01234567/editor", "https://streamelements.com/dashboard/overlays"]) {
    const session = await editor(t, [widget("minimal")], {url, update: false});
    if (!session) return;
    assert.deepEqual(session.pasted, {ok: false, error: "This page is not a StreamElements overlay editor. Nothing was defined."});
    assert.equal(await session.page.evaluate(() => typeof seEditor), "undefined");
    assert.match((await session.call(UPDATE)).error, /Load se-editor-read\.js in this tab first/);
  }
});

test("run moves every widget to the new commit, keeps DATA, never saves, and the canvas shows each one", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal"), widget("halloween", OLD, {speed: 9, theme: "dark"})]);
  if (!session) return;
  assert.deepEqual(await session.call("seEditor.layers()"), {ok: true, layers: ["minimal", "halloween"]});
  const before = await session.call("seEditor.canvas()");
  assert.deepEqual({ok: before.ok, js: before.js, css: before.css}, {ok: false, js: count({OLD: 2}), css: count({OLD: 2})});
  assert.match((await session.call("seEditor.run(['minimal'])")).error, /Load the new files first/);

  assert.deepEqual(await upload(session), {ok: true, files: {"index.html": "ok", "style.css": "ok", "script.js": "ok", "fields.json": "ok"}});
  assert.equal(await session.page.locator("#se-editor-update-files").count(), 0, "the file input leaves once the files are read");
  const result = await session.call("seEditor.run(['minimal', 'halloween'])");
  const written = {html: "written", css: "written", js: "written", fields: "written"};
  assert.deepEqual(result, {
    ok: true,
    widgets: [{name: "minimal", ok: true, tabs: written}, {name: "halloween", ok: true, tabs: written}],
    canvas: {widgets: 2, js: count({NEW: 2}), css: count({NEW: 2})},
    left: 0
  });
  const state = await session.state();
  for (const name of ["minimal", "halloween"]) assert.deepEqual(codeOf(state, name), normalized(NEW), `${name} has the new code`);
  assert.deepEqual(state.widgets.map(({fieldData}) => fieldData), [{speed: 3}, {speed: 9, theme: "dark"}], "DATA is never written");
  assert.deepEqual({saves: state.saves, opens: state.opens, dones: state.dones, writes: state.writes}, {saves: 0, opens: 2, dones: 2, writes: 8});
  assert.equal((await session.call("seEditor.canvas()")).ok, true);

  // The new FIELDS labels, in the panel of the widget Done left selected.
  const labels = await session.call("seEditor.labels()");
  assert.equal(labels.ok, false);
  assert.equal(labels.panel.overflow, false);
  assert.deepEqual(labels.labels.map(({text, status}) => ({text, status})), [
    {text: "Results command (empty = off)", status: "whole"},
    {text: LONG, status: "cut"}
  ]);
  assert.deepEqual(session.requests.filter((url) => !url.startsWith("blob:")), [EDITOR], "nothing but the editor page was requested");
});

test("a widget with code from neither commit stops the run with none of its tabs written", {timeout: chromeTimeout(60_000)}, async (t) => {
  const edited = {...OLD, js: "window.addEventListener('onWidgetLoad', () => { mine(); });\n"};
  const session = await editor(t, [widget("minimal"), widget("halloween", edited), widget("Paste")]);
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  const result = await session.call("seEditor.run(['minimal', 'halloween', 'Paste'])");
  assert.equal(result.ok, false);
  assert.deepEqual(result.widgets.map(({name, ok}) => ({name, ok})), [{name: "minimal", ok: true}, {name: "halloween", ok: false}]);
  assert.equal(result.left, 2, "halloween's CSS and all of Paste are still the old commit's");
  const stopped = result.widgets[1];
  assert.match(stopped.error, /^Unexpected code in js: nothing was written\. The code editor is still open\.$/);
  assert.deepEqual(Object.fromEntries(Object.entries(stopped.tabs).map(([tab, value]) => [tab, value.split(" ")[0]])), {html: "OLD", css: "OLD", js: "OTHER", fields: "OLD"});
  const state = await session.state();
  assert.equal(state.writes, 4, "only the first widget's four tabs were written");
  assert.deepEqual(codeOf(state, "halloween"), normalized(edited));
  assert.deepEqual(codeOf(state, "Paste"), normalized(OLD), "the run stops at the first widget it cannot write");
  assert.equal(await session.page.locator("md-dialog.code-editor-dialog").count(), 1, "the editor stays open to look at");
  assert.match((await session.call("seEditor.open('Paste')")).error, /A code editor is already open/);
});

test("a widget already on the new commit, or half way there, gets only its old tabs", {timeout: chromeTimeout(60_000)}, async (t) => {
  const half = {...OLD, html: NEW.html, fields: NEW.fields};
  const session = await editor(t, [widget("minimal", NEW), widget("halloween", half)]);
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  const result = await session.call("seEditor.run(['minimal', 'halloween'])");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.left, 0);
  assert.deepEqual(result.widgets.map(({tabs}) => tabs), [
    {html: "already new", css: "already new", js: "already new", fields: "already new"},
    {html: "already new", css: "written", js: "written", fields: "already new"}
  ]);
  const state = await session.state();
  assert.equal(state.writes, 2);
  for (const name of ["minimal", "halloween"]) assert.deepEqual(codeOf(state, name), normalized(NEW));
});

test("files that are not the plan's new commit are refused, and nothing runs without them", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal")]);
  if (!session) return;
  const wrong = join(root, "wrong");
  await mkdir(wrong, {recursive: true});
  const paths = plan.upload.slice(0, 3);
  await writeFile(join(wrong, "script.js"), OLD.js);
  paths[2] = join(wrong, "script.js");
  const checked = await upload(session, paths);
  assert.equal(checked.ok, false);
  assert.match(checked.files["script.js"], /^MISMATCH [0-9a-f]{12}$/);
  assert.equal(checked.files["fields.json"], "missing");
  assert.match((await session.call("seEditor.run(['minimal'])")).error, /Load the new files first/);
  assert.equal((await session.state()).opens, 0);
});

test("a missing tab button identifies the refused tab without writing", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal")]);
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  assert.equal((await session.call("seEditor.open('minimal')")).ok, true);
  await session.page.evaluate(() => document.querySelector('.md-nav-item[name="css"]').remove());
  const applied = await session.call("seEditor.apply()");
  assert.equal(applied.ok, false);
  assert.deepEqual(applied.refusedTabs, ["css"]);
  assert.equal((await session.state()).writes, 0);
});

test("a tab the editor changes as it is written puts every written tab back", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal")]);
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  await session.page.evaluate(() => { window.__fixture.mangle = "js"; });
  const result = await session.call("seEditor.run(['minimal'])");
  assert.equal(result.ok, false);
  assert.match(result.widgets[0].error, /^The editor changed the js code as it was written \([0-9a-f]{12}\): the tabs written were put back\. The code editor is still open\.$/);
  assert.deepEqual(result.widgets[0].refusedTabs, ["js"]);
  assert.deepEqual(result.widgets[0].restored, {js: "restored", css: "restored", html: "restored"});
  const models = await session.page.evaluate(() => Object.fromEntries(monaco.editor.getModels().map((model) => [model.tab, model.getValue()])));
  assert.deepEqual({html: models.html, css: models.css, js: models.js}, {html: OLD.html, css: OLD.css, js: OLD.js});
  assert.equal((await session.state()).dones, 0);
});

test("a widget whose canvas never shows the new code after Done stops the run", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal"), widget("halloween")]);
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  await session.page.evaluate(() => { window.__fixture.frozen = true; });
  const result = await session.call("seEditor.run(['minimal', 'halloween'])");
  assert.equal(result.ok, false);
  assert.deepEqual(result.widgets.map(({name, ok}) => ({name, ok})), [{name: "minimal", ok: false}]);
  assert.equal(result.widgets[0].error, "No more widgets in the canvas show the new js and css after Done: the code may not have reached the widget.");
  assert.equal(result.left, 2);
});

test("nothing runs while the editor tab is in the background", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal")]);
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  await session.page.evaluate(() => Object.defineProperty(document, "visibilityState", {get: () => "hidden"}));
  for (const call of ["seEditor.run(['minimal'])", "seEditor.open('minimal')", "seEditor.apply()"]) {
    assert.match((await session.call(call)).error, /in the background/);
  }
  assert.deepEqual(await session.state().then(({selections, opens}) => ({selections, opens})), {selections: 0, opens: 0});
});

test("the canvas tells the commits apart by the code around the {{field}} placeholders it shows filled", {timeout: chromeTimeout(60_000)}, async (t) => {
  // A field value that repeats the start of the code after its placeholder, then differs.
  const injected = "blue; }\n#wrap .name { font-weight: 777";
  const edited = {...OLD_FILLED, css: `${OLD_FILLED.css}.mine { margin: 0; }\n`};
  const session = await editor(t, [
    widget("old", OLD_FILLED, {color: "red", size: 24}),
    widget("new", NEW_FILLED, {color: "#ff7518", size: 30, speed: 9}),
    widget("injected", OLD_FILLED, {color: injected, size: 18}),
    widget("edited", edited, {color: "red", size: 24})
  ], {update: false});
  if (!session) return;
  const broken = {...filled, tabs: {...filled.tabs, css: {...filled.tabs.css, templates: {old: [{head: "#", length: -1, sha256: filled.tabs.css.old}, filled.tabs.css.templates.old[1]]}}}};
  assert.match((await session.call(`seEditor.use(${JSON.stringify(broken)})`)).error, /The plan's css templates need two or more pieces/);
  assert.deepEqual((await session.call(`seEditor.use(${JSON.stringify(filled)})`)).placeholders, ["js", "css"]);
  const frames = await session.page.evaluate(async () => Promise.all([...document.querySelectorAll("iframe")].map(async (frame) => (await fetch(frame.src)).text())));
  assert.ok(frames.every((text) => !text.includes("{{")), "the canvas shows every placeholder filled");
  const canvas = await session.call("seEditor.canvas()");
  assert.deepEqual(canvas.each, [{js: "OLD", css: "OLD"}, {js: "NEW", css: "NEW"}, {js: "OLD", css: "OLD"}, {js: "OLD", css: "OTHER"}]);
  assert.deepEqual(session.requests.filter((url) => !url.startsWith("blob:")), [EDITOR]);
});

test("an overlay whose CSS has {{field}} placeholders moves in one run, one Save, and a reload the canvas confirms", {timeout: chromeTimeout(60_000)}, async (t) => {
  const data = [{color: "red", size: 24, speed: 3}, {color: "#ff7518", size: 30, speed: 9, theme: "dark"}];
  const session = await editor(t, [widget("minimal", OLD_FILLED, data[0]), widget("halloween", OLD_FILLED, data[1])], {using: filled});
  if (!session) return;
  const before = await session.call("seEditor.canvas()");
  assert.deepEqual({js: before.js, css: before.css}, {js: count({OLD: 2}), css: count({OLD: 2})});
  assert.equal((await upload(session, filled.upload)).ok, true);
  const result = await session.call("seEditor.run(['minimal', 'halloween'])");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual({canvas: result.canvas, left: result.left}, {canvas: {widgets: 2, js: count({NEW: 2}), css: count({NEW: 2})}, left: 0});
  assert.equal((await session.state()).saves, 0, "the page scripts never save");

  await session.page.click("#save");
  assert.equal((await session.state()).saves, 1);
  await session.page.reload();
  assert.equal((await session.call(READ)).ok, true);
  assert.equal((await session.call(`seEditor.use(${JSON.stringify(filled)})`)).ok, true);
  const after = await session.call("seEditor.canvas()");
  assert.deepEqual({ok: after.ok, js: after.js, css: after.css}, {ok: true, js: count({NEW: 2}), css: count({NEW: 2})});
  const state = await session.state();
  for (const name of ["minimal", "halloween"]) assert.deepEqual(codeOf(state, name), normalized(NEW_FILLED), `${name} saved the new code`);
  assert.deepEqual(state.widgets.map(({fieldData}) => fieldData), data, "DATA is never written");
  assert.ok(session.requests.every((url) => url.startsWith("blob:") || url === EDITOR), "nothing but the editor page was requested");
});

test("code that fits both commits once its placeholders are filled reads UNVERIFIABLE, and run takes it as shown", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal", OLD_UNIT, {size: 24})], {using: unit});
  if (!session) return;
  assert.deepEqual((await session.call("seEditor.canvas()")).css, count({OLD: 1}));
  assert.equal((await upload(session, unit.upload)).ok, true);
  const result = await session.call("seEditor.run(['minimal'])");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.widgets[0].tabs, {html: "already new", css: "written", js: "already new", fields: "already new"});
  assert.deepEqual({css: result.canvas.css, left: result.left}, {css: count({UNVERIFIABLE: 1}), left: 0});
  assert.equal((await session.call("seEditor.canvas()")).ok, false, "the canvas cannot confirm it");
});

// The flows that reach the code editor, once on each markup of it: the AngularJS Material dialog and the React dialog
// StreamElements switched to (seen 2026-11-11). The fixture's React dialog stays in the page, hidden, after Done (the
// real one left the page), so that the visibility guard of dialog() has something to refuse.
const SHOWN = {angular: "md-dialog.code-editor-dialog", react: "[role=\"dialog\"].bg-popover:visible", new: "[role=\"dialog\"].bg-popover:visible", collapsible: "[role=\"dialog\"].bg-popover:visible"};
const IN_PAGE = {angular: "md-dialog.code-editor-dialog", react: "[role=\"dialog\"].bg-popover", new: "[role=\"dialog\"].bg-popover", collapsible: "[role=\"dialog\"].bg-popover"};
const UIS = {angular: undefined, react: "react", new: "new", collapsible: "collapsible"};
// The header clicks of two calls: the redesign opens Settings once and leaves it open; its 2026-11-30 build takes the
// layer list out of the page while Settings is open, so the second call opens Layers to pick its layer, then Settings.
const SECTIONS = {angular: 0, react: 0, new: 1, collapsible: 3};
const NO_EDITOR = {ok: false, error: "No code editor is open."};

for (const [ui, markup] of Object.entries(UIS)) {
  test(`${ui} editor: open, scan, apply, and done move one widget, and the closed dialog is not an open editor`, {timeout: chromeTimeout(60_000)}, async (t) => {
    const session = await editor(t, [widget("minimal"), widget("halloween")], {ui: markup});
    if (!session) return;
    assert.equal((await upload(session)).ok, true);
    assert.deepEqual(await session.call("seEditor.scan()"), NO_EDITOR);
    assert.deepEqual(await session.call("seEditor.done()"), NO_EDITOR);

    assert.deepEqual(await session.call("seEditor.open('minimal')"), {ok: true});
    assert.equal(await session.page.locator(SHOWN[ui]).count(), 1);
    const scanned = await session.call("seEditor.scan()");
    assert.equal(scanned.ok, true, "every tab holds one of the two commits' code");
    assert.deepEqual(Object.values(scanned.tabs).map((value) => value.split(" ")[0]), ["OLD", "OLD", "OLD", "OLD"]);
    const applied = await session.call("seEditor.apply()");
    assert.deepEqual(applied, {ok: true, tabs: {html: "written", css: "written", js: "written", fields: "written"}});
    assert.deepEqual(await session.call("seEditor.done()"), {ok: true});
    assert.equal(await session.page.locator(SHOWN[ui]).count(), 0, "no code editor is on the screen after Done");
    assert.deepEqual(await session.call("seEditor.scan()"), NO_EDITOR, "a closed dialog is no open editor");
    assert.deepEqual(await session.call("seEditor.done()"), NO_EDITOR);

    // The next editor opens at once, and what it shows is what Done kept.
    assert.deepEqual(await session.call("seEditor.open('minimal')"), {ok: true});
    assert.equal(await session.page.locator(SHOWN[ui]).count(), 1, "one code editor is on the screen again");
    const again = await session.call("seEditor.scan()");
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.deepEqual(Object.values(again.tabs).map((value) => value.split(" ")[0]), ["NEW", "NEW", "NEW", "NEW"]);
    assert.deepEqual(await session.call("seEditor.done()"), {ok: true});

    const state = await session.state();
    assert.deepEqual(codeOf(state, "minimal"), normalized(NEW));
    assert.deepEqual(codeOf(state, "halloween"), normalized(OLD), "the other widget is untouched");
    assert.deepEqual({saves: state.saves, opens: state.opens, dones: state.dones, writes: state.writes}, {saves: 0, opens: 2, dones: 2, writes: 4});
    assert.equal(await session.page.locator(IN_PAGE[ui]).count(), ui === "angular" ? 0 : 2, "the fixture's React dialog stays in the page, hidden; the AngularJS one leaves");
    assert.equal(state.sections, SECTIONS[ui], "the first call opened the closed Settings section; the 2026-11-30 build's second opened Layers, then Settings again");
  });

  test(`${ui} editor: run moves every widget, never saves, and the canvas shows each one`, {timeout: chromeTimeout(60_000)}, async (t) => {
    const session = await editor(t, [widget("minimal"), widget("halloween", OLD, {speed: 9, theme: "dark"})], {ui: markup});
    if (!session) return;
    assert.equal((await upload(session)).ok, true);
    const result = await session.call("seEditor.run(['minimal', 'halloween'])");
    const written = {html: "written", css: "written", js: "written", fields: "written"};
    assert.deepEqual(result, {
      ok: true,
      widgets: [{name: "minimal", ok: true, tabs: written}, {name: "halloween", ok: true, tabs: written}],
      canvas: {widgets: 2, js: count({NEW: 2}), css: count({NEW: 2})},
      left: 0
    });
    const state = await session.state();
    for (const name of ["minimal", "halloween"]) assert.deepEqual(codeOf(state, name), normalized(NEW), `${name} has the new code`);
    assert.deepEqual(state.widgets.map(({fieldData}) => fieldData), [{speed: 3}, {speed: 9, theme: "dark"}], "DATA is never written");
    assert.deepEqual({saves: state.saves, opens: state.opens, dones: state.dones, writes: state.writes}, {saves: 0, opens: 2, dones: 2, writes: 8});
    assert.equal(state.sections, SECTIONS[ui], "the run opened the closed Settings section; in the 2026-11-30 build, Layers to pick the second widget, then Settings again");
    assert.equal(await session.page.locator(SHOWN[ui]).count(), 0);
    assert.equal((await session.call("seEditor.canvas()")).ok, true);
    assert.deepEqual(session.requests.filter((url) => !url.startsWith("blob:")), [markup ? `${EDITOR}?ui=${markup}` : EDITOR]);
  });

  test(`${ui} editor: a widget with code from neither commit writes nothing and leaves the editor open`, {timeout: chromeTimeout(60_000)}, async (t) => {
    const edited = {...OLD, js: "window.addEventListener('onWidgetLoad', () => { mine(); });\n"};
    const session = await editor(t, [widget("halloween", edited), widget("Paste")], {ui: markup});
    if (!session) return;
    assert.equal((await upload(session)).ok, true);
    assert.deepEqual(await session.call("seEditor.open('halloween')"), {ok: true});
    const scanned = await session.call("seEditor.scan()");
    assert.equal(scanned.ok, false);
    assert.deepEqual(Object.fromEntries(Object.entries(scanned.tabs).map(([tab, value]) => [tab, value.split(" ")[0]])), {html: "OLD", css: "OLD", js: "OTHER", fields: "OLD"});
    const applied = await session.call("seEditor.apply()");
    assert.equal(applied.ok, false);
    assert.deepEqual(applied.refusedTabs, ["js"]);
    assert.match(applied.error, /^Unexpected code in js: nothing was written\.$/);
    assert.equal((await session.state()).writes, 0);
    assert.equal(await session.page.locator(SHOWN[ui]).count(), 1, "the editor stays open to look at");
    assert.match((await session.call("seEditor.open('Paste')")).error, /A code editor is already open/);
    assert.deepEqual(await session.call("seEditor.done()"), {ok: true});
    assert.equal(await session.page.locator(SHOWN[ui]).count(), 0);
    assert.deepEqual(codeOf(await session.state(), "halloween"), normalized(edited), "Done kept the code as it was");
  });
}

// A widget's field panel, with each kind of field, for setField and readField. They need no plan.
const ITEMS = "Items (comma-separated)";
const FORM = {
  ...OLD,
  fields: JSON.stringify({
    items: {type: "text", label: ITEMS, value: ""},
    notes: {type: "text", mode: "textarea", label: "Notes", value: "first"},
    delay: {type: "number", label: "Delay", value: 5, max: 10},
    bits: {type: "number", label: "Bits", value: 100},
    speed: {type: "slider", label: "Speed", value: 1},
    link: {type: "url", label: "Link", value: "https://example.com/"},
    fixed: {type: "search", label: "Fixed", value: "kept", readonly: true},
    tint: {type: "colorpicker", label: "Tint", value: "#ff0000"},
    theme: {type: "dropdown", label: "Theme", value: "dark"},
    loop: {type: "checkbox", label: "Loop", value: true},
    secret: {type: "password", label: "Secret", value: "hunter2"},
    mystery: {type: "text", label: "Mystery items", value: "$10, $20", group: "Mystery slices"},
    twinA: {type: "text", label: "Twin", value: "a", group: "One"},
    twinB: {type: "text", label: "Twin", value: "b", group: "Two"}
  }, null, 2) + "\n"
};
const formEditor = (t, widgets) => editor(t, widgets, {using: null});
const fieldDataOf = async (session) => (await session.state()).widgets.map(({fieldData}) => fieldData);

test("setField writes a field by its label and returns the old value, without Save or opening a group", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {items: "a, b", speed: 3})]);
  if (!session) return;
  assert.deepEqual(await session.call(`seEditor.readField(${JSON.stringify(ITEMS)})`), {ok: true, layer: "minimal", label: ITEMS, value: "a, b"});
  assert.deepEqual(await fieldDataOf(session), [{items: "a, b", speed: 3}], "reading changes nothing");

  assert.deepEqual(await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, "x, y", "minimal")`), {ok: true, layer: "minimal", label: ITEMS, old: "a, b", value: "x, y"});
  assert.deepEqual(await session.call("seEditor.setField('Notes', 'second')"), {ok: true, layer: "minimal", label: "Notes", old: "first", value: "second"});
  assert.deepEqual(await session.call("seEditor.setField('Delay', 7)"), {ok: true, layer: "minimal", label: "Delay", old: "5", value: "7"});
  // A number field shows its value grouped.
  assert.deepEqual(await session.call("seEditor.setField('Bits', 1500)"), {ok: true, layer: "minimal", label: "Bits", old: "100", value: "1,500"});
  assert.deepEqual(await session.call("seEditor.setField('Speed', 9)"), {ok: true, layer: "minimal", label: "Speed", old: "3", value: "9"});
  assert.deepEqual(await session.call("seEditor.setField('Link', 'https://example.com/new')"), {ok: true, layer: "minimal", label: "Link", old: "https://example.com/", value: "https://example.com/new"});
  // A closed group keeps its input in the page, and stays closed: a group left open is saved with the overlay.
  assert.deepEqual(await session.call("seEditor.setField('Mystery items', '$10[$5 FEE], $20')"), {ok: true, layer: "minimal", label: "Mystery items", old: "$10, $20", value: "$10[$5 FEE], $20"});
  assert.equal(await session.page.locator(".custom-fields__toggle", {hasText: "Mystery slices"}).getAttribute("aria-expanded"), "false");

  const written = {items: "x, y", speed: 9, notes: "second", delay: 7, bits: 1500, link: "https://example.com/new", mystery: "$10[$5 FEE], $20"};
  assert.deepEqual(await fieldDataOf(session), [written], "each value reached the widget's data");
  const state = await session.state();
  assert.deepEqual({saves: state.saves, toggles: state.toggles, selections: state.selections, renames: state.renames, decoyReads: state.decoyReads}, {saves: 0, toggles: 0, selections: 1, renames: 0, decoyReads: 0});

  await session.page.click("#save");
  await session.page.reload();
  assert.equal((await session.call(READ)).ok, true);
  assert.equal((await session.call(UPDATE)).ok, true);
  assert.equal(JSON.parse(await session.page.evaluate(`seEditor.readField('Mystery items')`)).value, "$10[$5 FEE], $20", "what was saved reads back after the reload");
});

test("an unknown label changes nothing and says so", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {items: "a, b"})]);
  if (!session) return;
  for (const label of ["Nope", "Items", ITEMS.slice(1)]) {
    for (const call of [`seEditor.readField(${JSON.stringify(label)})`, `seEditor.setField(${JSON.stringify(label)}, 'x')`]) {
      const result = await session.call(call);
      assert.equal(result.ok, false);
      assert.match(result.error, new RegExp(`^No field of "minimal" is labelled "${label.replace(/[()]/g, "\\$&")}": nothing was read or written`));
    }
  }
  assert.deepEqual(await fieldDataOf(session), [{items: "a, b"}]);
  assert.match((await session.call("seEditor.readField('')")).error, /Pass the field's label/);
});

test("neither call reads or writes an input outside the widget's fields, the overlay's link above all", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {items: "a, b"})]);
  if (!session) return;
  for (const label of ["Overlay url", "Custom widget name", "Outside the form"]) {
    for (const call of [`seEditor.readField(${JSON.stringify(label)})`, `seEditor.setField(${JSON.stringify(label)}, 'x')`]) {
      const text = await session.page.evaluate(call);
      assert.doesNotMatch(text, /FIXTUREKEY|FIXTUREOUTSIDE/);
      assert.match(JSON.parse(text).error, new RegExp(`^No field of "minimal" is labelled "${label}"`));
    }
  }
  assert.equal((await session.state()).decoyReads, 0, "no decoy's value was read, even to be dropped");
  assert.equal(await session.page.evaluate(() => document.getElementById("overlay-url").value.endsWith("FIXTUREKEY")), true, "and the link is as it was");
});

test("a value holding an overlay's link answers with its key hidden, and stays as it is in the field", {timeout: chromeTimeout(60_000)}, async (t) => {
  const link = "https://streamelements.com/overlay/0123456789abcdef01234567/FIXTUREKEY2";
  const masked = "https://streamelements.com/overlay/<id>/<key>";
  const session = await formEditor(t, [widget("minimal", FORM, {notes: link})]);
  if (!session) return;
  const read = await session.page.evaluate("seEditor.readField('Notes')");
  assert.doesNotMatch(read, /FIXTUREKEY2/);
  assert.equal(JSON.parse(read).value, masked);
  assert.equal(await session.page.evaluate(() => document.querySelector("textarea").value), link, "reading leaves it alone");
  const written = await session.page.evaluate(`seEditor.setField('Notes', ${JSON.stringify(`${link}/more`)})`);
  assert.doesNotMatch(written, /FIXTUREKEY2/);
  assert.deepEqual(JSON.parse(written), {ok: true, layer: "minimal", label: "Notes", old: masked, value: masked});
  assert.deepEqual(await fieldDataOf(session), [{notes: `${link}/more`}], "the field keeps the value it was given");
});

test("a field that is not one text or number input, or two fields with one label, are refused", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {theme: "dark"})]);
  if (!session) return;
  for (const label of ["Tint", "Theme", "Loop", "Secret", "Fixed"]) {
    for (const call of [`seEditor.readField('${label}')`, `seEditor.setField('${label}', 'x')`]) {
      const text = await session.page.evaluate(call);
      assert.doesNotMatch(text, /hunter2|"kept"|"dark"/);
      assert.match(JSON.parse(text).error, new RegExp(`^The field "${label}" of "minimal" is not one text or number input`));
    }
  }
  assert.match((await session.call("seEditor.setField('Twin', 'x')")).error, /^2 fields of "minimal" are labelled "Twin": nothing was read or written\.$/);
  assert.match((await session.call("seEditor.readField('Twin')")).error, /^2 fields of "minimal" are labelled "Twin"/);
  assert.deepEqual(await fieldDataOf(session), [{theme: "dark"}]);
});

test("a call names its layer, and writes that layer's field, never the one still on the page", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [
    widget("minimal", FORM, {items: "one"}),
    widget("halloween", FORM, {items: "two"}),
    widget("twin", FORM, {}),
    widget("twin", FORM, {}),
    {name: "image", plain: true, ...OLD, fieldData: {}}
  ]);
  if (!session) return;
  assert.match((await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, 'x')`)).error, /^Name the layer, one of: minimal, halloween, twin, twin, image\.$/);
  assert.match((await session.call("seEditor.readField('Notes', 'nobody')")).error, /^No layer is named "nobody"\.$/);
  assert.match((await session.call("seEditor.readField('Notes', 'twin')")).error, /^2 layers are named "twin"/);
  assert.equal((await session.state()).selections, 0, "no layer was clicked yet");

  assert.equal((await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, 'A', 'minimal')`)).old, "one");
  // The panel on the page is still minimal's for a moment after halloween is selected.
  assert.deepEqual(await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, 'B', 'halloween')`), {ok: true, layer: "halloween", label: ITEMS, old: "two", value: "B"});
  assert.deepEqual((await fieldDataOf(session)).slice(0, 2), [{items: "A"}, {items: "B"}]);
  // The list marks a layer only after its fields show: right after a switch, two calls on the layer it still names.
  for (const call of [1, 2]) {
    assert.deepEqual(await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'minimal')`), {ok: true, layer: "minimal", label: ITEMS, value: "A"}, `call ${call}`);
  }
  assert.deepEqual(await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'halloween')`), {ok: true, layer: "halloween", label: ITEMS, value: "B"});
  // Two layers marked (a group's selection) are not this layer's panel.
  await session.page.evaluate(() => document.querySelectorAll(".widget-layers-list-item").forEach((row) => row.classList.add("selected")));
  assert.equal((await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'minimal')`)).value, "A");

  assert.match((await session.call("seEditor.readField('Notes', 'image')")).error, /^"image" shows no field panel/);
  assert.match((await session.call("seEditor.readField('Notes', 'image')")).error, /^"image" shows no field panel/, "selected already, it says the same");
  const state = await session.state();
  assert.deepEqual({selections: state.selections, renames: state.renames}, {selections: 6, renames: 0});
});

test("a click the layer list never marks stops the call, with nothing written to the layer on the page", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {items: "one"}), widget("halloween", FORM, {items: "two"})]);
  if (!session) return;
  assert.equal((await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'minimal')`)).value, "one");
  await session.page.evaluate(() => { window.__fixture.unmarked = true; });
  assert.match((await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, 'x', 'halloween')`)).error, /^"halloween" shows no field panel/);
  assert.deepEqual(await fieldDataOf(session), [{items: "one"}, {items: "two"}]);
});

test("a value the editor does not keep is put back, and says so when it cannot be", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {delay: 5}), widget("over", FORM, {delay: 50})]);
  if (!session) return;
  assert.deepEqual(await session.call("seEditor.setField('Delay', 99, 'minimal')"), {
    ok: false, layer: "minimal", label: "Delay", old: "5", shown: "10", restored: true,
    error: 'The editor showed "10" for "99": the old value was put back.'
  });
  // Already above its max: putting it back clamps it again.
  const over = await session.call("seEditor.setField('Delay', 99, 'over')");
  assert.deepEqual({old: over.old, shown: over.shown, restored: over.restored}, {old: "50", shown: "10", restored: false});
  assert.equal(over.error, 'The editor showed "10" for "99": the old value did not come back: do not Save.');
  assert.deepEqual((await fieldDataOf(session)).map(({delay}) => delay), [5, 10]);
  // Only a number field's grouping is forgiven: this one lost the spaces the browser strips from a URL.
  const url = await session.call("seEditor.setField('Link', ' https://example.com/new ', 'minimal')");
  assert.deepEqual({ok: url.ok, old: url.old, shown: url.shown, restored: url.restored}, {ok: false, old: "https://example.com/", shown: "https://example.com/new", restored: true});
  assert.equal((await fieldDataOf(session))[0].link, "https://example.com/");
  assert.equal((await session.state()).saves, 0);
});

test("setField refuses a value that is not a string or a number, and neither runs in the background", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await formEditor(t, [widget("minimal", FORM, {items: "a"})]);
  if (!session) return;
  for (const value of ["undefined", "{a: 1}", "NaN", "null"]) {
    assert.match((await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, ${value})`)).error, /^Pass the value as a string or a number\.$/);
  }
  assert.equal((await session.state()).selections, 0);
  await session.page.evaluate(() => Object.defineProperty(document, "visibilityState", {get: () => "hidden"}));
  for (const call of [`seEditor.readField(${JSON.stringify(ITEMS)})`, `seEditor.setField(${JSON.stringify(ITEMS)}, 'x')`]) {
    assert.match((await session.call(call)).error, /in the background/);
  }
  assert.equal((await session.state()).selections, 0);
  assert.deepEqual(await fieldDataOf(session), [{items: "a"}]);
});

// The editor since StreamElements' redesign of 2026-11 (`?ui=new`): the layer panel opens one section at a time and
// loads with the layer list open, so a layer's Settings section, with its Open Editor button and its fields, starts
// closed. Which section is open lives in the tab, never in the overlay.
const SETTINGS_HEADER = "[data-editor-action=\"Settings toggle expand state\"]";
const settingsExpanded = async (session) => (await session.page.getAttribute(SETTINGS_HEADER, "class")).split(/\s+/).includes("se-widget-details-v3__header__expanded");
const NOT_CUSTOM = /may not be a custom widget/;
const NEW_FORM = {...FORM, fields: JSON.stringify({...JSON.parse(FORM.fields), hide: {type: "number", label: LONG, value: 0}}, null, 2) + "\n"};
const newFormEditor = (t, widgets) => editor(t, widgets, {using: null, ui: "new"});

test("new editor: setField and readField open the closed Settings section, write by label, and leave the groups as they were", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await newFormEditor(t, [widget("minimal", FORM, {items: "a, b", speed: 3, theme: "dark"})]);
  if (!session) return;
  assert.equal(await settingsExpanded(session), false, "the layer list is open at the load, so Settings is closed");
  const answers = [];
  const call = async (expression) => {
    const text = await session.page.evaluate(expression);
    answers.push(text);
    return JSON.parse(text);
  };
  assert.deepEqual(await call(`seEditor.readField(${JSON.stringify(ITEMS)})`), {ok: true, layer: "minimal", label: ITEMS, value: "a, b"});
  assert.equal(await settingsExpanded(session), true, "the call opened Settings");
  assert.deepEqual(await call(`seEditor.setField(${JSON.stringify(ITEMS)}, "x, y", "minimal")`), {ok: true, layer: "minimal", label: ITEMS, old: "a, b", value: "x, y"});
  assert.deepEqual(await call("seEditor.setField('Notes', 'second')"), {ok: true, layer: "minimal", label: "Notes", old: "first", value: "second"});
  assert.deepEqual(await call("seEditor.setField('Delay', 7)"), {ok: true, layer: "minimal", label: "Delay", old: "5", value: "7"});
  assert.deepEqual(await call("seEditor.setField('Bits', 1500)"), {ok: true, layer: "minimal", label: "Bits", old: "100", value: "1,500"});
  // A slider is written through the number field next to it; a field outside Settings shares its label.
  assert.deepEqual(await call("seEditor.setField('Speed', 9)"), {ok: true, layer: "minimal", label: "Speed", old: "3", value: "9"});
  assert.deepEqual(await call("seEditor.readField('Speed')"), {ok: true, layer: "minimal", label: "Speed", value: "9"});
  assert.deepEqual(await call("seEditor.setField('Mystery items', '$10[$5 FEE], $20')"), {ok: true, layer: "minimal", label: "Mystery items", old: "$10, $20", value: "$10[$5 FEE], $20"});
  assert.equal(await session.page.locator("[data-slot=\"accordion-trigger\"]", {hasText: "Mystery slices"}).getAttribute("aria-expanded"), "false", "a closed group stays closed");
  for (const expression of ["seEditor.readField('Theme')", "seEditor.setField('Theme', 'x')"]) {
    const answer = await call(expression);
    assert.doesNotMatch(JSON.stringify(answer), /"dark"/);
    assert.match(answer.error, /^The field "Theme" of "minimal" is not one text or number input/, "a dropdown is refused");
  }
  for (const text of answers) assert.doesNotMatch(text, NOT_CUSTOM);

  const written = {items: "x, y", speed: 9, theme: "dark", notes: "second", delay: 7, bits: 1500, mystery: "$10[$5 FEE], $20"};
  assert.deepEqual(await fieldDataOf(session), [written], "each value reached the widget's data");
  const state = await session.state();
  assert.deepEqual({saves: state.saves, toggles: state.toggles, sections: state.sections, selections: state.selections, renames: state.renames, decoyReads: state.decoyReads},
    {saves: 0, toggles: 0, sections: 1, selections: 1, renames: 0, decoyReads: 0});
  assert.equal(await session.page.evaluate(() => document.getElementById("position-decoy").value), "FIXTUREPOSITION", "the field outside Settings is as it was");

  // The section is not saved with the overlay: after a Save and a reload Settings is closed again, and the call opens it.
  await session.page.click("#save");
  await session.page.reload();
  assert.equal((await session.call(READ)).ok, true);
  assert.equal((await session.call(UPDATE)).ok, true);
  assert.equal(await settingsExpanded(session), false);
  assert.equal(JSON.parse(await session.page.evaluate("seEditor.readField('Mystery items')")).value, "$10[$5 FEE], $20", "what was saved reads back after the reload");
  assert.equal(await settingsExpanded(session), true);
  assert.equal(await session.page.locator("[data-slot=\"accordion-trigger\"]", {hasText: "Mystery slices"}).getAttribute("aria-expanded"), "false");
});

test("new editor: with the Settings section already open, no call clicks its header", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal"), widget("halloween", OLD, {speed: 9})], {ui: "new"});
  if (!session) return;
  await session.page.click(SETTINGS_HEADER);
  assert.equal(await settingsExpanded(session), true);
  assert.equal((await upload(session)).ok, true);
  const result = await session.call("seEditor.run(['minimal', 'halloween'])");
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.left, 0);
  assert.deepEqual(await session.call("seEditor.readField('Speed', 'halloween')"), {ok: true, layer: "halloween", label: "Speed", value: "9"});
  assert.deepEqual(await session.call("seEditor.readField('Speed', 'minimal')"), {ok: true, layer: "minimal", label: "Speed", value: "3"});
  assert.equal(await settingsExpanded(session), true, "no call closed it");
  const state = await session.state();
  assert.deepEqual({sections: state.sections, saves: state.saves, decoyReads: state.decoyReads}, {sections: 1, saves: 0, decoyReads: 0}, "only the page's own click");
});

test("new editor: the labels call says the Settings section is closed, and measures the labels once it is open", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await newFormEditor(t, [widget("minimal", NEW_FORM, {})]);
  if (!session) return;
  await session.page.click(".widget-layers-list-item-header");
  await session.page.waitForSelector("#widget-details__widget-settings [data-slot=\"field\"]", {state: "attached"});
  const texts = JSON.stringify([ITEMS, LONG, "Mystery items"]);
  const closed = await session.page.evaluate(`seEditor.labels(${texts})`);
  assert.doesNotMatch(closed, NOT_CUSTOM);
  assert.equal(JSON.parse(closed).ok, false);
  assert.match(JSON.parse(closed).error, /Settings section is closed: open it by its ref \(find "Settings" and click the ref\) and call labels\(\) again\.$/);
  assert.equal(await settingsExpanded(session), false, "the read-only half never opens it");

  await session.page.click(SETTINGS_HEADER);
  const measured = await session.call(`seEditor.labels(${texts})`);
  assert.equal(measured.ok, false, "a cut label fails the check");
  assert.equal(measured.panel.overflow, false);
  assert.deepEqual(measured.labels.map(({text, status}) => ({text, status})), [
    // This label holds an icon, so its text is in no leaf of the panel.
    {text: ITEMS, status: "whole"},
    {text: LONG, status: "cut"},
    {text: "Mystery items", status: "closed group, fits"}
  ]);
  const state = await session.state();
  assert.deepEqual({sections: state.sections, toggles: state.toggles}, {sections: 1, toggles: 0}, "only the page's own click");
});

test("new editor: a Settings section that does not open is said, and the layer is never taken for one that is not a custom widget", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget("minimal")], {ui: "new"});
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  await session.page.evaluate(() => { window.__fixture.stuckSections = true; });
  const stuck = /^"minimal": its Settings section did not open: open it by its ref \(find "Settings" and click the ref\) and call again\.$/;
  const result = await session.call("seEditor.run(['minimal'])");
  assert.equal(result.ok, false);
  assert.match(result.widgets[0].error, stuck);
  const read = await session.call("seEditor.readField('Speed')");
  assert.match(read.error, stuck);
  for (const answer of [result, read]) assert.doesNotMatch(JSON.stringify(answer), NOT_CUSTOM);
  assert.equal(await settingsExpanded(session), false);
  const state = await session.state();
  assert.deepEqual({sections: state.sections, opens: state.opens, saves: state.saves}, {sections: 2, opens: 0, saves: 0}, "one click on the closed header per call, and no Open Editor");
});

test("new editor: a layer that is not a custom widget gets its Settings opened, and says it has no Open Editor", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [{name: "image", plain: true, ...OLD, fieldData: {}}], {ui: "new"});
  if (!session) return;
  assert.equal((await upload(session)).ok, true);
  const result = await session.call("seEditor.run(['image'])");
  assert.equal(result.ok, false);
  assert.match(result.widgets[0].error, /^"image" shows no Open Editor button: it may not be a custom widget\.$/);
  assert.equal(await settingsExpanded(session), true, "it was said with the layer's Settings open");
  assert.match((await session.call("seEditor.readField('Speed', 'image')")).error, /^"image" shows no field panel: it may not be a custom widget\.$/);
  const state = await session.state();
  assert.deepEqual({sections: state.sections, opens: state.opens, decoyReads: state.decoyReads}, {sections: 1, opens: 0, decoyReads: 0});
});

// The build of that panel seen on 2026-11-30 (`?ui=collapsible`): each section is a collapsible whose content leaves
// the page while it is closed, so the layer list is out of the page while Settings is open, and the fields while it is
// closed. A layer is an li marked [data-selected]; each widget in the canvas is a se-widget with no name.
const LAYERS_HEADER = "[data-editor-action=\"Layers toggle expand state\"]";
const LAYER_ROW = "li[data-editor-action=\"Select widget\"]";
const expandedOf = async (session, header) => session.page.getAttribute(header, "aria-expanded");
const collapsibleEditor = (t, widgets) => editor(t, widgets, {using: null, ui: "collapsible"});

test("collapsible editor: setField and readField open Layers to pick the layer and then Settings, write by label, and leave the groups as they were", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget("minimal", FORM, {items: "a, b", speed: 3})]);
  if (!session) return;
  assert.deepEqual([await expandedOf(session, LAYERS_HEADER), await expandedOf(session, SETTINGS_HEADER)], ["true", "false"], "the layer list is open at the load");
  assert.equal(await session.page.locator("[data-slot=\"field\"]").count(), 1, "only the toolbar's row is in the page: the fields are out of it");
  const answers = [];
  const call = async (expression) => {
    const text = await session.page.evaluate(expression);
    answers.push(text);
    return JSON.parse(text);
  };
  assert.deepEqual(await call(`seEditor.readField(${JSON.stringify(ITEMS)})`), {ok: true, layer: "minimal", label: ITEMS, value: "a, b"});
  assert.deepEqual([await expandedOf(session, LAYERS_HEADER), await expandedOf(session, SETTINGS_HEADER)], ["false", "true"], "the call opened Settings");
  assert.equal(await session.page.locator(LAYER_ROW).count(), 0, "which took the layer list out of the page");
  assert.deepEqual(await call(`seEditor.setField(${JSON.stringify(ITEMS)}, "x, y", "minimal")`), {ok: true, layer: "minimal", label: ITEMS, old: "a, b", value: "x, y"});
  assert.deepEqual(await call("seEditor.setField('Notes', 'second')"), {ok: true, layer: "minimal", label: "Notes", old: "first", value: "second"});
  assert.deepEqual(await call("seEditor.setField('Bits', 1500)"), {ok: true, layer: "minimal", label: "Bits", old: "100", value: "1,500"});
  // A slider is written through the number field next to it; a row in the toolbar, outside every section, shares its label.
  assert.deepEqual(await call("seEditor.setField('Speed', 9)"), {ok: true, layer: "minimal", label: "Speed", old: "3", value: "9"});
  assert.deepEqual(await call("seEditor.readField('Speed')"), {ok: true, layer: "minimal", label: "Speed", value: "9"});
  assert.deepEqual(await call("seEditor.setField('Mystery items', '$10[$5 FEE], $20')"), {ok: true, layer: "minimal", label: "Mystery items", old: "$10, $20", value: "$10[$5 FEE], $20"});
  assert.equal(await session.page.locator("[data-slot=\"accordion-trigger\"]", {hasText: "Mystery slices"}).getAttribute("aria-expanded"), "false", "a closed group stays closed");
  for (const text of answers) assert.doesNotMatch(text, NOT_CUSTOM);

  const written = {items: "x, y", speed: 9, notes: "second", bits: 1500, mystery: "$10[$5 FEE], $20"};
  assert.deepEqual(await fieldDataOf(session), [written], "each value reached the widget's data");
  const state = await session.state();
  assert.deepEqual({saves: state.saves, toggles: state.toggles, sections: state.sections, selections: state.selections, renames: state.renames, decoyReads: state.decoyReads},
    {saves: 0, toggles: 0, sections: 13, selections: 1, renames: 0, decoyReads: 0},
    "seven calls: the first opened Settings once its layer was picked; each of the six after opened Layers to find the layer, then Settings");
  assert.equal(await session.page.evaluate(() => document.getElementById("position-decoy").value), "FIXTUREPOSITION", "the toolbar's row is as it was");

  await session.page.click("#save");
  await session.page.reload();
  assert.equal((await session.call(READ)).ok, true);
  assert.equal((await session.call(UPDATE)).ok, true);
  assert.equal(await expandedOf(session, SETTINGS_HEADER), "false", "which section is open is not saved");
  assert.equal(JSON.parse(await session.page.evaluate("seEditor.readField('Mystery items')")).value, "$10[$5 FEE], $20", "what was saved reads back after the reload");
  assert.equal(await expandedOf(session, SETTINGS_HEADER), "true");
});

test("collapsible editor: layers lists the layer list's names while Layers is open, and with Settings open says to open it, clicking nothing", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget("minimal", FORM, {}), widget("halloween", FORM, {})]);
  if (!session) return;
  assert.equal(await session.page.locator("se-widget[data-editor-action=\"Select widget\"]").count(), 2, "each widget in the canvas shares the rows' action");
  assert.deepEqual(await session.call("seEditor.layers()"), {ok: true, layers: ["minimal", "halloween"]});
  await session.page.click(SETTINGS_HEADER);
  const before = (await session.state()).sections;
  assert.deepEqual(await session.call("seEditor.layers()"), {ok: false, error: "No layer is listed: open the Layers section."});
  assert.equal((await session.state()).sections, before, "the read-only half clicks no header");
  assert.equal(await expandedOf(session, LAYERS_HEADER), "false");
});

test("collapsible editor: the labels call says the Settings section is closed, and measures the labels once it is open", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget("minimal", NEW_FORM, {})]);
  if (!session) return;
  await session.page.click(LAYER_ROW);
  await session.page.waitForSelector(`${LAYER_ROW}[data-selected]`, {state: "attached"});
  const texts = JSON.stringify([ITEMS, LONG, "Mystery items"]);
  const closed = await session.page.evaluate(`seEditor.labels(${texts})`);
  assert.doesNotMatch(closed, NOT_CUSTOM);
  assert.equal(JSON.parse(closed).ok, false);
  assert.match(JSON.parse(closed).error, /Settings section is closed: open it by its ref \(find "Settings" and click the ref\) and call labels\(\) again\.$/);
  assert.equal(await expandedOf(session, SETTINGS_HEADER), "false", "the read-only half never opens it");
  assert.equal((await session.state()).sections, 0);

  await session.page.click(SETTINGS_HEADER);
  const measured = await session.call(`seEditor.labels(${texts})`);
  assert.equal(measured.ok, false, "a cut label fails the check");
  assert.equal(measured.panel.overflow, false);
  assert.deepEqual(measured.labels.map(({text, status}) => ({text, status})), [
    {text: ITEMS, status: "whole"},
    {text: LONG, status: "cut"},
    {text: "Mystery items", status: "closed group, fits"}
  ]);
  const state = await session.state();
  assert.deepEqual({sections: state.sections, toggles: state.toggles, decoyReads: state.decoyReads}, {sections: 1, toggles: 0, decoyReads: 0}, "only the page's own click");
});

test("collapsible editor: a call names its layer among two, and a layer that is not a custom widget says so", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget("minimal", FORM, {items: "one"}), widget("halloween", FORM, {items: "two"}), {name: "image", plain: true, ...OLD, fieldData: {}}]);
  if (!session) return;
  assert.match((await session.call(`seEditor.readField(${JSON.stringify(ITEMS)})`)).error, /^Name the layer, one of: minimal, halloween, image\.$/);
  assert.deepEqual(await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'minimal')`), {ok: true, layer: "minimal", label: ITEMS, value: "one"});
  assert.deepEqual(await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'halloween')`), {ok: true, layer: "halloween", label: ITEMS, value: "two"});
  assert.deepEqual(await session.call(`seEditor.setField(${JSON.stringify(ITEMS)}, 'B', 'halloween')`), {ok: true, layer: "halloween", label: ITEMS, old: "two", value: "B"});
  assert.deepEqual(await session.call(`seEditor.readField(${JSON.stringify(ITEMS)}, 'minimal')`), {ok: true, layer: "minimal", label: ITEMS, value: "one"});
  assert.deepEqual(await fieldDataOf(session), [{items: "one"}, {items: "B"}, {}]);

  assert.match((await session.call("seEditor.readField('Notes', 'image')")).error, /^"image" shows no field panel: it may not be a custom widget\.$/);
  assert.equal(await expandedOf(session, SETTINGS_HEADER), "true", "it was said with the layer's Settings open");
  assert.match((await session.call("seEditor.open('image')")).error, /^"image" shows no Open Editor button: it may not be a custom widget\.$/);
  const state = await session.state();
  assert.deepEqual({opens: state.opens, saves: state.saves, renames: state.renames, decoyReads: state.decoyReads}, {opens: 0, saves: 0, renames: 0, decoyReads: 0});
});

const READ_CALLS = ["use(plan)", "layers()", "await canvas()", "labels([texts])", "ready([names])"];
const LOADER_LABEL = "se-editor-load files";
const NO_SCRIPT = {ok: false, error: "Upload se-editor-read.js or se-editor-update.js."};

/** The fixture editor with the loader pasted, and a function that uploads to its input and answers its load. */
async function loader(t, widgets, options) {
  const session = await fixture(t, widgets, options);
  if (!session) return undefined;
  assert.ok(LOAD.length < 1000, `the text pasted is ${LOAD.length} characters`);
  assert.deepEqual(await session.call(LOAD), {ok: true, label: LOADER_LABEL});
  const load = async (paths) => {
    await session.page.getByLabel(LOADER_LABEL).setInputFiles(paths);
    return session.call("seEditorLoad()");
  };
  return {...session, load, inputs: () => session.page.getByLabel(LOADER_LABEL).count()};
}

test("the loader defines seEditor from an uploaded file, with no page script's text in a call, and the update runs on what it loaded", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await loader(t, [widget("minimal")]);
  if (!session) return;
  assert.equal(await session.page.evaluate(() => typeof seEditor), "undefined", "the loader alone defines no page script");
  assert.equal(await session.inputs(), 1);

  assert.deepEqual(await session.load([READ_FILE]), {ok: true, version: 1, calls: READ_CALLS});
  assert.equal(await session.inputs(), 0, "the input leaves once the scripts have run");
  assert.deepEqual(await session.call("seEditor.layers()"), {ok: true, layers: ["minimal"]});
  assert.equal(await session.page.evaluate(() => typeof seEditor.run), "undefined", "only the read-only half is in the page before the approval");

  assert.equal((await session.call(`seEditor.use(${JSON.stringify(plan)})`)).ok, true);
  assert.equal((await session.call(LOAD)).ok, true, "pasted again, it takes the writing half");
  const answer = await session.load([UPDATE_FILE]);
  assert.equal(answer.ok, true);
  assert.ok(answer.calls.includes("await run([names])"));
  assert.equal((await upload(session)).ok, true);
  assert.equal((await session.call("seEditor.run(['minimal'])")).ok, true);
  assert.deepEqual(codeOf(await session.state(), "minimal"), normalized(NEW));
  assert.equal((await session.state()).saves, 0);
});

test("the loader takes both page scripts in one upload, whichever order they come in, and again after a reload", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await loader(t, [widget("minimal")]);
  if (!session) return;
  assert.equal((await session.load([UPDATE_FILE, READ_FILE])).ok, true);
  assert.equal(await session.page.evaluate(() => typeof seEditor.layers + typeof seEditor.run), "functionfunction");

  await session.page.reload();
  assert.equal(await session.page.evaluate(() => typeof seEditor), "undefined", "a reload drops what was loaded");
  assert.equal((await session.call(LOAD)).ok, true);
  assert.equal((await session.load([UPDATE_FILE, READ_FILE])).ok, true);
  assert.deepEqual(await session.call("seEditor.layers()"), {ok: true, layers: ["minimal"]});
});

test("the loader adds nothing to a page that is not a StreamElements overlay editor, the Studio's among them", {timeout: chromeTimeout(60_000)}, async (t) => {
  for (const url of ["http://127.0.0.1:4310/overlay/0123456789abcdef01234567/editor", "https://streamelements.com/dashboard/overlays"]) {
    const session = await fixture(t, [widget("minimal")], {url});
    if (!session) return;
    assert.deepEqual(await session.call(LOAD), {ok: false, error: "Not an overlay editor."});
    assert.equal(await session.page.locator("#se-editor-load").count(), 0);
    assert.equal(await session.page.evaluate(() => typeof seEditorLoad), "undefined");
  }
});

test("the loader runs only the page scripts, and with none uploaded it says so and keeps its input", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await loader(t, [widget("minimal")]);
  if (!session) return;
  assert.deepEqual(await session.call("seEditorLoad()"), NO_SCRIPT, "nothing uploaded yet");
  assert.equal(await session.inputs(), 1);

  const other = join(root, "script.js");
  await writeFile(other, "globalThis.__ran = true; JSON.stringify({ok: true});\n");
  assert.deepEqual(await session.load([other]), NO_SCRIPT);
  assert.equal(await session.inputs(), 1);
  assert.equal(await session.page.evaluate(() => globalThis.__ran), undefined, "a widget's script never runs in the editor");

  assert.equal((await session.load([other, READ_FILE])).ok, true);
  assert.equal(await session.page.evaluate(() => globalThis.__ran), undefined);
  assert.equal(await session.page.evaluate(() => typeof seEditor.layers), "function");
});

test("pasting the loader again leaves one input", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await loader(t, [widget("minimal")]);
  if (!session) return;
  assert.equal((await session.call(LOAD)).ok, true);
  assert.equal(await session.inputs(), 1);
  assert.equal((await session.load([READ_FILE])).ok, true);
  assert.equal(await session.inputs(), 0);
});

test("a page script's refusal stops the load and comes back as it is", {timeout: chromeTimeout(60_000)}, async (t) => {
  // The loader's own check lets this address through; the strict one in se-editor-read.js refuses it.
  const session = await loader(t, [widget("minimal")], {url: `${EDITOR}/extra`});
  if (!session) return;
  assert.deepEqual(await session.load([READ_FILE, UPDATE_FILE]), {ok: false, error: "This page is not a StreamElements overlay editor. Nothing was defined."});
  assert.equal(await session.page.evaluate(() => typeof seEditor), "undefined");
  assert.equal(await session.inputs(), 1);
});

test("under a Content Security Policy that forbids eval, the load throws with nothing defined", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await loader(t, [widget("minimal")], {headers: {"Content-Security-Policy": "script-src 'unsafe-inline'"}});
  if (!session) return;
  await session.page.getByLabel(LOADER_LABEL).setInputFiles([READ_FILE]);
  await assert.rejects(session.call("seEditorLoad()"), /EvalError|unsafe-eval/);
  assert.equal(await session.page.evaluate(() => typeof seEditor), "undefined");
  assert.equal(await session.inputs(), 1);
});

// Contract of the short Ego path against the same persisted editor fixture.
import {applyTransaction, observe, digest, reconcile} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
const adapter = (page) => ({
  evaluate: (...args) => page.evaluate(...args),
  goto: (...args) => page.goto(...args),
  setInputFiles: (selector, paths) => page.locator(selector).setInputFiles(paths)
});

test('Ego transaction saves once, reopens all four tabs, preserves DATA, and repeated application is a no-op', {timeout: chromeTimeout(60_000)}, async (t) => {
  // The short label avoids an intentional overflow elsewhere in this fixture.
  const code = {...plan, labels: ['Speed']};
  const session = await fixture(t, [widget('minimal')]);
  if (!session) return;
  const page = adapter(session.page);
  const baseline = await observe(page, code, ['minimal']);
  const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline};
  const checkpoint = {phase: 'planned'};
  const phases = [];
  const result = await applyTransaction(page, envelope, checkpoint, (value) => phases.push(value.phase));
  assert.equal(result.state, 'saved-and-reopened');
  assert.deepEqual(phases, ['save-intent', 'verified']);
  assert.ok(Object.values(result.hashes.minimal).every((tab) => tab.startsWith('NEW ')));
  assert.deepEqual((await session.state()).widgets[0].fieldData, {speed: 3});
  const second = await applyTransaction(page, envelope, checkpoint, () => assert.fail('no-op must not save'));
  assert.equal(second.state, 'already-applied');
  assert.equal((await session.state()).saves, 0, 'counter resets on reload; no second Save');
  assert.equal((await session.state()).decoyReads, 0);
});

import {planField, applyField} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
test('Ego field mode writes one field through the page scripts, saves once, and reads it back after reopening', {timeout: chromeTimeout(60_000)}, async (t) => {
  // The default UI: the reload after Save drops any ?ui= (README, «Known pitfalls»).
  const session = await fixture(t, [widget('minimal', FORM, {items: 'a, b', speed: 3})]);
  if (!session) return;
  const errors = [];
  session.page.on('pageerror', (error) => errors.push(error.message));
  const page = adapter(session.page);
  const {field} = await planField(page, {mode: 'field', editor: EDITOR, layer: 'minimal', label: ITEMS, value: 'x, y'});
  assert.deepEqual(field, {layer: 'minimal', label: ITEMS, old: 'a, b', value: 'x, y'});
  assert.equal((await session.state()).saveClicks, 0, 'the plan writes nothing');
  const checkpoint = {phase: 'planned'};
  const phases = [];
  const result = await applyField(page, {editor: EDITOR, field}, checkpoint, (value) => phases.push(value.phase));
  assert.equal(result.state, 'saved-and-reopened', JSON.stringify(errors));
  assert.equal(result.reread, 'x, y');
  assert.deepEqual(phases, ['save-intent', 'verified']);
  const state = await session.state();
  assert.deepEqual({saveClicks: state.saveClicks, decoyReads: state.decoyReads}, {saveClicks: 1, decoyReads: 0});
  assert.deepEqual(state.widgets[0].fieldData, {items: 'x, y', speed: 3}, 'only the asked field changed');
  const again = await applyField(page, {editor: EDITOR, field}, checkpoint, () => assert.fail('no second Save'));
  assert.equal(again.state, 'already-applied');
  assert.equal((await session.state()).saveClicks, 1);
  // Chromium reports a sandboxed frame's navigator.serviceWorker read as a page error; it is not the field flow's.
  assert.deepEqual(errors.filter((message) => !message.includes("'serviceWorker' property")), []);
});

// On 2026-12-27 a label was read between Done, which closes the dialog, and the draw of the layer's panel after it: `not
// found`, and a stop before Save (#115). The fields come 1 s after their panel here, longer than open() and Done take
// on a loaded machine, so the read right after Done never finds them.
test('Ego transaction waits for the fields the editor draws again after Done before a label counts as missing', {timeout: chromeTimeout(180_000)}, async (t) => {
  const code = {...plan, labels: ['Speed']};
  for (const ui of [undefined, 'collapsible']) {
    // `options.ui` keeps the build at the reload after Save, which drops ?ui=.
    const session = await fixture(t, [widget('minimal')], {options: {fieldsMs: 1000, ...(ui ? {ui} : {})}});
    if (!session) return;
    const page = adapter(session.page);
    const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
    const result = await applyTransaction(page, envelope, {phase: 'planned'}, () => {});
    assert.equal(result.state, 'saved-and-reopened', String(ui));
    for (const read of [result.labels, result.savedLabels]) assert.deepEqual(read.minimal.labels.map(({text, status}) => ({text, status})), [{text: 'Speed', status: 'whole'}]);
    assert.equal((await session.state()).saveClicks, 1);
  }
});

test('Ego transaction stops before Save on a label that never comes, and names it with its status', {timeout: chromeTimeout(60_000)}, async (t) => {
  const code = {...plan, labels: ['Absent']};
  const session = await fixture(t, [widget('minimal')]);
  if (!session) return;
  const page = adapter(session.page);
  const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
  const checkpoint = {phase: 'planned'};
  await assert.rejects(applyTransaction(page, envelope, checkpoint, () => assert.fail('no save intent'), {labelsMs: 500}), (error) => {
    assert.equal(error.message, 'LABEL_MISSING_CUT_OR_PANEL_OVERFLOW');
    assert.deepEqual(error.keys, ['minimal: "Absent" not found']);
    return true;
  });
  assert.equal(checkpoint.phase, 'planned');
  assert.equal((await session.state()).saveClicks, 0);
});

test('Ego transaction reads a layer whose panel is drawn after the list marks it', {timeout: chromeTimeout(60_000)}, async (t) => {
  // The editor before the redesign has no Settings header to click, after which open() already waited for the button.
  const session = await fixture(t, [widget('minimal')], {options: {panelMs: 300}});
  if (!session) return;
  const observed = await observe(adapter(session.page), plan, ['minimal']);
  assert.deepEqual(Object.values(observed.scans.minimal).map((value) => value.split(' ')[0]), ['OLD', 'OLD', 'OLD', 'OLD']);
});

test('Ego transaction refuses changed baseline, ambiguous layer and uncertain Save without writing', {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await fixture(t, [widget('minimal')]);
  if (!session) return;
  const page = adapter(session.page);
  const baseline = await observe(page, plan, ['minimal']);
  const envelope = {editor: EDITOR, code: plan, layers: ['minimal'], baseline};
  await assert.rejects(applyTransaction(page, {...envelope, baseline: {}}, {}, () => {}), /BASELINE_CHANGED/);
  await assert.rejects(applyTransaction(page, envelope, {phase: 'save-intent'}, () => {}), /SAVE_UNCERTAIN_RECONCILE_NO_RETRY/);
  const ambiguous = await fixture(t, [widget('same'), widget('same')]);
  await assert.rejects(observe(adapter(ambiguous.page), plan, ['same']), /LAYER_MISSING_OR_AMBIGUOUS/);
  assert.equal((await session.state()).saves, 0);
  assert.equal(digest(await observe(page, plan, ['minimal'])), digest(baseline));
});

// On 2026-12-05 the transaction navigated right after its Save click, and the navigation aborted the save before it
// reached the server (#72). The fixture's `put` Save keeps the overlay only once the test answers its PUT with 200, and
// its `savedAfterMs` Save only once "Saved!" shows: an earlier reload loses either.
const CORS = {'access-control-allow-origin': 'https://streamelements.com'};
/** Answers the fixture's overlay PUT with `status` after `delayMs`; says how many came and when the last was answered. */
async function answerPut(session, status, delayMs = 0) {
  const put = {count: 0, answeredAt: 0};
  await session.page.route('https://api.streamelements.com/kappa/v2/overlays/**', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({status: 204, headers: {...CORS, 'access-control-allow-methods': 'PUT', 'access-control-allow-headers': 'content-type'}});
      return;
    }
    put.count += 1;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    put.answeredAt = Date.now();
    await route.fulfill({status, headers: CORS, contentType: 'application/json', body: '{}'});
  });
  return put;
}
/** When each load of the editor in this tab started, from now on. */
function reloads(session) {
  const at = [];
  session.page.on('request', (request) => {
    if (request.isNavigationRequest() && request.url().split('?')[0] === EDITOR) at.push(Date.now());
  });
  return at;
}

test('Ego transaction waits after its one Save click for the overlay PUT 200 or "Saved!" before it reloads', {timeout: chromeTimeout(120_000)}, async (t) => {
  for (const [options, confirmation] of [[{put: true, quiet: true}, {put: true, saved: false}], [{savedAfterMs: 2000}, {put: false, saved: true}]]) {
    const session = await fixture(t, [widget('minimal')], {options});
    if (!session) return;
    const put = await answerPut(session, 200, 2000);
    const page = adapter(session.page);
    const code = {...plan, labels: ['Speed']};
    const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
    const started = reloads(session);
    const result = await applyTransaction(page, envelope, {phase: 'planned'}, () => {}, {confirmMs: 10_000});
    // A reload before the confirmation would have lost the save, and the reread would have found the old code.
    assert.equal(result.state, 'saved-and-reopened', JSON.stringify(options));
    assert.deepEqual(result.confirmation, confirmation);
    assert.equal(started.length, 1, 'one reload, after the Save');
    if (options.put) assert.ok(started[0] >= put.answeredAt, 'the reload waited for the PUT to answer');
    assert.equal(put.count, options.put ? 1 : 0);
    assert.equal((await session.state()).saveClicks, 1);
  }
});

// Neither the PUT 200 nor "Saved!": the tab stays on the editor that clicked Save, since a navigation could still abort a
// save on its way, and a later run, which navigates first as runEgo does, never clicks Save again.
test('Ego transaction never retries an unpersisted Save', {timeout: chromeTimeout(120_000)}, async (t) => {
  for (const dead of [false, true]) {
    const session = await fixture(t, [widget('minimal')], {options: {put: true}});
    if (!session) return;
    const put = await answerPut(session, 500);
    const page = adapter(session.page);
    const code = {...plan, labels: ['Speed']};
    const baseline = await observe(page, code, ['minimal']);
    // A Save control that does nothing, or a PUT that answers 500 next to a "Saved!" the page keeps hidden.
    if (dead) await session.page.evaluate(() => document.querySelector('#save').replaceWith(document.querySelector('#save').cloneNode(true)));
    else await session.page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<span hidden>Saved!</span>'));
    const checkpoint = {};
    const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline};
    const started = reloads(session);
    await assert.rejects(applyTransaction(page, envelope, checkpoint, () => {}, {confirmMs: 2000}), /^Error: SAVE_NOT_CONFIRMED_NO_RETRY$/);
    assert.equal(checkpoint.phase, 'save-intent');
    assert.deepEqual(started, [], 'no reload after the Save click');
    assert.equal(put.count, dead ? 0 : 1);
    await session.page.goto(EDITOR);
    await assert.rejects(applyTransaction(page, envelope, checkpoint, () => {}), /^Error: SAVE_UNCERTAIN_RECONCILE_NO_RETRY$/);
    assert.equal((await session.state()).saveClicks, dead ? 0 : 1);
    assert.equal(put.count, dead ? 0 : 1);
  }
});

test('label fallback measures one exact visible leaf and refuses absent, ambiguous or clipped text', {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await editor(t, [widget('minimal')], {ui: 'collapsible'});
  if (!session) return;
  await session.call("seEditor.open('minimal')"); await session.call('seEditor.done()');
  await session.page.evaluate(() => {
    const panel = seEditor.core.settingsSection().panel;
    const row = document.createElement('div'); row.id = 'fallback'; row.style.width = '150px';
    row.innerHTML = '<span>Decoration image</span>'; panel.append(row);
  });
  let result = await session.call("seEditor.labels(['Decoration image'])");
  assert.equal(result.labels[0].status, 'whole'); assert.equal(result.labels[0].fallback, true);
  await session.page.evaluate(() => document.querySelector('#fallback').style.width = '10px');
  assert.equal((await session.call("seEditor.labels(['Decoration image'])")).labels[0].status, 'cut');
  await session.page.evaluate(() => { const span = document.createElement('span'); span.textContent = 'Decoration image'; document.querySelector('#fallback').append(span); });
  assert.equal((await session.call("seEditor.labels(['Decoration image'])")).labels[0].status, 'ambiguous');
  assert.equal((await session.call("seEditor.labels(['Absent'])")).labels[0].status, 'not found');
});

import {runEgo} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
import {egoRuntime} from '../fixtures/se-editor/ego-runtime.mjs';
import {privateJSON} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';

// The editor saves an overlay's name by itself and says so (2026-12-26): a "Saved!" already on screen at the click, gone
// 1 s later, is not this Save's, which the page keeps only 2.5 s after the click.
test('Ego transaction takes no "Saved!" that was on screen before its Save click for that Save', {timeout: chromeTimeout(120_000)}, async (t) => {
  const session = await fixture(t, [widget('minimal')], {options: {savedAfterMs: 2500}});
  if (!session) return;
  const page = adapter(session.page);
  const code = {...plan, labels: ['Speed']};
  const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
  await session.page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div id="earlier">Saved!</div>');
    document.querySelector('#save').addEventListener('click', () => setTimeout(() => document.querySelector('#earlier').remove(), 1000));
  });
  const result = await applyTransaction(page, envelope, {phase: 'planned'}, () => {}, {confirmMs: 10_000});
  assert.equal(result.state, 'saved-and-reopened');
  assert.equal((await session.state()).saveClicks, 1);
});

// The editor renders its layer list and toolbar a while after the page loads (2026-12-05: a lookup 270 ms after the
// load found no list). lateMs is above the page scripts' own 1.5 s waits, so only the Node-side wait can pass it.
test('Ego transaction waits for the layer list and Save before measuring and after the reload', {timeout: chromeTimeout(180_000)}, async (t) => {
  for (const ui of ['collapsible', undefined]) {
    const session = await fixture(t, [widget('minimal')], {ui, options: {lateMs: 2000}});
    if (!session) return;
    const page = adapter(session.page);
    const code = {...plan, labels: ['Speed']};
    const baseline = await observe(page, code, ['minimal']);
    const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline};
    const result = await applyTransaction(page, envelope, {phase: 'planned'}, () => {}, {readyMs: 15_000});
    assert.equal(result.state, 'saved-and-reopened', String(ui));
    assert.equal((await session.state()).saveClicks, 1);
  }
  const late = await fixture(t, [widget('minimal')], {ui: 'collapsible', options: {lateMs: 4000}});
  await assert.rejects(observe(adapter(late.page), plan, ['minimal'], {readyMs: 500}), /^Error: EDITOR_NOT_READY$/);
  assert.equal((await late.state()).writes, 0);
  assert.equal((await late.state()).saveClicks, 0);
  const unsaved = await fixture(t, [widget('minimal')]);
  await unsaved.page.evaluate(() => document.querySelector('#save').remove());
  await assert.rejects(observe(adapter(unsaved.page), plan, ['minimal'], {readyMs: 500}), /^Error: EDITOR_NOT_READY$/, 'no Save control');
});

// On 2026-12-07 the editor loaded with its Layers section closed, so the 2026-11-30 build had no layer list in the page,
// and the wait ended at once with "Custom widget" unlisted (#76).
import {load as loadScripts, call as callPage} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
test('Ego transaction opens a closed Layers section and waits for the asked layer, or ends with it missing', {timeout: chromeTimeout(60_000)}, async (t) => {
  const code = {...plan, labels: ['Speed']};
  const session = await fixture(t, [widget('minimal')], {ui: 'collapsible', options: {expanded: 'Settings'}});
  if (!session) return;
  const page = adapter(session.page);
  await loadScripts(page, code);
  assert.deepEqual(await callPage(page, 'seEditor.ready', ['minimal']), {ok: false, hidden: false, rows: 0, missing: ['minimal'], save: 1, closed: true});
  assert.equal((await callPage(page, 'seEditor.ready', [])).ok, true, 'with no name asked, the closed section will do');
  assert.equal((await session.state()).sections, 0, 'the check clicks nothing');
  const observed = await observe(page, code, ['minimal'], {readyMs: 10_000});
  assert.deepEqual(Object.values(observed.scans.minimal).map((value) => value.split(' ')[0]), ['OLD', 'OLD', 'OLD', 'OLD']);
  assert.equal(await session.page.getAttribute(LAYERS_HEADER, 'aria-expanded'), 'false', 'Settings was opened again to read the layer');
  assert.equal((await session.state()).sections, 2, 'the wait opened Layers once, and open() opened Settings once its layer was picked');
  const absent = await fixture(t, [widget('minimal')], {ui: 'collapsible', options: {expanded: 'Settings'}});
  await assert.rejects(observe(adapter(absent.page), code, ['Custom widget'], {readyMs: 1000}), /^Error: LAYER_MISSING_OR_AMBIGUOUS$/);
  const left = await absent.state();
  assert.equal(left.sections, 1, 'Layers was opened once, and never closed again');
  assert.equal(await absent.page.getAttribute(LAYERS_HEADER, 'aria-expanded'), 'true');
  assert.equal(left.writes + left.saveClicks, 0);
});

const GROUPED = {...NEW, fields: JSON.stringify({
  speed: {type: 'slider', label: 'Speed', value: 1, group: 'Main'},
  hide: {type: 'number', label: 'Hide after', value: 0, group: 'Timing'}
}, null, 2) + '\n'};
let grouped;
const groupedPlan = async () => (grouped ??= await planOf('grouped', OLD, GROUPED));
const groupState = (session) => session.page.evaluate(() => ({
  saved: window.__fixture.widgets[0].expandedGroups?.Timing,
  control: [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Timing')?.getAttribute('aria-expanded')
}));


const ALERTS = {...NEW, fields: JSON.stringify({
  speed: {type: 'slider', label: 'Speed', value: 1},
  sub: {type: 'text', label: 'Show', group: 'Subscriptions', value: 'yes'},
  tip: {type: 'text', label: 'Show', group: 'Tips', value: 'yes'},
  test: {type: 'button', label: 'Test message', group: 'Test'}
})};

test('Ego measures a button and both copies of a label in separate closed groups before one Save', {timeout: chromeTimeout(180_000)}, async (t) => {
  const code = await planOf('alerts', OLD, ALERTS);
  assert.deepEqual(code.labels, ['Show', 'Test message']);
  assert.deepEqual(code.labelTargets, [
    {key: 'sub', text: 'Show', group: 'Subscriptions', type: 'text'},
    {key: 'tip', text: 'Show', group: 'Tips', type: 'text'},
    {key: 'test', text: 'Test message', group: 'Test', type: 'button'}
  ]);
  for (const ui of ['collapsible', undefined]) {
    const session = await fixture(t, [widget('minimal')], {ui, options: {ui}});
    if (!session) return;
    const page = adapter(session.page);
    const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
    const saved = await applyTransaction(page, envelope, {phase: 'planned'}, () => {}, {labelsMs: 2000});
    const entries = saved.labels.minimal.labels;
    assert.deepEqual(entries.map((entry) => entry.target), code.labelTargets);
    assert.ok(entries.every((entry) => entry.status === 'whole' && entry.group === 'restored' && entry.width > 0 && entry.width <= entry.room + 1));
    assert.deepEqual(saved.savedLabels.minimal.labels.map((entry) => entry.measuredBeforeSave), [true, true, true]);
    const state = await session.state();
    assert.equal(state.saveClicks, 1);
    assert.equal(state.toggles, 0, 'no toggle after Save');
  }
});

test('button measurements reject a clipped, misplaced, missing or ambiguous button and never press it', {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget('minimal', ALERTS)]);
  if (!session) return;
  assert.equal((await session.call("seEditor.readField('Speed', 'minimal')")).ok, true);
  const target = {key: 'test', text: 'Test message', group: 'Test', type: 'button'};
  const read = async (override = {}) => (await session.call('seEditor.labels(' + JSON.stringify([{...target, ...override}]) + ')')).labels[0];
  const button = session.page.locator('.custom-fields__item button', {hasText: target.text});
  assert.equal((await read({text: 'Test'})).status, 'not found', 'the trigger is not the field');
  assert.equal((await read({group: 'Tips'})).status, 'not found');
  assert.equal((await read({type: 'text'})).status, 'not found');
  assert.equal((await session.call("seEditor.measureInGroup('Show')")).status, 'ambiguous');
  await button.evaluate((el) => { el.style.cssText = 'width:36px;overflow:hidden;white-space:nowrap'; });
  const cut = await session.call('seEditor.measureInGroup(' + JSON.stringify(target) + ')');
  assert.equal(cut.status, 'cut');
  assert.equal(cut.restored, true);
  await session.page.locator('[data-slot="accordion-trigger"]', {hasText: /^Test$/}).click();
  await button.evaluate((el) => { el.style.cssText = ''; el.parentElement.style.width = '40px'; el.style.cssText = 'white-space:nowrap;max-width:none'; });
  assert.equal((await read()).status, 'cut', 'button spills out of its parent');
  await button.evaluate((el) => { el.parentElement.style.width = ''; });
  assert.equal((await read()).status, 'whole');
  await button.evaluate((el) => { el.after(el.cloneNode(true)); });
  assert.equal((await read()).status, 'ambiguous');
  const state = await session.state();
  assert.equal(state.fieldClicks ?? 0, 0);
  assert.equal(state.saveClicks, 0);
});

// On 2026-12-08 a closed group's accordion trigger in the real editor had no aria-controls, and the transaction stopped
// before Save with LABEL_NEEDS_VISIBLE_MEASUREMENT (#78): the fixture's closed trigger has none either, so the
// collapsible run below measures through the accordion item.
test('a label in a closed group is measured with the group opened by its control and closed again before Save', {timeout: chromeTimeout(180_000)}, async (t) => {
  for (const ui of ['collapsible', undefined]) {
    const code = {...(await groupedPlan()), labels: ['Hide after']};
    const session = await fixture(t, [widget('minimal')], {ui});
    if (!session) return;
    const page = adapter(session.page);
    const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
    const result = await applyTransaction(page, envelope, {phase: 'planned'}, () => {});
    assert.equal(result.state, 'saved-and-reopened', String(ui));
    assert.deepEqual(result.labels.minimal.labels.map(({status, group}) => ({status, group})), [{status: 'whole', group: 'restored'}]);
    assert.equal(result.savedLabels.minimal.labels[0].measuredBeforeSave, true);
    assert.deepEqual(await groupState(session), {saved: false, control: 'false'}, 'the group was saved closed');
    const state = await session.state();
    assert.equal(state.toggles, 0, 'nothing toggled after Save');
    assert.equal(state.saveClicks, 1);
    const stuck = await fixture(t, [widget('minimal')], {ui});
    const stuckPage = adapter(stuck.page);
    const stuckEnvelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(stuckPage, code, ['minimal'])};
    await stuck.page.evaluate(() => { window.__fixture.stuckGroups = true; });
    await assert.rejects(applyTransaction(stuckPage, stuckEnvelope, {phase: 'planned'}, () => {}), /^Error: GROUP_NOT_RESTORED$/);
    assert.equal((await stuck.state()).saveClicks, 0);
    assert.equal((await stuck.call("seEditor.measureInGroup('Hide after')")).clicked, false, 'a group left open is never toggled');
    const {status, clicked} = await stuck.call("seEditor.measureInGroup('Absent')");
    assert.deepEqual({status, clicked}, {status: 'not found', clicked: false}, 'the transaction asks again on this answer alone');
  }
});

// The transaction reloads at the bare editor URL after Save, the editor before the redesign here, so the redesigned
// accordion's trigger is read before any Save: closed, it names no content, and measureInGroup leaves it that way.
test('measureInGroup opens a closed group whose trigger names no content, measures its label, and closes it again', {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget('minimal', GROUPED)]);
  if (!session) return;
  assert.equal((await session.call("seEditor.readField('Speed', 'minimal')")).ok, true, 'the layer is picked and Settings opened');
  const trigger = () => session.page.evaluate(() => {
    const el = [...document.querySelectorAll('[data-slot="accordion-trigger"]')].find((button) => button.textContent.trim() === 'Timing');
    return {expanded: el?.getAttribute('aria-expanded'), controls: el?.getAttribute('aria-controls') ?? null};
  });
  assert.deepEqual(await trigger(), {expanded: 'false', controls: null}, 'a closed trigger names no content');
  const {toggles} = await session.state();
  const measured = await session.call("seEditor.measureInGroup('Hide after')");
  assert.deepEqual({ok: measured.ok, status: measured.status, clicked: measured.clicked, restored: measured.restored},
    {ok: true, status: 'whole', clicked: true, restored: true});
  assert.deepEqual(await trigger(), {expanded: 'false', controls: null}, 'closed again, naming no content');
  const after = await session.state();
  assert.equal(after.toggles - toggles, 2, 'opened once and closed once');
  assert.equal(after.saveClicks, 0);
});

// On 2026-12-13 a media picker's label in the real editor was no field-label but its field set's legend, so labels()
// answered `not found` for it in a closed group and measured it open only through its fallback, and measureInGroup
// found no label at all (#70). The labels are the real overlay's; the first group opens at the load.
const DECORATION = 'Decoration image';
const PLACEMENT = 'Placement on the wheel';
const HUB = 'Hub image (empty = golden star)';
const MEDIA = {...NEW, fields: JSON.stringify({
  title: {type: 'text', label: 'Title', value: 'Wheel', group: 'Main'},
  hub: {type: 'image-input', label: HUB, value: '', group: 'Appearance'},
  decoration: {type: 'image-input', label: DECORATION, value: '', group: 'Decorations'},
  placement: {type: 'dropdown', label: PLACEMENT, value: 'outside', group: 'Decorations'}
}, null, 2) + '\n'};
let media;
const mediaPlan = async () => (media ??= await planOf('media', OLD, MEDIA));
const decorations = (session) => session.page.evaluate(() => ({
  saved: window.__fixture.widgets[0].expandedGroups?.Decorations,
  control: [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Decorations')?.getAttribute('aria-expanded')
}));
const measuredAs = (labels) => labels.map(({text, status, width, room, ...rest}) =>
  ({text, status, measured: typeof width === 'number' && typeof room === 'number' && width <= room + 1, fallback: 'fallback' in rest}));

test("collapsible editor: a media picker's label, its field set's legend, reads closed group in a closed group and whole with its width once the page opens the group", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget('wheel', MEDIA, {})]);
  if (!session) return;
  await session.page.click(LAYER_ROW);
  await session.page.waitForSelector(`${LAYER_ROW}[data-selected]`, {state: 'attached'});
  await session.page.click(SETTINGS_HEADER);
  assert.equal(await session.page.locator('[data-slot="field-set"] > [data-slot="field-legend"]').count(), 2, 'both media pickers are field sets');
  assert.equal(await session.page.locator('[data-slot="field-label"]', {hasText: DECORATION}).count(), 0, 'with no field-label');
  const texts = JSON.stringify([DECORATION, PLACEMENT, HUB]);
  const closed = await session.call(`seEditor.labels(${texts})`);
  assert.equal(closed.ok, true);
  assert.deepEqual(closed.labels.map(({text, status, ...rest}) => ({text, status, fallback: 'fallback' in rest})), [
    {text: DECORATION, status: 'closed group, fits', fallback: false},
    {text: PLACEMENT, status: 'closed group, fits', fallback: false},
    {text: HUB, status: 'closed group, fits', fallback: false}
  ], 'a closed group is estimated, never whole nor not found');

  await session.page.locator('[data-slot="accordion-trigger"]', {hasText: 'Decorations'}).click();
  const open = await session.call(`seEditor.labels(${texts})`);
  assert.equal(open.ok, true);
  assert.equal(open.panel.overflow, false);
  assert.deepEqual(measuredAs(open.labels), [
    {text: DECORATION, status: 'whole', measured: true, fallback: false},
    {text: PLACEMENT, status: 'whole', measured: true, fallback: false},
    {text: HUB, status: 'closed group, fits', measured: true, fallback: false}
  ], 'the legend is measured as a label, with its box\'s width against its room');
  const state = await session.state();
  assert.deepEqual({sections: state.sections, toggles: state.toggles, saves: state.saves, decoyReads: state.decoyReads},
    {sections: 1, toggles: 1, saves: 0, decoyReads: 0}, 'only the page\'s own clicks');
});

test("measureInGroup opens a closed group to measure a media picker's label, its field set's legend, and closes it again", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await collapsibleEditor(t, [widget('wheel', MEDIA, {})]);
  if (!session) return;
  assert.equal((await session.call("seEditor.readField('Title', 'wheel')")).ok, true, 'the layer is picked and Settings opened');
  assert.deepEqual(await decorations(session), {saved: false, control: 'false'});
  const {toggles} = await session.state();
  const measured = await session.call(`seEditor.measureInGroup(${JSON.stringify(DECORATION)})`);
  assert.deepEqual({ok: measured.ok, status: measured.status, clicked: measured.clicked, restored: measured.restored, overflow: measured.overflow},
    {ok: true, status: 'whole', clicked: true, restored: true, overflow: false});
  assert.equal(typeof measured.width, 'number');
  assert.equal(typeof measured.room, 'number');
  assert.ok(measured.width <= measured.room + 1, `${measured.width} fits ${measured.room}`);
  assert.deepEqual(await decorations(session), {saved: false, control: 'false'}, 'closed again');
  const after = await session.state();
  assert.equal(after.toggles - toggles, 2, 'opened once and closed once');
  assert.equal(after.saveClicks, 0);
});

test("a media picker's label in a closed group is measured by the Ego transaction with the group opened and closed again before its one Save", {timeout: chromeTimeout(120_000)}, async (t) => {
  const code = {...(await mediaPlan()), labels: [DECORATION]};
  const session = await fixture(t, [widget('minimal')], {ui: 'collapsible'});
  if (!session) return;
  const page = adapter(session.page);
  const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
  const result = await applyTransaction(page, envelope, {phase: 'planned'}, () => {});
  assert.equal(result.state, 'saved-and-reopened');
  assert.deepEqual(result.labels.minimal.labels.map(({text, status, group, width, room}) =>
    ({text, status, group, measured: typeof width === 'number' && typeof room === 'number' && width <= room + 1})),
  [{text: DECORATION, status: 'whole', group: 'restored', measured: true}]);
  assert.deepEqual(await decorations(session), {saved: false, control: 'false'}, 'the group was saved closed');
  const state = await session.state();
  assert.equal(state.toggles, 0, 'nothing toggled after Save');
  assert.equal(state.saveClicks, 1);
});

test('a Save accepted but shown late is reconciled from the four hashes, never saved twice', {timeout: chromeTimeout(120_000)}, async (t) => {
  const session = await fixture(t, [widget('minimal')], {options: {saveVisibleAfterMs: 3000}});
  if (!session) return;
  const page = adapter(session.page);
  const code = {...plan, labels: ['Speed']};
  const envelope = {editor: EDITOR, code, layers: ['minimal'], baseline: await observe(page, code, ['minimal'])};
  const checkpoint = {phase: 'planned'};
  await assert.rejects(applyTransaction(page, envelope, checkpoint, () => {}), /^Error: PERSISTENCE_INCONCLUSIVE_NO_RETRY$/);
  assert.equal(checkpoint.phase, 'save-intent');
  assert.equal((await session.state()).saveClicks, 1);
  const visibleAt = await session.page.evaluate(() => JSON.parse(sessionStorage.getItem('se-editor-fixture-pending')).visibleAt);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, visibleAt - Date.now()) + 200));
  await session.page.goto(EDITOR);
  const again = structuredClone(checkpoint);
  const expected = {minimal: Object.fromEntries(Object.entries(plan.tabs).map(([tab, {new: hash}]) => [tab, hash]))};
  const persisted = [];
  const verified = await reconcile(page, envelope, checkpoint, (value) => persisted.push(structuredClone(value)));
  assert.deepEqual(verified.matched, expected);
  assert.deepEqual(persisted.map(({phase, hashes}) => ({phase, hashes})), [{phase: 'verified', hashes: expected}]);
  const reapplied = await applyTransaction(page, envelope, again, () => {});
  assert.equal(reapplied.state, 'already-applied');
  assert.deepEqual({phase: again.phase, hashes: again.hashes}, {phase: 'verified', hashes: expected});
  assert.equal((await session.state()).saveClicks, 1, 'one Save click across the whole run');
});

// The Ego data mode through the page scripts: a theme committed in a widget repository replaces one layer's DATA. The
// fields have defaults the theme lacks, which Done fills (on 2026-12-07 a 64-key theme became 78 keys), and one field with
// no default, which nothing fills.
import {planData, applyData} from '../../skills/se-widget-studio/scripts/se-editor-transaction.mjs';
import {dataSource} from '../../skills/se-widget-studio/scripts/se-editor-ego.mjs';
const THEMED = {...OLD, fields: JSON.stringify({
  title: {type: 'text', label: 'Title', value: 'Wheel'},
  tint: {type: 'colorpicker', label: 'Tint', value: '#ffffff'},
  speed: {type: 'slider', label: 'Speed', value: 1},
  alwaysShow: {type: 'checkbox', label: 'Always show', value: true},
  command: {type: 'text', label: 'Results command', value: ''},
  note: {type: 'text', label: 'Note'}
}, null, 2) + '\n'};
const THEME = {title: 'Christmas', tint: '#c0392b'};
const THEME_FILE = 'themes/christmas.json';
let themeRepos = 0;
/** A widget repository whose one commit holds THEMED's fields.json and the theme. */
async function themeCommit() {
  const repo = join(root, `theme-${themeRepos += 1}`);
  await mkdir(join(repo, 'themes'), {recursive: true});
  await writeFile(join(repo, 'fields.json'), THEMED.fields);
  await writeFile(join(repo, THEME_FILE), JSON.stringify(THEME, null, 2) + '\n');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]).toString().trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'theme');
  return {repo, to: git('rev-parse', 'HEAD')};
}
const dataSpec = (to, reset = []) => ({mode: 'data', editor: EDITOR, layer: 'wheel', to, theme: THEME_FILE, reset});
const IMAGE = {name: 'image', plain: true, ...OLD, fieldData: {}};

test('Ego data mode puts a theme in one layer through the page scripts, saves once, and the reopened DATA is the theme and the defaults', {timeout: chromeTimeout(120_000)}, async (t) => {
  // The default UI: the reload after Save drops any ?ui= (README, «Known pitfalls»). Every key outside the theme holds
  // its default, so only the theme keys' values tell this DATA from the theme.
  const session = await fixture(t, [widget('minimal'), widget('wheel', THEMED, {title: 'Wheel', tint: '#ffffff', speed: 1, alwaysShow: true}), IMAGE]);
  if (!session) return;
  const errors = [];
  session.page.on('pageerror', (error) => errors.push(error.message));
  const page = adapter(session.page);
  const {repo, to} = await themeCommit();
  const source = dataSource(repo, to, THEME_FILE);
  const {data, summary} = await planData(page, dataSpec(to), source);
  assert.deepEqual(data.layers.map(({layer, keys}) => ({layer, keys})), [{layer: 'minimal', keys: 1}, {layer: 'wheel', keys: 4}, {layer: 'image', keys: null}]);
  assert.deepEqual({themeKeys: summary.themeKeys, fillable: summary.fillable, dropped: summary.dropped},
    {themeKeys: 2, fillable: ['speed', 'alwaysShow', 'command', 'note'], dropped: []});
  assert.equal((await session.state()).saveClicks, 0, 'the plan writes nothing');
  const checkpoint = {phase: 'planned'};
  const phases = [];
  const result = await applyData(page, {editor: EDITOR, data}, checkpoint, (value) => phases.push(value.phase), source);
  assert.equal(result.state, 'saved-and-reopened', JSON.stringify(errors));
  assert.deepEqual(phases, ['save-intent', 'verified']);
  assert.deepEqual(result.layers.map(({layer, same}) => ({layer, same})), [{layer: 'minimal', same: true}, {layer: 'wheel', same: true}, {layer: 'image', same: true}]);
  const state = await session.state();
  assert.deepEqual({saveClicks: state.saveClicks, decoyReads: state.decoyReads}, {saveClicks: 1, decoyReads: 0});
  assert.deepEqual(state.widgets.map(({fieldData}) => fieldData), [
    {speed: 3},
    {title: 'Christmas', tint: '#c0392b', speed: 1, alwaysShow: true, command: ''},
    {}
  ], 'the theme with each missing default, and every other layer as it was');
  const again = await applyData(page, {editor: EDITOR, data}, checkpoint, () => assert.fail('no second Save'), source);
  assert.equal(again.state, 'already-applied');
  assert.equal((await session.state()).saveClicks, 1);
  // Chromium reports a sandboxed frame's navigator.serviceWorker read as a page error; it is not the data flow's.
  assert.deepEqual(errors.filter((message) => !message.includes("'serviceWorker' property")), []);
});

test('Ego data mode stops before any Save on a key off its default, two editors in the Data panel, or a write that does not read back', {timeout: chromeTimeout(120_000)}, async (t) => {
  // The React code editor; nothing here reaches the Save and its reload.
  const before = {title: 'Wheel', tint: '#ffffff', speed: 1, alwaysShow: false, legacy: 'kept'};
  const session = await fixture(t, [widget('minimal'), widget('wheel', THEMED, before)], {ui: 'react'});
  if (!session) return;
  const page = adapter(session.page);
  const {repo, to} = await themeCommit();
  await assert.rejects(planData(page, dataSpec(to), dataSource(repo, to, THEME_FILE)), /DATA_OUTSIDE_KEYS_NOT_DEFAULT/);
  // The owner accepts that alwaysShow goes back to its default; the key outside FIELDS is named as dropped.
  const source = dataSource(repo, to, THEME_FILE, ['alwaysShow']);
  await session.page.evaluate(() => { window.__fixture.twinDataEditor = true; });
  await assert.rejects(planData(page, dataSpec(to, ['alwaysShow']), source), /DATA_UNREADABLE/);
  // The refusal leaves the first layer's code editor open, as a session would find it.
  assert.deepEqual(await session.call('seEditor.done()'), {ok: true});
  await session.page.evaluate(() => { window.__fixture.twinDataEditor = false; });
  const {data, summary} = await planData(page, dataSpec(to, ['alwaysShow']), source);
  assert.deepEqual({reset: summary.reset, dropped: summary.dropped}, {reset: ['alwaysShow'], dropped: ['legacy']});
  // The Data tab's next write loses its last character.
  await session.page.evaluate(() => { window.__fixture.mangle = 'fieldData'; });
  await assert.rejects(applyData(page, {editor: EDITOR, data}, {phase: 'planned'}, () => assert.fail('no Save'), source), /DATA_WRITE_REFUSED/);
  // The refused write left the old text in the open Data tab.
  const reread = await session.call('seEditor.readData({})');
  assert.equal(reread.hash, data.layers.find((entry) => entry.layer === 'wheel').hash);
  const state = await session.state();
  assert.deepEqual({saveClicks: state.saveClicks, decoyReads: state.decoyReads}, {saveClicks: 0, decoyReads: 0});
  assert.deepEqual(state.widgets.map(({fieldData}) => fieldData), [{speed: 3}, before]);
});

import {createHash} from 'node:crypto';

test('Ego export reads five exact tabs per layer without Save, writes or unrelated input reads', {timeout: chromeTimeout(120_000)}, async (t) => {
  const widgets = [
    widget('../same', OLD, {speed: 3, text: 'private fixture 💚'}),
    widget('../same', {...NEW, css: '/* café */\r\n' + NEW.css}, {speed: 9})
  ];
  const session = await fixture(t, widgets, {ui: 'collapsible', options: {expanded: 'Settings'}});
  if (!session) return;
  const page = adapter(session.page);
  page.goto = (url) => session.page.goto(url + '?ui=collapsible');
  const runtime = egoRuntime(() => ({page: () => page}));
  const folder = join(root, 'export');
  await mkdir(folder);
  const input = join(folder, 'request.json');
  privateJSON(input, {mode: 'export', editor: EDITOR});
  const result = await runEgo(runtime, {action: 'export', input, folder});
  assert.equal(result.ok, true);
  const layers = widgets.map(({name, html, css, js, fields, fieldData}, i) => {
    const directory = 'layer-' + (i + 1);
    // The fixture's Monaco tabs reformat FIELDS and show compact DATA.
    const files = {'index.html': html, 'style.css': css, 'script.js': js,
      'fields.json': JSON.stringify(JSON.parse(fields), null, 2), 'data.json': JSON.stringify(fieldData)};
    const sha256 = {};
    for (const [file, expected] of Object.entries(files)) {
      assert.deepEqual(readFileSync(join(folder, directory, file)), Buffer.from(expected));
      sha256[file] = createHash('sha256').update(expected).digest('hex');
    }
    return {name, directory, sha256};
  });
  assert.deepEqual(result, {ok: true, mode: 'export', state: 'exported', saveCount: 0, layers});
  const {saveClicks, writes, decoyReads} = await session.state();
  assert.deepEqual({saveClicks, writes, decoyReads}, {saveClicks: 0, writes: 0, decoyReads: 0});
});
