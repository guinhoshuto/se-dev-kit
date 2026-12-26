import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test, {after, before} from "node:test";

import {closeStudioBrowser, detectBrowser, launchStudioBrowser} from "../../dist/capture/browser.js";
import {commitWidget} from "../../skills/se-widget-studio/scripts/se-editor-default.mjs";
import {runEgo} from "../../skills/se-widget-studio/scripts/se-editor-ego.mjs";
import {noteLink} from "../../skills/se-widget-studio/scripts/se-editor-product-note.mjs";
import {completeNote, prepare} from "../../skills/se-widget-studio/scripts/se-editor-publish.mjs";
import {geometry, privateJSON, readJSON} from "../../skills/se-widget-studio/scripts/se-editor-transaction.mjs";
import {chromeTimeout} from "../unit/load.mjs";

// The publisher's create mode (#106), plan and apply through runEgo, on hand-written stand-ins for the StreamElements
// dashboard, creation page and overlay editor, served at their real addresses with every other request blocked. The
// "server" is a localStorage record, so it survives reloads and is shared by the task's tabs.
const fixture = (name) => readFileSync(fileURLToPath(new URL(`../fixtures/se-editor/${name}.html`, import.meta.url)), "utf8");
const DASHBOARD = fixture("dashboard");
const EDITOR = fixture("editor");
const SERVER = "se-editor-fixture-server";
const FILES = {html: "index.html", css: "style.css", js: "script.js", fields: "fields.json"};
// The new layer's own code and its field, whose DATA key it leaves behind unless the DATA is written.
const DEFAULT = {
  html: "<div class=\"event\"></div>\n",
  css: ".event { color: red; }\n",
  js: "window.addEventListener('onWidgetLoad', () => {});\n",
  fields: JSON.stringify({eventsLimit: {type: "number", label: "Events limit", value: 5}}, null, 2) + "\n"
};
const widget = (kind) => ({
  html: `<div class="${kind}"></div>\n`,
  css: `.${kind} { color: blue; }\n`,
  js: `window.addEventListener('onWidgetLoad', () => { ${kind}(); });\n`,
  fields: JSON.stringify({
    barEvent: {type: "dropdown", label: "Event", value: "follower", options: {follower: "Follower", cheer: "Cheer"}},
    size: {type: "number", label: "Size", value: 24, group: "Look"}
  }, null, 2) + "\n"
});
const OTHERS = [{id: "f".repeat(24), name: "[WIDGET] Another"}, {id: "e".repeat(24), name: "Fixture of mine"}];

let browser;
let root;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "sws-se-create-"));
  const detection = await detectBrowser();
  if (detection.executablePath) ({browser} = await launchStudioBrowser({browserPath: detection.executablePath}));
});

after(async () => {
  if (browser) await closeStudioBrowser(browser);
  if (root) rmSync(root, {recursive: true, force: true});
});

/** A widget repository whose one commit, on origin, holds these widgets: {"": code at the root, "widgets/x": code}. */
function repository(name, folders) {
  const repo = join(root, name);
  for (const [dir, code] of Object.entries(folders)) {
    mkdirSync(join(repo, dir), {recursive: true});
    for (const [tab, file] of Object.entries(FILES)) writeFileSync(join(repo, dir, file), code[tab]);
  }
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]).toString().trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "widget");
  const to = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", to);
  return {repo, to};
}

/**
 * The part of Ego's Page the publisher uses, on a Playwright page: a selector must match exactly one element. `calls`
 * keeps every action, and `lose` makes one fail with a raw message, "before" it runs or "after" it did.
 */
