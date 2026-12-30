// What the tests that run the publisher (runEgo) end to end share: hand-written stand-ins for the StreamElements dashboard,
// creation page and overlay editor, served at their real addresses with every other request blocked. The "server" is a
// localStorage record, so it survives reloads and is shared by the task's tabs.
import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {after, before} from "node:test";

import {closeStudioBrowser, detectBrowser, launchStudioBrowser} from "../../dist/capture/browser.js";
import {commitWidget} from "../../skills/se-widget-studio/scripts/se-editor-default.mjs";
import {runEgo} from "../../skills/se-widget-studio/scripts/se-editor-ego.mjs";
import {egoEvaluate, egoRuntime} from "../fixtures/se-editor/ego-runtime.mjs";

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
export const OTHERS = [{id: "f".repeat(24), name: "[WIDGET] Another"}, {id: "e".repeat(24), name: "Fixture of mine"}];

/**
 * The part of Ego's Page the publisher uses, on a Playwright page: a selector must match exactly one element. `calls`
 * keeps every action, and `lose` makes one fail with a raw message, "before" it runs or "after" it did.
 */
export function egoPage(target, faults, timeout = 5_000) {
  const wrap = (name, run) => async (...args) => {
    faults.calls.push(name);
    const lost = faults.lose?.(name, ...args);
    if (lost === "before") throw new Error("Ego: raw failure before");
    await run(...args);
    if (lost === "after") throw new Error("Ego: raw failure after");
  };
  const once = {strict: true, timeout};
  return {
    evaluate: egoEvaluate((...args) => target.evaluate(...args)),
    goto: wrap("goto", (url) => target.goto(url)),
    click: wrap("click", (selector) => target.click(selector, once)),
    dblclick: wrap("dblclick", (selector) => target.dblclick(selector, once)),
    fill: wrap("fill", (selector, value) => target.fill(selector, value, once)),
    press: wrap("press", (selector, key) => target.press(selector, key, once)),
    setInputFiles: wrap("setInputFiles", (selector, paths) => target.setInputFiles(selector, paths, once))
  };
}

/** A test file's browser and temporary folder, opened and removed by its own hooks, with the helpers that use them. */
export function editorAccounts(prefix) {
  let browser;
  let root;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), prefix));
    const detection = await detectBrowser();
    if (detection.executablePath) ({browser} = await launchStudioBrowser({browserPath: detection.executablePath}));
  });

  after(async () => {
    if (browser) await closeStudioBrowser(browser);
    if (root) rmSync(root, {recursive: true, force: true});
  });

  /**
   * A widget repository on origin, one commit per version: each version holds these widgets, {"": code at the root,
   * "widgets/x": code}. `to` is the last commit and, with more than one, `from` the first.
   */
  function repository(name, ...versions) {
    const repo = join(root, name);
    mkdirSync(repo);
    const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]).toString().trim();
    git("init", "-q");
    const commits = versions.map((folders) => {
      for (const [dir, code] of Object.entries(folders)) {
        mkdirSync(join(repo, dir), {recursive: true});
        for (const [tab, file] of Object.entries(FILES)) writeFileSync(join(repo, dir, file), code[tab]);
      }
      git("add", "-A");
      git("commit", "-q", "-m", "widget");
      return git("rev-parse", "HEAD");
    });
    const to = commits.at(-1);
    git("update-ref", "refs/remotes/origin/main", to);
    return {repo, ...(commits.length > 1 ? {from: commits[0]} : {}), to};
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
    const runtime = egoRuntime(async () => {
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
    }, {
      options: {intervalMs: 50, accountMs: 5_000, listMs: 5_000, addressMs: 5_000, layersMs: 5_000, confirmMs: 6_000, ...deadlines},
      defaultWidget: async ({out}) => ({repo: out, commit: commitWidget(DEFAULT, out, "fixture")})
    });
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

  return {folder: () => root, repository, account};
}
