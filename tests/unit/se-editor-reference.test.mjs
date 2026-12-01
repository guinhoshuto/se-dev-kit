import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

// On 2026-11-30 a launch had to create its product overlay: the agent searched the notes for how, New overlay opened
// the editor in a tab outside the extension's tab group, the next action failed until the tab context was read again,
// and the report said an editor tab might have been left open, without checking (#64).
const skill = resolve(import.meta.dirname, "../../skills/se-widget-studio");
const reference = readFileSync(resolve(skill, "references/se-editor-update.md"), "utf8");

const section = (title) => {
  const parts = reference.split(/^(?=## )/m);
  const found = parts.find((part) => part.startsWith(`## ${title}\n`));
  assert.ok(found, `references/se-editor-update.md has no section "${title}"`);
  return found;
};

test("the reference creates a product overlay from the default code with the update's steps, and SKILL.md links it", () => {
  const create = section("Create a product overlay");
  for (const step of [
    "se-editor-default.mjs --page",
    "se-editor-plan.mjs --repo <scratchpad>/se-default",
    "New overlay",
    "`[WIDGET] <product>`",
    "Custom widget",
    "seEditor.attach()",
    "await seEditor.files()",
    "await seEditor.apply()",
    "await seEditor.scan()",
    "await seEditor.done()",
    "Position, size and style",
    "[Save once, then reload the same tab](#save-once-then-reload-the-same-tab)",
  ]) {
    assert.ok(create.includes(step), `the create section never says ${step}`);
  }
  assert.match(create, /\bSave\b[^.]*\bonce\b|\bone Save\b/);
  const link = "(references/se-editor-update.md#create-a-product-overlay)";
  assert.ok(readFileSync(resolve(skill, "SKILL.md"), "utf8").includes(link), `SKILL.md never links ${link}`);
});

test("after New overlay the create steps read the tab context again and keep the tab group's tab open", () => {
  const create = section("Create a product overlay");
  const click = create.indexOf("Click New overlay by ref.");
  assert.ok(click >= 0, "the create section never clicks New overlay");
  const after = create.slice(click);
  assert.match(after, /New overlay opens the editor in a new tab, outside the extension's tab group/);
  const reread = after.search(/Read the tab context again \(`tabs_context_mcp`\) before the next action/);
  assert.ok(reread >= 0, "after New overlay, the tab context is not read again before the next action");
  assert.ok(reread < after.indexOf("Start (by ref)"), "the tab context is read again only after Start");
  assert.match(after, /Keep the overlays tab open until \[Close the tabs\]\(#close-the-tabs\)/);
});

test("the last step lists the tabs, closes each one the task opened one at a time, and the report says how many", () => {
  const close = section("Close the tabs");
  assert.match(close, /^9\. List the tabs \(`tabs_context_mcp`\), then close each tab this task opened, one at a time/m);
  assert.match(close, /list the tabs again after each close/);
  assert.match(close, /how many tabs the task opened and how many it closed/);
  const create = section("Create a product overlay");
  const steps = [...create.matchAll(/^(\d+)\. (.*)$/gm)];
  assert.match(steps.at(-1)[2], /^\[Close the tabs\]\(#close-the-tabs\)/, "the create section's last step is not Close the tabs");
  assert.match(create.slice(steps.at(-1).index), /how many tabs the task opened and how many it closed/);
  assert.match(section("Report"), /how many tabs the task opened and how many it \[closed\]\(#close-the-tabs\)/);
});