function egoPage(target, faults, timeout = 5_000) {
  const wrap = (name, run) => async (...args) => {
    faults.calls.push(name);
    const lost = faults.lose?.(name, ...args);
    if (lost === "before") throw new Error("Ego: raw failure before");
    await run(...args);
    if (lost === "after") throw new Error("Ego: raw failure after");
  };
  const once = {strict: true, timeout};
  return {
    evaluate: (...args) => target.evaluate(...args),
    goto: wrap("goto", (url) => target.goto(url)),
    click: wrap("click", (selector) => target.click(selector, once)),
    dblclick: wrap("dblclick", (selector) => target.dblclick(selector, once)),
    fill: wrap("fill", (selector, value) => target.fill(selector, value, once)),
    press: wrap("press", (selector, key) => target.press(selector, key, once)),
    setInputFiles: wrap("setInputFiles", (selector, paths) => target.setInputFiles(selector, paths, once))
  };
}

/**
 * One account: a browser context whose pages share the fixture's server, seeded with `overlays`. `run` is one call of the
 * publisher in the task's space, whose pages stay after a stop and close when it finishes.
 */
async function account(t, {options = {}, overlays = OTHERS, deadlines = {}} = {}) {
  if (!browser) {
    t.skip("No compatible local Chromium executable is installed; the Studio must not download one implicitly.");
    return undefined;
  }
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, locale: "en-US", serviceWorkers: "block"});
  t.after(() => context.close());
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "blob:" || url.protocol === "data:") return route.continue();
    const body = url.origin !== "https://streamelements.com" ? undefined
      : ["/dashboard/overlays", "/overlay/new/editor"].includes(url.pathname) ? DASHBOARD
        : /^\/overlay\/[0-9a-f]{24}\/editor$/.test(url.pathname) ? EDITOR : undefined;
    return body ? route.fulfill({status: 200, contentType: "text/html", body}) : route.abort("blockedbyclient");
  });
  await context.addInitScript(({given, key, seed}) => {
    window.__FIXTURE_OPTIONS = given;
    try { if (!localStorage.getItem(key)) localStorage.setItem(key, seed); } catch { /* A widget's sandboxed frame has no storage. */ }
  }, {given: {server: true, ui: "collapsible", defaultWidget: DEFAULT, nameToastMs: 300, ...options}, key: SERVER,
    seed: JSON.stringify({overlays: overlays.map((entry) => ({widgets: [], ...entry})), starts: 0, saveClicks: 0, adds: 0})});
  const watcher = await context.newPage();
  await watcher.goto("https://streamelements.com/dashboard/overlays");
  const faults = {calls: []};
  let pages;
  const runtime = {
    options: {intervalMs: 50, accountMs: 5_000, listMs: 5_000, addressMs: 5_000, layersMs: 5_000, confirmMs: 6_000, ...deadlines},
    defaultWidget: async ({out}) => ({repo: out, commit: commitWidget(DEFAULT, out, "fixture")}),
    taskSpace: async () => {
      pages ??= [await context.newPage()];
      return {
        spaceId: 1,
        page: () => egoPage(pages[0], faults),
        newPage: async () => { pages.push(await context.newPage()); return egoPage(pages.at(-1), faults); },
        finish: async () => {
          for (const opened of pages) await opened.close();
          pages = undefined;
        }
      };
    }
  };
  return {
    faults, watcher,
    firstPage: () => pages[0],
    server: () => watcher.evaluate((key) => JSON.parse(localStorage.getItem(key)), SERVER),
    /** Changes the newest overlay on the server, as another session's Save would. */
    meanwhile: (change) => watcher.evaluate(({key, change: source}) => {
      const server = JSON.parse(localStorage.getItem(key));
      (0, eval)(source)(server.overlays.at(-1));
      localStorage.setItem(key, JSON.stringify(server));
    }, {key: SERVER, change: String(change)}),
    run: (action, folder, approve) => runEgo(runtime, {action, input: join(folder, "request.json"), folder, approve})
  };
}

