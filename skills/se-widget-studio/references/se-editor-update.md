# Update a sold widget's overlay

Normal operation now uses [Ego publication](se-editor-ego.md#ego-publication). This manual procedure remains for diagnosis and recovery; it grants no additional authorization.

The overlay behind a sold widget's StreamElements link, the product's overlay that buyers import, moves to a new commit in the real StreamElements overlay editor (`https://streamelements.com/overlay/<id>/editor`), through a browser tool's page-script runner (`javascript_tool` in Claude in Chrome). Never on the Studio's private editor: the page scripts refuse any page that is not a StreamElements overlay editor, and the `open-editor` rule in SKILL.md stands. Four versioned files in `scripts/` do the work, and none is ever retyped:

| File | Runs | Does |
|---|---|---|
| `se-editor-plan.mjs` | Node, on the widget repository | the plan: each code tab's SHA-256 at both commits, the template of each JS or CSS tab with `{{field}}` placeholders, the new FIELDS labels, and the new files for the upload |
| `se-editor-load.js` | in the editor tab, before a page script | the loader, the only one whose text goes in a call: it adds a file input, and `seEditorLoad()` runs the page scripts uploaded to it |
| `se-editor-read.js` | in the editor tab, before the approval and after the reload | reads only: the layer names, each canvas widget's JS and CSS against the plan, the labels in the field panel |
| `se-editor-update.js` | in the editor tab, after the approval | for each layer: opens its code editor and the HTML, CSS, JS, and Fields tabs, writes, clicks Done; and [one field's value](#write-one-fields-value), by its label |

Every call evaluates to a JSON string. The scripts read no input's value (one of them is the overlay's link for OBS, with its key), but for `readField` and `setField`, which read only a field's own input; they never click Save. Only the Ego modes open the Data tab: besides [Update](se-editor-ego.md#a-default-that-changed), which compares and may move a changed default, the [data mode](se-editor-ego.md#data) and [export mode](se-editor-ego.md#export). The data mode calls `readData` and `writeData` to replace a theme and returns only key names, key counts and hashes. The export mode uses `exportLayer` to download all five tabs privately. Never call it manually.

A new product's overlay is [created](#create-a-product-overlay) with the same page scripts, its old code being the default Custom widget's.

## Load a page script

No call carries a page script's text: each is 12 to 20 KB, and seven pastes on three updates cost 99,438 characters on 2026-11-03. Three calls load them instead, and what they define lasts until the tab reloads:

1. Read `se-editor-load.js` (under 1,000 characters) and pass its text as the call's code. It answers `{ok: true, label}`, and on a page that is no overlay editor it adds nothing.
2. `find` the input labelled `se-editor-load files`, and upload `<skill>/scripts/se-editor-read.js`, `se-editor-update.js`, or both with the browser tool's file upload, in a call of its own: inside `browser_batch` it failed with "Couldn't determine which page this action targets". The upload took the path `~/.claude/skills/se-widget-studio/scripts/` on 2026-11-05 and refused it on 2026-11-12 ("only files this session is allowed to read"): copy the page scripts to the session's scratchpad first and upload the copies.
3. `await seEditorLoad()` runs each uploaded page script in the page, `se-editor-read.js` first, whichever order they came in, and answers as the last script does: `{ok: true, version, calls}`, or the first refusal. The input leaves once they have run. Any other file it ignores, and with no page script uploaded it answers `ok: false`.

The loader evaluates the files' text, which a Content Security Policy without `unsafe-eval` would forbid. The editor has none: on the test overlay on 2026-11-05 no header and no `meta` set one, and the loader defined both page scripts, also after a reload. If `seEditorLoad()` ever throws an `EvalError`, nothing was defined and the editor has gained a policy: say so in the report, and pass the file's text as the call's code instead.

Through a Stateroom browser tab instead of Claude in Chrome, `panel eval --text-file` takes at most 16,000 characters: `se-editor-update.js` goes through the loader, uploaded with `panel act upload @eN --file` (se-auto-inc-bar, 2026-11-18). `panel activate --tab <id>` keeps that tab rendering at full size out of view, so timers do not stall. The widget iframe is cross-origin and `panel network capture` listed none of its requests: a widget sound is confirmed only by ear, by the owner, in that tab.

The code editor's dialog was found redesigned on 2026-11-11 (the script had last written through the old one on 2026-11-03): the AngularJS Material `md-dialog.code-editor-dialog`, with `li.md-nav-item[name]` tabs and an `.exit-code-editor` Done button, became a React `[role="dialog"]` holding a Monaco editor, with `button[role="tab"]` tabs (HTML, CSS, JS, Fields, Data) and a `button` that reads "Done". When measured on 2026-11-11 it left the page once Done returned, but a closing dialog can still be in the page for a moment, so only one that is on screen counts as open. `se-editor-update.js` finds both: `dialog()` takes the old dialog, else a `[role="dialog"]` that holds a `.monaco-editor` and is on screen, and `tabButton` and `doneButton` do the same for the tabs and Done. If StreamElements redesigns it again, `run` answers "Open Editor did not open the code editor" and `scan` answers "No code editor is open" while the dialog is on the screen: read the new dialog's markup in the tab, change those three finders in `se-editor-update.js`, and prove it on the test overlay before any sold one.

The layer panel's markup changes with StreamElements' builds, for every overlay at once, not overlay by overlay: on 2026-11-30 a new build left `labels()` with "No field panel is shown" and `layers()` with "No layer is listed" on a new product overlay, and the test overlay showed the same markup on 2026-12-01 (#65). When a call answers either while the panel is on screen, read the current public bundle first (the `/overlay/assets/index-*.js` the editor page names, fetched with `curl`, no sign-in) for `toggle expand state` and `Select widget`, then prove the change on the test overlay.

## Before the approval

1. Plan, on the widget repository, from the commit the overlay has (the product note or the previous update says which) to the new one, into a new folder of the session's scratchpad (the browser tool's file upload reads only what the session can read):

   ```sh
   node <skill>/scripts/se-editor-plan.mjs --repo <widget repository> --from <old commit> --to <new commit> --out <scratchpad>/se-update-<new commit>
   ```

   It reads the two commits, never the working tree, and prints the plan JSON, which goes to the page twice.

   For a build in a subfolder of the repository (a customer's, like se-wheel's `ashlychalupnik/`), add `--dir <subfolder>`, its path from the repository root, and keep `--repo` on the repository's top folder: pointed at the subfolder, the plan refuses and names `--dir`. `--from` and `--to` are commits of the repository, and the plan refuses a commit without the widget in that subfolder.

   A new layer's old code is the default Custom widget, renamed in each build (`MZ` 2026-11-13, `aW` 2026-11-21): `scripts/se-editor-default.mjs` finds it by content, commits it to a new scratch repo, and its `--help` says how to plan from there. No match: StreamElements changed it; say so (se-auto-inc-bar, 2026-11-13).

   The canvas shows each widget's JS and CSS with every `{{field}}` placeholder filled with the field's value, and also every single-brace `{field}` whose `field` is a FIELDS key: se-dreamychat's `color: ${fontColor};`, in a JS template literal, showed in the canvas as `color: $rgb(242, 242, 242);` (2026-10-27). So for a JS or CSS tab whose code has either at a commit, the plan carries that commit's template, the literal pieces between the placeholders, and the canvas recognizes the commit by those pieces in order, whatever the values ([#9](https://github.com/guinhoshuto/se-dev-kit/issues/9)). `seEditor.use()` lists those tabs under `placeholders`.
2. Open the overlay's editor link (the note's `se_link`) in one tab, in front: timers stall in a background tab, so the writing script refuses to run there.
3. [Load](#load-a-page-script) `se-editor-read.js`, then `seEditor.use(<plan>)`, `seEditor.layers()`, and `await seEditor.canvas()`. For each widget in the canvas, `canvas()` says whether its JS and CSS are the old commit's (`OLD`), the new one's (`NEW`), or neither (`OTHER`). `OTHER` where `OLD` was expected means the overlay is not on `--from`: plan from the commit it has, or ask. `UNVERIFIABLE` is code that, once its placeholders are filled, fits both commits, because they differ only right next to a placeholder (`{{size}}` becoming `{{size}}px`): the canvas cannot tell them apart, and the hash check of the code editor's tabs before Done decides. Nothing has been clicked or changed yet.

## One approval for every widget

Ask once, in one AskUserQuestion box: name the product note the link comes from, every layer that changes, the two commits, and the tabs that change, and say that DATA stays as it is and that one Save follows (to replace a layer's DATA, a theme, use the Ego [data mode](se-editor-ego.md#data) instead). Ask the owner, in the same box, to reload any tab of theirs open on this overlay: a tab opened before the Save keeps the old code, and a Save there undoes this one. Nothing in the editor changes before the answer.

## Write every widget

4. [Load](#load-a-page-script) `se-editor-update.js`, then `seEditor.attach()`, which adds a file input labelled `se-editor-update files`. Find it by that label and upload every path in the plan's `upload` with the browser tool's file upload. `await seEditor.files()` checks each file against the plan.
5. `await seEditor.run([<every layer the approval named>])`. For each layer in turn it selects it, opens its code editor, opens the HTML, CSS, JS, and Fields tabs (a tab's code exists only once the tab has opened), and compares each tab's SHA-256 with the plan, FIELDS as parsed JSON because StreamElements reformats them when it saves. A tab with neither commit's code stops the run, with nothing written to that widget and its code editor left open. Otherwise it writes each tab that has the old code, checks the hash after writing (any other result puts back every tab it wrote and stops), clicks Done, and waits until one more widget in the canvas shows the new JS or CSS (or, for code that fits both commits, reads `UNVERIFIABLE`).
   - `ok: true` with `left: 0` means every widget in the canvas has the new JS and CSS. A `left` above 0 is a widget still on the old commit: a layer not named, or one the editor did not open. Find it before the Save.
   - The canvas proves only JS and CSS, so read the four tabs back for the first widget written (on 2026-11-11 this proved all four, on the test overlay of se-wheel's Ashley build, before the Save): `await seEditor.open(name)`, `await seEditor.scan()` (all four tabs `NEW`), then `await seEditor.done()`. Do it before the Save.
   - When `run` cannot select or open a layer (no Open Editor button, a name that two layers share), open that layer's code editor by ref (`find`, then a click on the ref, never by coordinates), then `await seEditor.apply()` and `await seEditor.done()`. `await seEditor.scan()` reads the tabs without writing.
   - Since the 2026-11 redesign, `run`, `open`, `readField`, `setField` open a closed Settings (one section shows at a time, kept in the tab, not saved: editor JS, 2026-11-22) and use its markup; 2026-11-17 and -21's "no Open Editor button" and "no field panel" were old selectors (#56). In the build seen 2026-11-30 a closed section leaves the page, the layer list with Layers: each call opens Layers to pick its layer, then Settings (#65).
   - With more than about eight widgets, split the names across several `run` calls, so that no call nears the tool's time limit.

## Check the labels before the Save

6. When FIELDS changed, run `seEditor.labels()` with a widget selected (after `run`, the last one is). Each label that the plan lists as new or reworded reads `whole`, or `cut` when it is wider than its box or runs past the panel's edge, each with its box's `width` against its `room`, and `panel.overflow` is false. A media picker's label (an image, video, or sound field) is the legend of its field set, not a field-label, and is measured the same way since [#70](https://github.com/guinhoshuto/se-dev-kit/issues/70); it wraps where a field-label is cut. A label in a closed group reads `closed group, fits` or `closed group, too wide`, an estimate: `await seEditor.measureInGroup('<label>')` opens that group by its own control, measures the label, and closes the group again, since open groups are saved with the overlay (`restored: true`; with `restored: false` do not Save). Where it answers `clicked: false`, open the group by its arrow, measure again, and close it by hand. With Settings closed it says so: click its ref, call again. Report every `cut` label, every overflow, and any other visual anomaly before the Save; an update with an anomaly has not passed.

   For repeated captions, pass the matching entry's `target` from the `labels()` result to `await seEditor.measureInGroup(target)`. It identifies the field by key, group, type and text. Check each group separately. A button field is measured on its button, without pressing it.

   A label that `labels()` answers `not found` for while it shows: measure it by its text instead, each leaf element whose `textContent` is the label, with `scrollWidth` against `clientWidth` and its right edge against its parent's, and say in the report that `labels()` missed it.

## Save once, then reload the same tab

7. Say what is about to be saved, then click Save once (by ref). The Save went through when the overlay's PUT answers 200 in the network log, or when "Saved!" shows. Claude in Chrome's network log kept the PUT `pending` for seconds after it ended on 2026-11-17: the page's Resource Timing says it, `performance.getEntriesByType("resource")` filtered on `kappa/v2/overlays/`, mapped to `responseStatus` and times only (a result with the URL comes back `[BLOCKED: Cookie/query string data]`).
8. Check in the same tab: navigate it to the editor URL again, never with `force`. A navigation the page holds back means it still has unsaved changes: stop and report. After the reload, [load](#load-a-page-script) `se-editor-read.js` again, then `seEditor.use(<plan>)` and `await seEditor.canvas()`: `ok: true`, with every widget `NEW`, confirms the saved JS and CSS. A widget `UNVERIFIABLE` here is confirmed only by the hash check before Done, not by the canvas: say so in the report. HTML and FIELDS were checked by their hash before Done; after a FIELDS change, run `seEditor.labels()` again.

## Close the tabs

9. List the tabs (`tabs_context_mcp`), then close each tab this task opened, one at a time, and list the tabs again after each close: closing an editor tab through the extension has timed out and taken its tab group along. Close a tab outside the extension's tab group (the editor that New overlay opens) while the group still has another tab: closing a group's last tab removes the group, and the extension then no longer reaches a tab outside it (2026-11-30). No tab the task opened stays open: one that does not close is named in the report, by its title and editor link (never the OBS link), for the owner to close. The report says how many tabs the task opened and how many it closed.

   Before closing an editor tab where nothing was to change (only `labels()`, `layers()`, `canvas()`, or `readField`), read its Undo button, `document.querySelector('[aria-label^="Undo"]').disabled`: `true` means the overlay holds no change; opening sections and selecting layers left it `true` on the test overlay on 2026-12-01. `false` means something changed: do not close the tab or Save, and report it. A Done enables Undo even when nothing changed (seen on 2026-12-07 after only opening a code editor and reading it), so after a Done, `false` does not prove a change: read Undo before the first Done.

## Write one field's value

To save one field's value in a real overlay, use the Ego [field mode](se-editor-ego.md#field): one plan, the owner's Save approval, one apply that writes, saves once and reads the field back, with no Claude in Chrome extension. The page-script steps below are the diagnostic path, and the path with the extension, when the field mode stops or for a value that is not saved.

For example values in a customer build tested on an overlay, or any other value in a widget's fields, with no plan and no new commit. Use the test overlay, or the overlay the owner named: a product's overlay is touched only when the owner asks for it by name. Open its editor in one tab, in front, and [load](#load-a-page-script) `se-editor-read.js` and `se-editor-update.js` together, skipping `seEditor.use()`.

```js
await seEditor.readField('Mystery items', 'Custom widget 1')
await seEditor.setField('Mystery items', '$10[$5 FEE], $20', 'Custom widget 1')
```

- The third argument (the second for `readField`) is the layer's name, and may be left out only on an overlay with one layer. A layer not yet selected gets selected, and the call waits for the layer list to mark it: the list marks a layer last, after its fields show (43 to 69 ms after the click, measured on 2026-11-05), and until then it still names the previous layer.
- `setField` answers `{ok: true, layer, label, old, value}`, with `value` as the field shows it (`1,500` for 1500). Keep `old`: it is what the owner gets back if the example goes. A value the editor shows differently (a number above the field's `max`) answers `ok: false` with `shown`, and the old value put back; `restored: false` means it did not come back, and then nothing may be saved.
- The label is the field's whole label, as the panel shows it, or the call says no field has it and changes nothing. So does a field hidden now by a visibility condition in its FIELDS. Two fields with one label are refused.
- Only a field with one text or number input (text, textarea, number, slider, and any type the editor shows as a plain input) is read or written; a dropdown, a checkbox, a color, a font, or an asset is refused, as are a password, hidden, or read-only input. Set those by hand or in DATA.
- Each call looks only inside a custom widget's fields (`.widget-form custom-widget-fields-group`, or since the redesign the `[data-slot="field"]` rows of the open Settings section), never `.widget-form` alone: the panel with the overlay's link for OBS, with its key, has that class too. A value holding such a link answers as `/overlay/<id>/<key>`, and the field keeps what it holds.
- Neither call clicks a group: a closed group keeps its inputs in the page, and a group left open would be saved with the overlay. A closed Settings gets opened (not saved). The redesigned editor draws the field panel again after either call, and a group that was open shows closed (seen 2026-12-09): a hand click on a field in a group (a checkbox) comes after opening that group again by its `button[data-slot="accordion-trigger"]`, and the group is closed after it; a label in it is measured with `measureInGroup`, which does both.

The value lives in the open tab until a Save: neither call clicks it. Saving needs the owner's request: say what is about to be saved (each label, old and new), then follow [Save once, then reload the same tab](#save-once-then-reload-the-same-tab), and confirm with `readField` after the reload, loading both scripts again. Without a Save, closing the tab drops the values. A tab that does not close through the extension still holds them, and a Save there would keep them: tell the owner to close it. Report it as a real StreamElements change, separate from any Studio simulation; the overlay's link and its key stay out of the report.

## Add a layer to an overlay

**A widget added to an overlay that has others lands in front of them all.** Double-click its row in Layers to rename it, then drag the row with the mouse, in small steps, down to its place: the list has no context menu. Done through Ego on 2026-12-23, on a test overlay of seven layers (se-sunday-groove): its order, sizes and code read back right after one Save.

Check the [Ego profile](se-editor-ego.md#ego-profile) with `await profiles()`. Use `Default` unless the owner names another listed ID. Check `await listTaskSpaces()` for the task name.

- For a new space, run `await createTaskSpace(name, {profileId: "Default"})`, substituting the owner's chosen ID if needed.
- To resume, compare the space's `profileId` with the chosen ID. Stop if they differ. If they match and the space is still under your control, run `await useTaskSpace(name)`. For a change of ownership, follow the ego-browser handoff instructions. Ego 2.3.1 rejects `profileId` for an existing space.

The Ego [Create](se-editor-ego.md#create) never touches an overlay that has layers. Add one there with ego-browser rounds on the functions of `scripts/se-editor-transaction.mjs` in one task page, after the owner's yes to the overlay, the layer's name, commit, place in the list, geometry and changed values:

1. Plan the layer's code from the default widget's commit, as in [Create a product overlay](#create-a-product-overlay). `--dir` reads the folder at both commits, so for a widget in a folder commit the default widget's four files there first (`commitUnder()` of `se-editor-default.mjs`) and pass that commit as `--from`.
2. Open the editor, `load(page)`, and note the layer names from the top (`seEditor.layers()`), with each layer's code, DATA and geometry. Take the DATA from the read-only [Export](se-editor-ego.md#export).
3. `addLayer(page, name, <the names, top to bottom>)` adds and renames it; `geometry(page, {width, height, left, top}, true)` places it while it is selected.
4. Drag its row to its place and read the list again: only the new layer moved.
5. `writeLayer(page, {name, code: <the plan>, data: {themeText: "<JSON text>"}})` writes the four tabs (`use`, `attach`, `files`, `open`, `apply`, `done`), then the values that leave their default; every other field goes to its default.
6. Read all of it back: the list, and every layer's code, DATA and geometry, the ones that were there equal to step 2.
7. `saveOnce()` with a checkpoint on disk, once, then the same reading in the reopened editor. A Save whose answer was lost is only read back.

## Report

Name the product note and the overlay's editor link (never the OBS link, which carries the key), each widget with what happened to each tab (`written` or `already new`), the two commits, the Save's answer, the result of the check after the reload, and how many tabs the task opened and how many it [closed](#close-the-tabs). Report it as a real StreamElements change, separate from any Studio simulation.

## Create a product overlay

A new product's StreamElements link needs an overlay of its own, the one buyers import. It is created in the owner's account on the owner's request for this product (a launch request that names the overlay counts); otherwise ask once, in one AskUserQuestion box, naming the product note, the overlay's name, the commit, and the one Save. A product note with a `se_link` already has its overlay: [update](#before-the-approval) that one instead.

1. Plan from the default code to the commit the delivery zip comes from. `se-editor-default.mjs` fetches any overlay's editor page without signing in (the test overlay's will do):

   ```sh
   node <skill>/scripts/se-editor-default.mjs --page <an overlay editor link> --out <scratchpad>/se-default
   git -C <scratchpad>/se-default fetch -q --no-tags <widget repository> <full commit>
   node <skill>/scripts/se-editor-plan.mjs --repo <scratchpad>/se-default --from <printed commit> --to <full commit> --out <scratchpad>/se-create-<commit>
   ```

2. Open `https://streamelements.com/dashboard/overlays` in the tab group's tab, in front, and `find` the name `[WIDGET] <product>`: if it is listed, ask before making a second one. Click New overlay by ref.

   **New overlay opens the editor in a new tab, outside the extension's tab group** (`/overlay/new/editor?er=1`). Read the tab context again (`tabs_context_mcp`) before the next action, take the new tab's id from it, and count that tab among the ones this task opened. Keep the overlays tab open until [Close the tabs](#close-the-tabs): the group lives in it, and the extension reaches the new tab only while the group lives. On 2026-11-30 the overlays tab was closed first: the group went with it, the next action failed with "Couldn't determine which page this action targets", the work went on in a second editor tab of a new group, and the first one stayed open in the owner's Chrome, out of the extension's reach.
3. The new tab asks for the overlay's resolution, 1080p already chosen: Start (by ref) creates the overlay, and the tab's URL takes its id. `https://streamelements.com/overlay/<id>/editor` is the product's editor link, the note's `se_link`.
4. Name it `[WIDGET] <product>`, the product note's name (`[WIDGET] Date Countdown`, `[WIDGET] Streaming Bingo Widget`): triple-click the `Overlay name` box by ref, type the name, press Enter, with no `cmd+a` (it left the name wrong on 2026-11-30). Read back that one input, `document.querySelector('input[aria-label="Overlay name"]').value`, never every input: one of them holds the overlay's link for OBS, with its key.
5. Add Widget, Static / Custom, Custom widget, each found by `find` and clicked by ref: the overlay gets one layer, `Custom widget`, 290×180 at (0, 0), selected, with the default code.
6. [Load](#load-a-page-script) `se-editor-read.js` and `se-editor-update.js` together, then `seEditor.use(<plan>)` and `await seEditor.canvas()`: one widget, `OLD`. `seEditor.layers()` lists only while the Layers section is open, and never clicks; with one layer it is not needed.
7. As in [Write every widget](#write-every-widget): `seEditor.attach()`, upload every path in the plan's `upload`, and `await seEditor.files()`. Then click the layer's Open Editor by ref, and `await seEditor.apply()`, `await seEditor.scan()` (all four tabs `NEW`), `await seEditor.done()`, and `await seEditor.canvas()` (`NEW`).
8. Size and position, in the layer's "Position, size and style" section: triple-click Width, Height, Left, and Top by ref, type each value, press Tab, and check them on screen. The size is the layer the widget's `ETSY_LISTING.md` tells buyers to make, placed inside the 1920×1080 canvas (Streaming Bingo Widget, 720×1060 at (1180, 10); Date Countdown, 760×600 at (40, 40)); with no size there, ask.
9. [Check the labels before the Save](#check-the-labels-before-the-save). `labels()` finds the panel with Settings open since [#65](https://github.com/guinhoshuto/se-dev-kit/issues/65).
10. [Save once, then reload the same tab](#save-once-then-reload-the-same-tab). After the reload, `seEditor.use(<plan>)` and `await seEditor.canvas()` read the widget `NEW`, and the `Overlay name` input reads the name.
11. [Close the tabs](#close-the-tabs): the new editor tab first, while the overlays tab keeps the group, then the overlays tab.

Report as [Report](#report) says, with the new editor link for the note's `se_link`, the overlay's name, the default code's commit and the product's, the layer's size and position, and how many tabs the task opened and how many it closed.