const NOTE = "---\ntags: SE_Widget\ndescription: A fixture\nstatus: ongoing\nrepo: fixture-repo\nse_link:\n---\n## Specs\nA fixture.\n";
let publications = 0;
/** A publication folder prepared as the publisher does it: a vault with the product's note, and the request bound to it. */
function publication(layers, common = {}) {
  const folder = join(root, `publication-${publications += 1}`);
  const vault = join(folder, "vault");
  const scope = "Projects/Fixture";
  mkdirSync(join(vault, scope), {recursive: true});
  const notePath = join(vault, scope, "Fixture.md");
  writeFileSync(notePath, NOTE);
  writeFileSync(join(folder, "delivery.zip"), "fixture delivery");
  const input = {mode: "create", product: "Fixture", name: "[WIDGET] Fixture", zip: join(folder, "delivery.zip"), noteRepository: "fixture-repo",
    defaultPage: "https://streamelements.com/overlay/0123456789abcdef01234567/editor", destination: {selector: "#account", text: "Fixture account"}, ...common, layers};
  const ready = prepare({input, vault, scope});
  privateJSON(join(folder, "note-plan.json"), ready.note);
  privateJSON(join(folder, "request.json"), ready.request);
  // The vault's writer, as the coordinator calls it: `hash`, then `aplicar` with the literal edit.
  const execute = (_, args) => {
    if (!args.includes("aplicar")) return {status: 0};
    const [edit] = readJSON(args[args.indexOf("aplicar") + 1]).edicoes;
    writeFileSync(notePath, readFileSync(notePath, "utf8").replace(edit.de, edit.para));
    return {status: 0};
  };
  return {
    folder,
    link: () => noteLink(readFileSync(notePath, "utf8")),
    note: (approve) => completeNote({folder, approve, writer: "/fixture/vault_edit.py", execute}),
    checkpoint: () => readJSON(join(folder, "checkpoint.json"))
  };
}

const BOX = {width: 520, height: 176, left: 8, top: 88};
let shared;
/** Two repositories: one widget at the root of its own, two in folders of the other. */
const sources = () => (shared ??= {
  chat: repository("chat", {"": widget("chat")}),
  pack: repository("pack", {"widgets/alerts": widget("alerts"), "widgets/latest": widget("latest")})
});
const oneLayer = (extra = {}) => [{name: "Chat", ...sources().chat, geometry: BOX, ...extra}];
const boxes = (overlay) => Object.fromEntries(overlay.widgets.map(({name, box}) => [name, box]));
const created = (server) => server.overlays.filter((overlay) => overlay.name === "[WIDGET] Fixture" || overlay.name === "Unnamed overlay");
const counts = ({starts, saveClicks, adds}) => ({starts, saveClicks, adds});
async function planned(session, work) {
  const plan = await session.run("plan", work.folder);
  assert.equal(plan.ok, true, JSON.stringify(plan));
  return plan;
}

test("one layer: the publisher creates one overlay with one Save and writes its link in the note, and the same name never creates again", {timeout: chromeTimeout(120_000)}, async (t) => {
  // The one-layer request: the layer's name in the list, its keys beside it.
  const {repo, to} = sources().chat;
  const work = publication(["Custom widget"], {repo, to, geometry: BOX});
  const session = await account(t);
  if (!session) return;
  const plan = await planned(session, work);
  assert.deepEqual(plan.layers, [{name: "Custom widget", commit: to, dir: undefined, geometry: BOX, data: undefined, changedTabs: ["html", "css", "js", "fields"]}]);
  assert.deepEqual(counts(await session.server()), {starts: 0, saveClicks: 0, adds: 0}, "a plan creates nothing");
  const result = await session.run("apply", work.folder, plan.approval);
  assert.equal(result.state, "saved-and-reopened", JSON.stringify(result));
  const server = await session.server();
  assert.deepEqual(counts(server), {starts: 1, saveClicks: 1, adds: 1});
  const [overlay, ...others] = created(server);
  assert.equal(others.length, 0);
  assert.equal(result.editor, `https://streamelements.com/overlay/${overlay.id}/editor`);
  assert.deepEqual(boxes(overlay), {"Custom widget": BOX});
  assert.deepEqual(overlay.widgets[0].fieldData, {eventsLimit: 5}, "a layer with no data keeps the DATA the editor gave it");
  assert.equal(work.note(plan.approval).state, "overlay-and-note-verified");
  assert.equal(work.link(), result.editor);
  // The read-only check behind resume-note.
  assert.equal((await session.run("verify", work.folder, plan.approval)).state, "verified-without-save");
  assert.equal(work.note(plan.approval).state, "already-linked");

  const second = publication(oneLayer());
  assert.equal((await session.run("plan", second.folder)).error, "DUPLICATE_OVERLAY_RECONCILE");
  assert.deepEqual(counts(await session.server()), {starts: 1, saveClicks: 1, adds: 1});
});

test("five layers from two repositories land in order, each with its code, DATA and place, in one overlay with one Save", {timeout: chromeTimeout(240_000)}, async (t) => {
  const {chat, pack} = sources();
  const latest = {...pack, dir: "widgets/latest"};
  const layers = [
    {name: "Chat", ...chat, geometry: {width: 428, height: 1074, left: 1474, top: 0}, data: {}},
    {name: "Latest Follower", ...latest, geometry: {width: 1520, height: 176, left: 8, top: 888}},
    {name: "Latest Cheer", ...latest, geometry: {width: 520, height: 176, left: 986, top: 888}, data: {barEvent: "cheer"}},
    {name: "Custom widget", ...latest, geometry: {width: 520, height: 176, left: 497, top: 888}, data: {size: 40}},
    {name: "Alerts", ...pack, dir: "widgets/alerts", geometry: {width: 552, height: 208, left: -8, top: 872}}
  ];
  const work = publication(layers);
  const session = await account(t);
  if (!session) return;
  const plan = await planned(session, work);
  assert.deepEqual(plan.layers.map(({name, dir, data}) => ({name, dir, data})), [
    {name: "Chat", dir: undefined, data: []}, {name: "Latest Follower", dir: "widgets/latest", data: undefined},
    {name: "Latest Cheer", dir: "widgets/latest", data: ["barEvent"]}, {name: "Custom widget", dir: "widgets/latest", data: ["size"]},
    {name: "Alerts", dir: "widgets/alerts", data: undefined}]);
  assert.deepEqual(Object.keys(readJSON(plan.plan).codes), ["code-1", "code-2", "code-3"], "one code plan per widget");
  const result = await session.run("apply", work.folder, plan.approval);
  assert.equal(result.state, "saved-and-reopened", JSON.stringify(result));
  const server = await session.server();
  assert.deepEqual(counts(server), {starts: 1, saveClicks: 1, adds: 5});
  const [overlay] = created(server);
  assert.deepEqual(overlay.widgets.map(({name}) => name), layers.map(({name}) => name).reverse(), "the first layer is at the bottom");
  assert.deepEqual(boxes(overlay), Object.fromEntries(layers.map((layer) => [layer.name, layer.geometry])));
  const saved = Object.fromEntries(overlay.widgets.map((entry) => [entry.name, entry]));
  assert.deepEqual(saved.Chat.fieldData, {barEvent: "follower", size: 24}, "empty data puts every field at its default");
  assert.deepEqual(saved["Latest Cheer"].fieldData, {barEvent: "cheer", size: 24});
  assert.deepEqual(saved["Custom widget"].fieldData, {size: 40, barEvent: "follower"});
  assert.deepEqual([saved.Chat.js, saved["Latest Cheer"].js, saved.Alerts.js], [widget("chat").js, widget("latest").js, widget("alerts").js]);
  const receipt = readJSON(result.receipt);
  assert.deepEqual(receipt.layers.map(({name, dir, dataHash}) => [name, dir, Boolean(dataHash)]), [["Chat", undefined, true], ["Latest Follower", "widgets/latest", false],
    ["Latest Cheer", "widgets/latest", true], ["Custom widget", "widgets/latest", true], ["Alerts", "widgets/alerts", false]]);
  assert.equal(work.note(plan.approval).state, "overlay-and-note-verified");
  assert.equal(work.link(), result.editor);
});

test("a late account, card list and address are waited for; another account, a partial list and a missing id stop", {timeout: chromeTimeout(180_000)}, async (t) => {
  const late = await account(t, {options: {accountMs: 900, cardsMs: 900, addressMs: 1_500}});
  if (!late) return;
  const work = publication(oneLayer());
  const plan = await planned(late, work);
  const done = await late.run("apply", work.folder, plan.approval);
  assert.equal(done.state, "saved-and-reopened", JSON.stringify(done));

  // The card with the name is among the ones that come last: until then the count and the ids differ.
  const taken = [...OTHERS, {id: "d".repeat(24), name: "[WIDGET] Fixture"}];
  const partial = await account(t, {overlays: taken, options: {partialMs: 1_500}});
  assert.equal((await partial.run("plan", publication(oneLayer()).folder)).error, "DUPLICATE_OVERLAY_RECONCILE");
  const never = await account(t, {overlays: taken, options: {partialMs: 60_000}, deadlines: {listMs: 800}});
  assert.equal((await never.run("plan", publication(oneLayer()).folder)).error, "OVERLAY_LIST_UNCONFIRMED");
  const loading = await account(t, {options: {cardsMs: 60_000}, deadlines: {listMs: 800}});
  assert.equal((await loading.run("plan", publication(oneLayer()).folder)).error, "OVERLAY_LIST_UNCONFIRMED", "no All button is a page still loading");
  const stranger = await account(t, {deadlines: {accountMs: 800}});
  const other = publication(oneLayer(), {destination: {selector: "#account", text: "Another account"}});
  assert.equal((await stranger.run("plan", other.folder)).error, "DESTINATION_NOT_CONFIRMED");

  // An empty account ("All0") may create; its address never comes.
  const lost = await account(t, {options: {noAddress: true}, overlays: [], deadlines: {addressMs: 1_000}});
  const orphan = publication(oneLayer());
  const approved = await planned(lost, orphan);
  const stopped = await lost.run("apply", orphan.folder, approved.approval);
  assert.deepEqual([stopped.error, stopped.stage], ["CREATE_ID_UNCERTAIN_RECONCILE", "START_CREATE"]);
  assert.deepEqual(orphan.checkpoint(), {phase: "create-intent"});
  assert.equal((await lost.run("apply", orphan.folder, approved.approval)).error, "CREATE_ID_UNCERTAIN_RECONCILE");
  assert.deepEqual(counts(await lost.server()), {starts: 1, saveClicks: 0, adds: 0}, "a later apply allocates nothing");
});

test("a panel that names its inputs by a letter or by a label gets the same box, and a menu with no search box the same layer", {timeout: chromeTimeout(180_000)}, async (t) => {
  for (const options of [{axes: "letters", menu: "category"}, {axes: "labels"}]) {
    const session = await account(t, {options});
    if (!session) return;
    const box = {width: 1000, height: 300, left: -12, top: 0};
    const work = publication(oneLayer({geometry: box}));
    const plan = await planned(session, work);
    const result = await session.run("apply", work.folder, plan.approval);
    assert.equal(result.state, "saved-and-reopened", JSON.stringify([options, result]));
    assert.deepEqual(boxes(created(await session.server())[0]), {Chat: box});
  }
});

test("geometry needs one shown, editable input per axis in the open section, and refuses a malformed number", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await account(t);
  if (!session) return;
  const ego = egoPage(session.watcher, session.faults);
  const quick = {geometryMs: 400, intervalMs: 50};
  // An input outside the section has the same name as one of its inputs.
  const show = (inputs, header = "aria-expanded=\"true\" aria-controls=\"panel\"") => session.watcher.setContent(
    `<button ${header}>Position, size and style</button><form id="panel">${inputs}</form><input type="text" aria-label="Width" value="1">`);
  const input = (label, value, extra = "") => `<div><input type="text" aria-label="${label}" value="${value}" ${extra}></div>`;
  const four = (width, extra) => input("Width", width, extra) + input("Height", 180) + input("Left", "-12") + input("Top", 0);
  const spec = {width: 1000, height: 180, left: -12, top: 0};
  await show(four("1,000"));
  await geometry(ego, spec, false, quick);
  for (const [name, html, header] of [["malformed", four("1,00")], ["another value", four("1,001")], ["read-only", four("1000", "readonly")],
    ["hidden", four("1000", "hidden")], ["twice", four("1000") + input("Width", 1000)], ["closed", four("1000"), "aria-expanded=\"false\" aria-controls=\"panel\""]]) {
    await show(html, header);
    await assert.rejects(geometry(ego, spec, false, quick), /^Error: GEOMETRY_UNCONFIRMED$/, name);
  }
});

test("a panel drawn again between the mark and the write is marked and written again, and one that never keeps a value stops", {timeout: chromeTimeout(60_000)}, async (t) => {
  const session = await account(t);
  if (!session) return;
  const page = session.watcher;
  const spec = {width: 1000, height: 180, left: -12, top: 0};
  const quick = {geometryMs: 400, intervalMs: 50};
  // New inputs with the values the panel had: neither the mark nor what was typed is kept.
  const draw = () => page.evaluate(() => {
    document.getElementById("panel").innerHTML = [["Width", 290], ["Height", 180], ["Left", -12], ["Top", 0]]
      .map(([label, value]) => `<div><input type="text" aria-label="${label}" value="${value}"></div>`).join("");
  });
  const width = () => page.evaluate(() => document.querySelector("[aria-label=Width]").value);
  await page.setContent("<button aria-expanded=\"true\" aria-controls=\"panel\">Position, size and style</button><form id=\"panel\"></form>");
  for (const [action, times, fills] of [["fill", 1, 2], ["press", 1, 2], ["fill", Infinity, 3]]) {
    const faults = {calls: []};
    const ego = egoPage(page, faults, 300);
    let drawn = 0;
    const redrawn = {...ego, [action]: async (...args) => {
      if ((drawn += 1) <= times) await draw();
      return ego[action](...args);
    }};
    await draw();
    const writing = geometry(redrawn, spec, true, quick);
    if (times === 1) await writing;
    else await assert.rejects(writing, /^Error: GEOMETRY_UNCONFIRMED$/);
    assert.equal(await width(), times === 1 ? "1000" : "290", action);
    assert.equal(faults.calls.filter((name) => name === "fill").length, fills, action);
  }
});

test("a stop before the Save starts over in a new page of the same overlay, and a layer found there stops it with nothing written", {timeout: chromeTimeout(240_000)}, async (t) => {
  const session = await account(t);
  if (!session) return;
  const work = publication([...oneLayer(), {name: "Alerts", ...sources().pack, dir: "widgets/alerts", geometry: {...BOX, left: -8}}]);
  const plan = await planned(session, work);
  // The second layer's upload fails: both layers are in that page only, never on the server.
  let uploads = 0;
  session.faults.lose = (name, selector) => (name === "setInputFiles" && selector === "#se-editor-update-files" && (uploads += 1) === 2 ? "before" : undefined);
  const stopped = await session.run("apply", work.folder, plan.approval);
  assert.deepEqual([stopped.error, stopped.stage], ["UPLOAD_REFUSED", "LAYER_2"], "a named stop, never Ego's own message");
  assert.equal(work.checkpoint().phase, "created");
  assert.equal((await session.run("verify", work.folder, plan.approval)).error, "PUBLICATION_NOT_VERIFIED");
  // The page left behind is not navigated: it still holds its unsaved layers while the new one adds its own.
  const left = session.firstPage();
  let kept;
  session.faults.lose = (name) => { if (name === "dblclick") kept ??= left.evaluate(() => window.__fixture.widgets.length); };
  const result = await session.run("apply", work.folder, plan.approval);
  assert.equal(result.state, "saved-and-reopened", JSON.stringify(result));
  assert.equal(await kept, 2);
  const server = await session.server();
  assert.deepEqual({starts: server.starts, saveClicks: server.saveClicks}, {starts: 1, saveClicks: 1});
  assert.deepEqual(created(server).map((overlay) => boxes(overlay)), [{Alerts: {...BOX, left: -8}, Chat: BOX}]);

  // The same kind of stop, but someone saved a layer in the overlay meanwhile.
  const other = await account(t);
  const second = publication(oneLayer());
  const approved = await planned(other, second);
  other.faults.lose = (name) => (name === "setInputFiles" ? "before" : undefined);
  assert.equal((await other.run("apply", second.folder, approved.approval)).ok, false);
  other.faults.lose = undefined;
  await other.meanwhile((overlay) => {
    overlay.widgets = [{name: "Mine", html: "", css: "", js: "", fields: "{}", fieldData: {}, box: {width: 1, height: 1, left: 0, top: 0}}];
  });
  const seen = await other.server();
  other.faults.calls.length = 0;
  assert.equal((await other.run("apply", second.folder, approved.approval)).error, "CREATE_OVERLAY_NOT_EMPTY_RECONCILE");
  assert.deepEqual(other.faults.calls, ["goto"], "nothing was clicked or written");
  assert.deepEqual(await other.server(), seen);
});

test("a click whose answer is lost is never repeated: the new layer and the Save are only waited for", {timeout: chromeTimeout(180_000)}, async (t) => {
  // The editor saves and never says so, while the "Saved!" of the name stays on screen all along.
  const session = await account(t, {options: {quiet: true, nameToastMs: 600_000}, deadlines: {confirmMs: 1_500}});
  if (!session) return;
  const work = publication(oneLayer({data: {size: 40}}));
  const plan = await planned(session, work);
  let clicks = 0;
  // The menu, then its item: that second click lands and its answer is lost.
  session.faults.lose = (name) => (name === "click" && (clicks += 1) === 2 ? "after" : undefined);
  const stopped = await session.run("apply", work.folder, plan.approval);
  assert.deepEqual([stopped.error, stopped.stage], ["SAVE_NOT_CONFIRMED_NO_RETRY", "SAVE"], "the name's own Saved! confirms nothing");
  assert.equal(work.checkpoint().phase, "save-intent");
  assert.deepEqual(counts(await session.server()), {starts: 1, saveClicks: 1, adds: 1});
  const result = await session.run("apply", work.folder, plan.approval);
  assert.equal(result.state, "already-applied", JSON.stringify(result));
  assert.equal(work.checkpoint().phase, "publication-verified");
  assert.deepEqual(counts(await session.server()), {starts: 1, saveClicks: 1, adds: 1});
  assert.equal(work.note(plan.approval).state, "overlay-and-note-verified");

  // Past the save intent, an overlay that is not the approved one stops, still with no other Save.
  await session.meanwhile((overlay) => { overlay.widgets[0].box.left += 1; });
  assert.equal((await session.run("verify", work.folder, plan.approval)).error, "GEOMETRY_UNCONFIRMED");
  await session.meanwhile(({widgets: [chat]}) => { chat.box.left -= 1; chat.fieldData.size = 41; });
  const {error, keys} = await session.run("apply", work.folder, plan.approval);
  assert.deepEqual([error, keys], ["PERSISTENCE_INCONCLUSIVE_NO_RETRY", ["Chat: data"]]);
  await session.meanwhile((overlay) => { overlay.widgets.push({...overlay.widgets[0], name: "Another"}); });
  assert.equal((await session.run("apply", work.folder, plan.approval)).error, "PERSISTENCE_INCONCLUSIVE_NO_RETRY");
  assert.equal((await session.server()).saveClicks, 1);
});
