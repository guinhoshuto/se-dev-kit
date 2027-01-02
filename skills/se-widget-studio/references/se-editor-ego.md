# Ego publication

Publish through the real StreamElements UI with Ego, never an unofficial mutation API. Read the installed `ego-browser skill` and check the machine before the first browser operation. Use Node 24. Inputs, uploads, plan, checkpoint, `result.json` and evidence belong in the task's `.cache/` directory; keep them private and out of git. Nothing reads authentication inputs or OBS links. Update reads DATA in two cases only, in the page: an update by layer hashes the DATA of the layers it leaves out, and a plan that [changes a default](#a-default-that-changed) compares each selected layer's stored values with the old and the new default. Of the second, only key names, which default each key holds and a hash leave the page. In [Create](#create) and [Data](#data) only DATA key names, key counts and hashes leave the page. [Export](#export) transfers raw tabs directly to private local files. Page-script source, widget source and a theme's text travel from local files to the page without entering agent context.

## Ego profile

Every task space opens in one Ego profile: `Default`, the one signed in to StreamElements, unless the request of any mode names another as `"profile": "<id>"`. `await profiles()` in an `ego-browser nodejs` script lists the ids (`Default`, `Profile 1`), which are not the names Ego shows. An approved plan carries its own profile: `apply` and `verify` never take it from `request.json`, and a plan that names none uses `Default`.

## Private test

Use only for an authorized editor check on the private `Teste` overlay. Confirm the current address with its source. Never use a product editor, public overlay or share link. Write a private request like this, using the actual canonical editor URL and a trusted local widget directory.

```json
{
  "mode": "private-test",
  "editor": "https://streamelements.com/overlay/<24 hex ID>/editor",
  "editorSource": "current-note",
  "widget": "/absolute/path/to/widget",
  "steps": [
    {"type": "field", "label": "Volume", "value": 50},
    {"type": "resize", "width": 800, "height": 600},
    {"type": "chat", "text": "hello"}
  ],
  "events": ["gift", "subscriber", "cheer", "tip"]
}
```

`editorSource` records where you obtained the address. Use `current-note` for the current test overlay note, `owner` for the owner's explicit address or `editor` for the owner's confirmed test editor. The report repeats this declaration even on a wrong-name refusal. Use one standard four-file layout in the widget folder. This test uses local files, including uncommitted changes. Supply steps, events or both (up to 20 each). Choose events from the four shown. They request Gift, one subscriber, 1k cheer or a $10 tip through Emulate.

After installation, steps run in order before Emulate. Use a unique visible text or number field label and a string or number value. Resize sets integer width and height (1–16384) without moving the layer. Chat dispatches a synthetic `onEventReceived` message from Tester inside the single matching widget frame. It stops if the script match is ambiguous or Ego cannot reach the frame. No message goes to a live chat. `completedSteps` lists completed action types only.

On `PRIVATE_WRITE_REFUSED`, inspect `refusedTabs` and `tabStates`. A tab can be written, restored, not restored or not written. An empty refusal list means the page identified no specific tab. These states precede the separate reload check.

The StreamElements editor allows autoplay for a custom widget only when the overlay name contains `RESPAWN` (#101). Expect silence on `Teste`. Keep its name unchanged and measure actual sound with the [private OBS bench](obs-bench.md).

```sh
node <skill>/scripts/se-editor-ego.mjs private-test --input <task>/request.json --out <task>/private-run
```

Use a new output folder under an existing private task directory. Leave Ego's fresh tab in front and untouched. Before editing, the command requires the exact name `Teste`, disabled Undo, Preview live off and a readable layer list. It adds one uniquely named temporary Custom widget at the editor's default size, checks all four tabs after Done, measures the field labels and checks Preview live again before each event. The event list confirms menu actions only. It cannot prove widget responses or OBS audio.

The command never clicks Save. It discards edits by reloading its own tab even on a failed write or event, then checks the ordered layer list, Undo and Preview live again. Require `ok: true`, `restored: true` and `saveCount: 0` in `result.json`. If interrupted or restoration is unconfirmed, inspect the dedicated task tab and the overlay identity before discarding that tab. Never Save or retry blindly.

## Export

For “download this widget from the StreamElements editor”, write `{"mode":"export","editor":"https://streamelements.com/overlay/<24 hex ID>/editor"}` to a private request file. Use a new output directory under an existing task folder.

```sh
node <skill>/scripts/se-editor-publish.mjs export --input <task>/request.json --out <task>/export
```

This reads every custom widget layer in list order, including duplicate names. It opens each tab through its active panel and clicks Done without editing or saving. No plan, approval, vault or apply step is involved. Each `layer-1`, `layer-2`, … holds `index.html`, `style.css`, `script.js`, `fields.json` and `data.json` exactly as shown by Monaco. The result and `result.json` list the layer names, directories and SHA-256 of each file. Keep the files out of agent context and git. If any layer lacks a readable code editor or a tab is ambiguous, treat the whole output as incomplete. Never Save the inspection tab. Retry with a fresh output directory.

## Update

Write `request.json` with `mode: "update"`, `product`, absolute `repo`, `from` and `to` commits, the canonical `editor` URL (`https://streamelements.com/overlay/<24 hex ID>/editor`), and `layers`: exact unique layer names, or one `{name, dir}` per layer ([layers of different widgets](#layers-of-different-widgets)). With names, optional `dir` (or CLI `--dir <customer-build>` when planning) is the customer build's folder relative to the repo root; a build with its own overlay goes through [Customer variant](#customer-variant). The destination commit must already be on a fetched `origin/` branch; fetch the consumer repo before planning. The runner pins both SHAs and verifies all four tabs against those commits, including normalized JSON for FIELDS.

```sh
node <skill>/scripts/se-editor-publish.mjs plan --input <task>/request.json --vault <vault-root> --scope <product-note-folder> --out <task>/publication
node <skill>/scripts/se-editor-publish.mjs apply --out <task>/publication --approve <approval printed by plan> --writer <vault-writer>
```

Between the two calls, use the existing owner approval box: product, editor, layers, source/destination commits, changed tabs and one Save. Show also what the plan says of the DATA ([a default that changed](#a-default-that-changed)). An update preserves the values stored in DATA and existing layer settings, unless the request says `replaceDefaults`; to replace a layer's DATA (a theme), use [Data](#data). Ask the owner to reload other tabs on this overlay. A release request naming this product can already authorize its creation; keep the existing release and evidence rules. The digest identifies the authorized plan; possession of a digest is not permission. Never apply on the test overlay without explicit Save authorization: “Teste” allows editor testing without Save only.

When navigating to a known editor, update and create can continue after a navigation timeout only at the requested overlay with a visible Save control and no previous page scripts. Before editing, a blank editor can be reloaded once. The script never retries a write or a Save. The default waits for the layer list (10 s) and controls (5 s) grow in proportion to the one-minute system load per available core when it exceeds one.

The plan keeps a FIELDS key, group, type and text for each changed label in `labelTargets`. Identical captions in separate groups are checked individually. A button field is measured on the button itself, including its fit inside its parent and the panel. The script clicks only the group toggle during this check. A closed group after Save requires a whole measurement of that same field in that layer before Save.

The apply call reopens the same editor with normal navigation, waits (up to 30 s, polled from outside the page) until the editor lists every selected layer (a closed Layers section, whose list the editor takes out of the page, is opened once by its header, never closed again) and shows exactly one Save control, rechecks target and baseline before writing, checks uploads, scans every selected layer before writing any and again before Save, measures labels, clicks Save once, waits (up to 30 s, polled from outside the page) until the overlay's PUT answers 200 (the page's Resource Timing under `/kappa/v2/overlays/`, watched from the click, statuses only) or "Saved!" shows, since a navigation before then can abort the save (#72), then navigates back normally, waits for the editor again and rereads HTML, CSS, JS and FIELDS. Successful output lists each hash match, the observed state and which confirmation came (`confirmation: {put, saved}`). `already-applied` performs no Save. The editor draws the field panel again after Done, so a panel not in the page yet, or a label not found in it, is read again for up to 10 s, polled from outside the page, before it counts as missing (#115). Missing, cut, ambiguous or hidden labels stop the operation; a cut or ambiguous one, or an overflow, stops at the first read. A media picker's label (an image, video, or sound field) is the legend of its field set, not a field-label, and is measured like any other label, also in a closed group (#70). The restricted exact visible leaf fallback reports `fallback: true`; it never approves missing text. Before Save, a label in a closed field group is measured visibly: its group is opened by the group's own control (the accordion trigger, which in the redesigned editor names its content in `aria-controls` only while open and is otherwise found by its `[data-slot="accordion-item"]` (#78), or the fields-group toggle), the label is measured, and the group is closed again, so Save keeps the groups as they were; a group that does not close again stops before Save. After Save the label check is read-only and never toggles a group (an open-and-close then would leave an unsaved change): a label in a closed group passes only when the same layer's label measured whole before Save.

### A default that changed

An update writes code, and DATA keeps the values it has, which are what a buyer imports. On 2026-12-23 an update ended `saved-and-reopened` with its four hashes right while the overlay still held the old color of one field, and only an export showed it. So the plan answers, from the FIELDS of the two commits:

- `changedDefaults`: `{key, label, old, new}` for each field of both whose `value` changed. `old` or `new` is absent where that commit gives no default.
- `newFields`: `{key, label, value}` for each field only `to` has. The editor adds them to DATA by itself, each at its default: after a Save on 2026-12-24 the new field was there.

Both are `[]` when there is nothing, and then no DATA is opened. In an update by layer they are in each entry of `layers`. With a changed default the plan also answers `storedDefaults`, one `{layer, key, stored, action}` for each selected layer and changed key. `stored` is `old default`, `new default`, `edited` (neither) or `missing`; `action` is `replace` or `keep`. While a value at the old default or an edited one stays behind, `warning` and `next` say so: show them in the approval box.

To move the values that are still the old default in the same Save, put `"replaceDefaults": true` in `request.json` and plan into a new folder. An edited value never moves: run `export` to read it, then the `data` mode if the owner wants it changed. The approval binds each layer's keys to replace and a hash of the rest of its DATA (the keys that `to` still has). Apply checks them before it writes anything, opens each layer again after its code's Done to write the keys, as a create does, and reads the DATA back before Save and after reopening. Its answer lists `replacedDefaults` (`{layer, keys}`). `already-applied` and `verify` ask for the same proof. With names, a layer already at `to` with DATA at the old default is still written and saved once. An update by layer refuses a layer at `to` (`LAYER_NOT_AT_FROM`), so finish one updated without `replaceDefaults` by its name, with `dir`.

### Layers of different widgets

When one overlay holds widgets of several folders of the repo and they go to the same commit together, list the layers as objects: one plan, one approval and one Save cover them all. Use the names form when every layer takes the same folder's code.

```json
{
  "mode": "update",
  "product": "<canonical product title>",
  "repo": "<absolute widget repo>",
  "from": "<commit now in the overlay>",
  "to": "<released commit>",
  "editor": "https://streamelements.com/overlay/<24 hex ID>/editor",
  "layers": [
    {"name": "<layer with the widget at the repo root>"},
    {"name": "<layer>", "dir": "widgets/alerts"},
    {"name": "<another layer>", "dir": "widgets/latest"}
  ]
}
```

`repo`, `from` and `to` are one for the whole update; `dir`, the widget's folder from the repo root, belongs to each layer, so there is no top-level `dir` or `--dir` here. Every layer listed must hold `from` in each tab its folder changes; a layer that already holds `to` stops the plan and leaves the list.

The plan answers `layers` (each one's `name`, `commit`, `dir` and `changedTabs`) and `leftOut`, every other layer of the overlay (`name`, `custom`). The approval box shows both lists: each layer with its own changed tabs, and the layers that stay as they are. `plan.json` keeps the left out layers as hashes of their four code tabs and DATA. One with `custom: false` showed no Open Editor button, so only its name and place are compared: when it is a custom widget, plan again into a new folder.

Apply works as above, each layer against its own folder's code, and also reads the left out layers back before writing, before Save and after reopening the editor. `saved-and-reopened`, `already-applied` and `verified-without-save` repeat `layers` and `leftOut`. The names form reads only the layers it names.

## Customer variant

Use this section only when the owner or the customer's delivery record names this editor for this customer build, while the product note's `se_link` is another overlay, the storefront's. Here `se-editor-publish.mjs plan` stops with `NOTE_EDITOR_DIFFERS_RECONCILE`, as it should: never edit `se_link`, and never change `product`, `noteRepository` or `--scope` to get past it. Any other mismatch (a stale link, an editor nobody named, no customer folder) still stops for reconciliation.

Call the runner the publish command uses, `se-editor-ego.mjs`, for all three actions. It reads and writes no product note, and everything else in [Update](#update) applies. It takes `layers` as names. `dir` is required here, though the runner does not ask for it: without it, the plan takes the storefront build at the repo root.

```json
{
  "mode": "update",
  "product": "<canonical product title>",
  "repo": "<absolute widget repo>",
  "dir": "<customer build folder>",
  "from": "<commit now in the customer overlay>",
  "to": "<released commit>",
  "editor": "https://streamelements.com/overlay/<customer overlay ID>/editor",
  "layers": ["<exact layer name>"]
}
```

Fetch, plan into a new folder, then read the bound request and baseline. `plan.json` also holds pieces of widget source, so never print it whole:

```sh
git -C <absolute widget repo> fetch -q origin
node <skill>/scripts/se-editor-ego.mjs plan --input <task>/request.json --out <task>/variant
jq '{editor, dir: .request.dir, from: .request.from, to: .request.to, layers, baseline: .baseline.scans, new: (.code.tabs | map_values(.new))}' <task>/variant/plan.json
```

Before asking for approval, check that:

- `editor` is the customer's, and its overlay ID differs from the one in `se_link`.
- `dir`, both commits and the exact layer names are the ones intended.
- In every layer, each tab the plan lists in `changedTabs` reads `OLD` in the baseline (an unchanged tab reads `NEW`). All four `NEW` in every layer: the overlay already has the commit, so there is nothing to approve or save. Some changed tabs `NEW` and others `OLD`: the baseline is mixed; stop and ask the owner.

The owner approval box shows the product and customer build folder, editor URL, layers, source and destination commits, changed tabs and one Save. The digest is not permission. After the yes:

```sh
node <skill>/scripts/se-editor-ego.mjs apply --input <task>/request.json --out <task>/variant --approve <approval printed by plan>
node <skill>/scripts/se-editor-ego.mjs verify --input <task>/request.json --out <task>/variant --approve <approval printed by plan>
```

Apply must answer `saved-and-reopened`, with the four hashes of each layer in `matched` equal to the plan's `new`; `verify` then rereads all four without a Save and answers `verified-without-save`. If anything fails once the checkpoint holds `save-intent`, follow [Failures and resumption](#failures-and-resumption) and never click Save again. Record the editor, both commits, the digest and the hashes in the task's release record, and leave the product note as it is.

## Product note and shared approval

Resolve the vault root, product-note folder and authorized writer from the vault's AGENTS and tooling instructions; the CLI takes explicit paths and does not encode central vault locations. The planner searches only the selected product-note folder by canonical filename and the known repository identity (`noteRepository` in the request when the note's public repo URL differs from the local checkout). Before planning, follow `/produto`'s scoped name/subject check against the project's index; exact filename/repository matching cannot resolve semantic aliases. Pass the correct canonical product title in the request. More than one candidate, a mismatched title or a different existing editor link stops for reconciliation; a customer build whose named editor is not the note's goes through [Customer variant](#customer-variant). A valid existing `se_link` returns `reuse-existing-overlay`; use update with that editor and its known `from` commit, never allocate another overlay.

If no note exists, invoke `/produto` and read the vault AGENTS, product template, Map vocabulary and the relevant project-index section. Prepare its actual proposed title, destination, frontmatter and body, without writing. Supply a private `produto-proposal.json` with `{path, content}`: `path` is vault-relative in the selected folder; `content` is the full approved-to-propose note from `/produto`, with empty `se_link`, a description, its permitted initial status, `tags: SE_Widget`, the applicable fields and an existing wikilink. The helper validates this narrow scalar frontmatter form; it does not invent a note or replace `/produto`'s decisions. Add `--proposal <produto-proposal.json>` to plan. Missing proposal stops before any browser action.

Plan includes `noteProposal` in its compact result and binds its hash to the overlay plan. In the existing single approval box show either “existing note → fill only se_link after verified publication” or the full proposed new note, along with the overlay identity, commit, geometry, zip and one Save. This approval authorizes both that overlay and that note proposal; do not request another round merely because the ID was unknown at plan time. The actual editor URL replaces only the reserved se_link after verification, never an OBS/import link. Do not pre-create the note during plan or development.

Apply first uses the independent Ego process. Only after normal navigation and rereading the saved name, layer order, geometry, all four hashes of each layer and the requested DATA does it emit `receipt.json`, with plan digest, note-proposal hash, editor ID/URL, zip SHA and, per layer, its commit, folder, geometry, four matched hashes and DATA hash. No note text or vault access goes into the browser; its request carries only the proposal binding. The local coordinator validates receipt + checkpoint + approved plan and delegates an exclusive new note or exact frontmatter edit to the existing `vault_edit.py`. `--writer` is the absolute path of that authorized writer; `--vault` is used only in plan and pinned locally. Omitting `--writer` deliberately leaves `overlay-verified-note-pending` and a private writer plan for admin integration.

For an existing note, it rereads the exact se_link and preserves every unrelated change. Same link is no-op; a different link is never overwritten. The writer receives a freshly read SHA and one literal frontmatter edit, uses its own `hash` snapshot and refuses a race after that read. On resumption, unchanged literal edits keep the original refused plan and use the writer's `--refazer` audit rather than silently replacing its SHA. A new note uses `novo: true`; if another session created it first, reread its field and preserve its content. Ambiguity or disappearance stops.

If the overlay saved but note writing failed, keep the receipt/checkpoint and use:

```sh
node <skill>/scripts/se-editor-publish.mjs resume-note --out <task>/publication --approve <original approval> --writer <vault-writer>
```

This always calls Ego's read-only `verify` on the checkpointed ID, confirms the name, the layer order and each layer's geometry, four hashes and DATA again and refreshes the receipt before attempting the writer. It does not create, add a widget or click Save. Never rerun create or make a new plan to fix a writer failure. Writer errors stay compact and do not print a note's content. Fixture-only tests can pass `--snapshots <fixture-folder>` to keep the real writer's audit outside the real vault. No development test writes a real product note.

## Create

Creates one overlay with one Custom widget layer or several. Write `request.json` with the layers from the bottom one to the top one:

```json
{
  "mode": "create",
  "product": "<canonical product title>",
  "name": "[WIDGET] <product>",
  "zip": "/absolute/path/to/delivery.zip",
  "defaultPage": "https://streamelements.com/overlay/<24 hex ID>/editor",
  "destination": {"selector": "<CSS selector>", "text": "<visible account name>"},
  "layers": [
    {"name": "Chat", "repo": "/absolute/path/to/chat", "to": "<release commit>", "data": {}, "geometry": {"width": 428, "height": 774, "left": 1474, "top": 288}},
    {"name": "Alerts", "repo": "/absolute/path/to/pack", "to": "<release commit>", "dir": "widgets/alerts", "data": {"barEvent": "cheer"}, "geometry": {"width": 552, "height": 208, "left": -8, "top": 872}}
  ]
}
```

- Each layer has its own unique `name`, `repo`, `to` (a commit already on a fetched `origin/` branch) and explicit integer `geometry`; `left` and `top` may be negative. Take the geometry from the existing delivery instructions; ask when absent.
- `dir` (optional) is the widget's folder relative to the repo root. It must have the default widget's four file names (`index.html`, `style.css`, `script.js`, `fields.json`), as the root must without `dir`.
- `data` (optional) holds the fields whose value is not their default: a JSON object whose every key is a FIELDS key at the commit, at most 256 KB. Every other field goes to its default, and the default widget's own keys go away; `{}` asks only for that. Without `data`, the layer's DATA is left as the editor made it and is not checked.
- `destination` identifies the visible account indicator on the dashboard. It must match exactly once in both calls.
- `defaultPage` is an editor URL for the public default-bundle reader. The note's repository is `noteRepository`, or else the first layer's `repo`.
- One layer may also be written as `"layers": ["<name>"]` with `repo`, `to`, `geometry` (and `dir`, `data`) beside it. The two forms never mix.

Use the same two publication commands above; the local wrapper supplies the mandatory product-note binding to the lower-level Ego request. Plan extracts the versioned default Custom widget once through `se-editor-default.mjs`, makes one code plan per distinct widget and checks the dashboard. It answers `{approval, name, layers: [{name, commit, dir, geometry, data, changedTabs}], zipHash, destination, saveCount: 1}`, where `data` lists key names only. Show the name, every layer from the bottom to the top with its commit, folder, geometry and changed values, the destination and the one Save in the approval box. Do not confuse a matching filename or SHA with proof that a zip contains that commit: verify the release zip through the existing delivery workflow before authorization.

Apply checks each layer's commit, the zip, the uploads and the DATA against the plan, then:

1. On the dashboard, in plan and in apply, it waits for the account, then until the page lists as many overlays as its "All" button counts, and stops when a card already has the name. Nothing was created yet.
2. It opens the creation link in the task's own page, writes `create-intent` to `checkpoint.json`, clicks Start once, and records the editor ID once the address holds it.
3. It names the overlay (the editor saves the name by itself), then adds the layers one at a time, bottom first: the new Custom widget must land on top of the list and selected; then its name, geometry, four tabs and `data`.
4. Before Save it reads everything back: the overlay's name, the layer list, and each layer's four hashes, `data`, geometry and labels.
5. It writes `save-intent`, clicks Save once, waits for its confirmation as an update does, reopens the editor and reads everything back again.

To resume, run the same `apply`; it never allocates a second overlay. Until the Save only the name is on the server, so with a recorded ID and no `save-intent` it opens the editor in a new page, requires the overlay empty and starts over; the page left behind, which may hold unsaved layers, is not touched. From `save-intent` on it only reads back (`already-applied`), and so does `verify`. A `create-intent` with no recorded ID always stops.

`create` never touches an overlay that already has layers: [Add a layer to an overlay](se-editor-update.md#add-a-layer-to-an-overlay). Images, video layers and files picked from the account's library stay manual.

## Field

Write one value in one widget field of a real overlay (an example value on the test overlay, or a field of an overlay the owner named) under the same plan, approval and apply calls, with no Claude in Chrome extension. `request.json` holds `mode: "field"`, the canonical `editor` URL, `layer` (exact name), `label` (the field's whole visible label) and `value` (a string; empty is a value too). Only those five keys are kept: no repository, commit or product note is read, so `--vault`, `--scope`, `--dir` and `--writer` are not needed.

```sh
node <skill>/scripts/se-editor-publish.mjs plan --input <task>/request.json --out <task>/field
node <skill>/scripts/se-editor-publish.mjs apply --out <task>/field --approve <approval printed by plan>
```

Plan loads the page scripts with no code plan, waits for the editor with the layer listed, reads that one field with `readField` (no other input, the OBS link least of all; a color, a dropdown, a checkbox or a media picker stops as `FIELD_TYPE_UNSUPPORTED`) and measures its label as an update does, a closed group included. It answers `{approval, mode: "field", editor, layer, label, old, value, saveCount: 1}`; the approval binds layer, label, old and new value. Show them in the Save approval box and keep `old`: the owner gets it back if the example goes.

Apply reads the field again (already the new value: `already-applied`, no Save), measures the label, writes with `setField`, records `save-intent` with the value as shown (`1,500` for 1500), clicks Save once, waits for its confirmation, reopens the editor normally and reads the field back: `{state: "saved-and-reopened", layer, label, old, value, reread}`, checkpoint `verified`. To resume, run the same `apply`: past `save-intent` it only reads the field back (`already-applied`, else `SAVE_UNCERTAIN_RECONCILE_NO_RETRY`), never saving again; `resume-note` refuses a field write (`FIELD_HAS_NO_NOTE`).

## Data

Replace one layer's DATA (its fields' values) with a theme from a released commit, with one Save and no Claude in Chrome extension. `request.json` holds `mode: "data"`, the canonical `editor` URL, `layer` (exact name), the widget's absolute `repo`, `to` (a commit already on a fetched `origin/` branch, pinned to its SHA), `theme` (the theme file's path from the repository root at that commit) and an optional `reset`. The FIELDS compared is the commit's root `fields.json`; `dir` is not supported. No product note is read, so `--vault`, `--scope` and `--writer` are not needed.

```json
{"mode": "data", "editor": "https://streamelements.com/overlay/<24 hex ID>/editor", "layer": "<exact layer name>", "repo": "/absolute/path/to/widget", "to": "<release commit>", "theme": "themes/christmas.json", "reset": []}
```

```sh
node <skill>/scripts/se-editor-publish.mjs plan --input <task>/request.json --out <task>/data
node <skill>/scripts/se-editor-publish.mjs apply --out <task>/data --approve <approval printed by plan>
node <skill>/scripts/se-editor-ego.mjs verify --input <task>/data/request.json --out <task>/data --approve <approval printed by plan>
```

The theme must be a `.json` path with no `..`, at most 256 KB, one JSON object whose every key is a FIELDS key (else `DATA_THEME_INVALID`, `DATA_THEME_KEY_NOT_IN_FIELDS`). `reset` lists FIELDS keys outside the theme, each once, whose current value the owner accepts to see go back to its FIELDS default; any other entry is `INVALID_DATA_REQUEST`.

Plan loads the page scripts with no code plan and waits for the editor with the layer listed. It opens every layer in the editor's order, reads its DATA as a hash and a key count, and clicks Done; a layer with no Open Editor button (an image, a text) is not a custom widget, has no DATA, and is listed with `hash: null, keys: null` without being opened. A named layer that is missing, shared or has no Open Editor button, or a layer whose code editor does not open, stops at `LAYER_MISSING_OR_AMBIGUOUS`. On the named layer it also hashes the Fields tab and compares the DATA with the theme and the FIELDS defaults, by key. It stops when that Fields tab is not the commit's `fields.json` (`DATA_FIELDS_NOT_AT_COMMIT`), the DATA is not a JSON object (`DATA_NOT_JSON`), the layer already holds the theme (`DATA_ALREADY_HAS_THEME`), or a FIELDS key outside the theme holds a value other than its default (or has no default) and `reset` does not list it (`DATA_OUTSIDE_KEYS_NOT_DEFAULT`, whose `keys` names those keys, never their values: ask the owner which of them they agree to lose, list only those in `reset`, and plan again into a new folder). It answers `{approval, mode: "data", editor, layer, theme, to, themeKeys, fillable, reset, dropped, layers: [{layer, hash, keys}], saveCount: 1}`: `themeKeys` counts the theme's keys, `fillable` names the FIELDS keys outside the theme (after the Save each holds its default), and `dropped` names the DATA keys outside FIELDS, which the swap loses. The approval binds the layer, commit, theme path, the theme's and FIELDS hashes, `reset` and every layer's DATA hash. Show editor, layer, theme and commit, the key counts, `reset`, `dropped` and one Save in the Save approval box, and ask the owner to reload other tabs on this overlay.

Apply rereads the theme and FIELDS at the commit (`DATA_THEME_CHANGED` when either hash moved), reopens the editor and reads every layer again. A layer that already holds the theme, with every other layer's DATA as planned, is `already-applied`: no Save. Otherwise the layer list (`DATA_LAYERS_CHANGED`), every DATA hash (`DATA_BASELINE_CHANGED`) and the Fields tab (`DATA_FIELDS_NOT_AT_COMMIT`) must be the plan's. It opens the layer, writes the theme's exact text in its Data tab with `writeData`, which reads it back or puts the old text back (`DATA_WRITE_REFUSED`), and clicks Done. Every layer is read again before Save: the layer must hold the theme, that is, every theme key at its value, no key outside FIELDS and every other key at its default (`DATA_PRESAVE_MISMATCH`), and every other layer its planned DATA (`DATA_OTHER_LAYER_CHANGED`). It records `save-intent` with that DATA hash (`presave`), clicks Save once, waits for its confirmation as an update does, reopens the editor normally and reads every layer back: `{state: "saved-and-reopened", confirmation: {put, saved}, layer, layers: [{layer, hash, keys, same}]}`, checkpoint `verified` with that reread. `same` is the layer's hash against `presave` for the named layer, against the plan for the others.

To resume, run the same `apply`: past `save-intent` it only reads back (`already-applied` once the layer holds the theme with the `presave` hash and every other layer is unchanged, else `SAVE_UNCERTAIN_RECONCILE_NO_RETRY`), never writing or saving again. The read-only `verify` answers `verified-without-save` on the same proof, else `DATA_LAYERS_CHANGED`, `DATA_NOT_SAVED_NO_RETRY` or `DATA_OTHER_LAYER_CHANGED_NO_RETRY`. `resume-note` refuses a DATA swap (`DATA_HAS_NO_NOTE`).

Editor pitfalls, seen on a real overlay on 2026-12-07:

- After Done the editor fills every DATA key the text lacks with its FIELDS default: a 64-key theme became 78 keys. A DATA check compares the theme's keys and the filled keys, by key, never the raw text.
- Done with no change enables Undo: the reads' Done leave an unsaved change in their page, and plan never clicks Save. A change those reads make to another layer's DATA stops apply at `DATA_OTHER_LAYER_CHANGED` before Save.
- `seEditor.open` can return an error while the code editor is still opening. Open Editor is clicked again only while no code editor is open, 1 s apart, 3 tries in all.
- The Data and Fields tabs both hold JSON in Monaco: the tab's editor is the one inside the panel its tab names by `aria-controls`, never one of the dialog's visible editors. The older md dialog, without `aria-controls`, is refused (`DATA_UNREADABLE`).

## Failures and resumption

The command returns compact JSON with `state`, `stage` and a safe error code; no raw browser errors or field contents are printed, except a field write's own `old`, `value` and `reread`, a DATA swap's key names, key counts and hashes, and `pageError`: one line, at most 300 characters, with the last exception the page threw during a wait of `create` that ran out. Failed operations leave their task pages for diagnosis, preserving unrelated tabs. Inspect the named task's pages and private checkpoint. Successful operations close only pages owned by that task. Do not rerun plan into an existing publication folder.

- `NOTE_EDITOR_DIFFERS_RECONCILE`: the request's `editor` is not the product note's `se_link`; no browser was opened, no request or plan was written, and the note is unchanged. A customer build with its own named editor goes through [Customer variant](#customer-variant); reconcile anything else with the owner.
- `BASELINE_CHANGED`, `CODE_DIVERGED`, `TARGET_CHANGED_OR_LOGIN`: stop and reconcile; never automatically refetch and overwrite. `CODE_DIVERGED` names in `keys` the layer and each tab that holds neither commit's code (`Timer: js OTHER`); `BASELINE_CHANGED` names there what changed in the layers an update by layer leaves out (`Timer: data`, or `layer list`), or a selected layer whose DATA is not the one a `replaceDefaults` plan read. In a plan, `CODE_DIVERGED` also answers `layerCommit`, the layer's four tabs compared with every fetched commit that touches the widget's files: `{layer, commit, date, subject}` is the commit the layer is at, and the plan never takes it by itself. Show it to the owner, then plan again into a new folder with it as `from`. `{layer, commit: null, searched, reason}` means that no commit matches (an edit by hand, or a commit not fetched: fetch and plan again before you call it an edit), or, with `searched: 0`, that the layer could not be compared. For `TARGET_CHANGED_OR_LOGIN`, a sign-in page may mean the wrong profile: check the profile of the task's space before asking for a login, and if it is the wrong one and the checkpoint holds no `save-intent` and no created overlay, plan again into a new folder with the right `profile`. A login in the right profile requires the owner's normal Ego handoff.
- `UPDATE_LAYER_FORMS_MIXED`: an update with names and `{name, dir}` objects in one list, or a top-level `dir` (or `--dir`) beside objects. `INVALID_LAYER_NAMES` and `INVALID_LAYER_REQUEST`: a blank, untrimmed or repeated name; a layer with a key other than `name` and `dir`, or a bad `dir`. Nothing was opened.
- `UPDATE_CODE_PLAN_REFUSED`: the folder in `keys` changes no tab between `from` and `to`, or lacks the widget's four files at one of them; or the output folder already holds an earlier plan's uploads. The editor was not opened; fix the list and plan into a new folder.
- `LAYER_NOT_AT_FROM`: the layers and tabs in `keys` already hold `to`. Nothing was written; take a layer that is wholly at `to` off the list, ask the owner about one that is in part, and plan again into a new folder.
- `DEFAULTS_WRITE_REFUSED`, `DEFAULTS_PRESAVE_MISMATCH`: with `replaceDefaults`, the Data tab was not as planned or did not take the new defaults (`keys` names the layer), or, before Save, a replaced key did not hold its new default (`Chat: data subText`) or the rest of the DATA changed (`Chat: data`). Save was not clicked: leave the editor without saving, find out who else has the overlay open, and run apply again.
- `DEFAULTS_NOT_SAVED_NO_RETRY`: the layers hold the new code and the checkpoint holds `save-intent` or `verified`, but the DATA named in `keys` is not the approved result. Never Save again: show the owner the `keys`; a later `apply` or `verify` only reads back. DATA edited after a verified update stops here too.
- `DATA_NOT_JSON`, `DATA_UNREADABLE` in an update: the plan changes a default and the DATA of the layer in `keys` is not a JSON object, or its Data tab could not be read. Without `save-intent` in the checkpoint, Save was not clicked.
- `UPLOAD_REFUSED`, `UPLOAD_HASH_MISMATCH`: the plan's files did not reach the editor page, or are not the ones approved. Save was not clicked: leave the editor without saving, then run apply again after the first, and plan again into a new folder after the second.
- `LEFT_OUT_LAYER_UNREADABLE`: a tab of a layer the update leaves out, named in `keys`, could not be read, or the layer list moved meanwhile. With no `save-intent` in the checkpoint, Save was not clicked: leave the editor without saving and run the call again. With it, only read back with `verify`.
- `LEFT_OUT_LAYER_CHANGED`: a layer the update leaves out changed while the others were written (`keys` names layer and tab, or `layer list`); no Save. The editor holds unsaved changes: leave it without saving, find out who else has the overlay open, and run apply again.
- `LEFT_OUT_LAYER_CHANGED_NO_RETRY`: Save was clicked once and the selected layers hold the new code, but a layer the update leaves out is not as the plan read it. The checkpoint stays at `save-intent`. Never Save again: show the owner the `keys`; a later `apply` or `verify` only reads back.
- `EGO_PROFILE_INVALID`, `EGO_PROFILE_NOT_FOUND`: the request's `profile` is not a non-blank string, or Ego has no profile with the id in `keys`. No space was opened; take the id from `profiles()`, and plan again when it came from an approved plan.
- `EGO_PROFILE_MISMATCH`: a space with this task's name is already open in another profile; `keys` gives the profile asked for, then the space's. Nothing in it was touched: find out which run left it before closing it, or, with no `save-intent` and no created overlay in the checkpoint, plan again into a new folder.
- `EDITOR_NOT_READY`: the editor showed no layer list or no single Save control within the wait (or its tab stayed in the background); nothing was written and Save was not clicked. With `pageError`, the page threw when it was asked, so it may not be slow at all: read that line before blaming the screen, the tab's focus or the login. Without it, bring the task's tab to the front, check the login, and run apply again.
- `LABEL_MISSING_CUT_OR_PANEL_OVERFLOW`, `LABEL_NEEDS_VISIBLE_MEASUREMENT`: no Save; the stop's `keys` names the layer, the label and its status (`minimal: "Speed" cut`, `minimal: panel overflow`). `not found` means the label did not come within the 10 s wait. Inspect the field panel and fix the source or expand/restore groups under the manual procedure.
- `GROUP_NOT_RESTORED`: a field group opened for measurement did not close again; no Save. The editor holds that unsaved change: close the group by hand (or leave the editor without saving) before anything else.
- `SAVE_NOT_CONFIRMED_NO_RETRY`: Save was clicked once, and within 30 s neither did the overlay's PUT answer 200 nor did "Saved!" show. The task's editor page is left as it was, with no navigation (one could abort a save still on its way), and the checkpoint contains `save-intent`. Never click Save again: inspect the task's page (the editor's own message, its network log), then reconcile as below; hashes that still read the old commit mean the save did not persist.
- `SAVE_UNCERTAIN_RECONCILE_NO_RETRY`, `PERSISTENCE_INCONCLUSIVE_NO_RETRY`: the checkpoint contains `save-intent`. Save may have been accepted with its confirmation shown late. Reapplying or the read-only `verify` reconciles: once every tab of every layer reads back exactly the new commit's hash, the checkpoint becomes `verified` and records the four hashes per layer. Neither ever clicks Save a second time; while the hashes do not match, verify the remote editor before any new operation.
- `INVALID_FIELD_REQUEST`, `FIELD_MISSING_OR_AMBIGUOUS`, `FIELD_ALREADY_HAS_VALUE`: a field write with no layer, label or string value; a layer or label missing or shared; or a field already holding the value. Nothing was written.
- `FIELD_TYPE_UNSUPPORTED`: the field in `keys` (`Chat: "Color"`) exists, but it is not one text or number input: a color, a dropdown, a checkbox, a media picker, or an input the editor keeps read-only. Nothing was written. `next` points to `export`, which reads its value; the `data` mode changes it.
- `FIELD_OLD_VALUE_MISMATCH`, `FIELD_WRITE_REFUSED`: the field no longer holds the approved old value, or showed another value than the one written; no Save. Leave the editor without saving and plan again.
- `FIELD_NOT_SAVED_NO_RETRY`: Save was clicked once, but the reopened field lacks the new value; the checkpoint holds `save-intent`. Never Save again: a later apply only reads the field back.
- `INVALID_DATA_REQUEST`, `DATA_THEME_INVALID`, `DATA_FIELDS_INVALID`, `DATA_THEME_KEY_NOT_IN_FIELDS`: a DATA swap with no layer, repository or commit, a bad `reset`, a theme path that is not a plain relative `.json` path, a theme missing at the commit, over 256 KB or not a JSON object, a `fields.json` missing or invalid at the commit, or a theme key outside FIELDS. Nothing was opened.
- `DATA_FIELDS_NOT_AT_COMMIT`, `DATA_NOT_JSON`, `DATA_ALREADY_HAS_THEME`, `DATA_OUTSIDE_KEYS_NOT_DEFAULT`, `DATA_UNREADABLE`: the layer's Fields tab is not the commit's, its DATA is not a JSON object, it already holds the theme, a key outside the theme is not at its default and not in `reset` (the stop's `keys` names them), or a Data or Fields tab could not be read. Nothing was written; fix the request or the overlay and plan again into a new folder.
- `DATA_THEME_CHANGED`, `DATA_LAYERS_CHANGED`, `DATA_BASELINE_CHANGED`: since the plan, the theme or FIELDS at the commit, the layer list or a layer's DATA changed. Nothing was written; plan again.
- `DATA_WRITE_REFUSED`, `DATA_PRESAVE_MISMATCH`, `DATA_OTHER_LAYER_CHANGED`: the Data tab did not take the theme's text, the layer did not hold the theme after Done, or another layer's DATA moved; no Save. The editor may hold that unsaved change: leave it without saving and plan again.
- `DATA_NOT_SAVED_NO_RETRY`, `DATA_OTHER_LAYER_CHANGED_NO_RETRY`: Save was clicked once, but the reopened layer lacks the theme (or its `presave` hash), or another layer's DATA differs from the plan; the checkpoint holds `save-intent`. Never Save again: inspect the overlay, and a later apply or `verify` only reads back.
- `DATA_HAS_NO_NOTE`: `resume-note` on a DATA swap, which has no product note.
- Any stop of a DATA swap whose checkpoint already holds `save-intent` (for example `DATA_UNREADABLE`, `LAYER_MISSING_OR_AMBIGUOUS` or `DONE_INCONCLUSIVE` while the layers are read back after Save) means Save was clicked once and its result is unknown: never plan again or Save; run `apply` or `verify` again, which only read back.
- `CREATE_LAYER_FORMS_MIXED`, `INVALID_LAYER_NAMES`, `INVALID_LAYER_REQUEST`, `EXPLICIT_GEOMETRY_REQUIRED`, `CREATE_IDENTITY_REQUIRED`: a create request with the two layer forms mixed, a blank or repeated layer name, a layer with an unknown key or a bad `dir`, a geometry that is not four integers, or no canonical name, zip or destination. `DATA_THEME_KEY_NOT_IN_FIELDS`, `DATA_THEME_INVALID` and `DATA_FIELDS_INVALID` name a layer's `data` with a key outside its FIELDS, one that is no object of at most 256 KB, and a fields file missing or invalid at the commit. Nothing was opened.
- `PRODUCT_NOTE_PLAN_REQUIRED`: a create sent straight to `se-editor-ego.mjs`; plan it with `se-editor-publish.mjs`, which binds the product note.
- `CREATE_ID_REQUIRED_FOR_VERIFY`, `PUBLICATION_NOT_VERIFIED`: `verify` or `resume-note` on a create that has no ID yet, or no Save yet. Run `apply`.
- `CREATE_CODE_PLAN_REFUSED`: a layer's folder at its commit does not have the default widget's four file names, or its code is the default widget's. Nothing was opened.
- `CREATE_PLAN_OUTDATED`: the approved create plan is from an earlier version. Nothing was opened; plan again into a new folder and ask for the approval again. When its checkpoint already holds an ID, that overlay exists: reconcile it with the owner first.
- `DESTINATION_NOT_CONFIRMED`, `OVERLAY_LIST_UNCONFIRMED`: within 15 s the dashboard did not show the approved account exactly once, or did not list as many overlays as it counts. Nothing was created; check the login and the account, then run the same call again.
- `DUPLICATE_OVERLAY_RECONCILE`: an overlay already has this name. Nothing was created; reconcile it with the owner and the product note, and never create under another name to get past it.
- `INVALID_CREATE_LINK`, `CREATE_TARGET_CHANGED`: New overlay is not the one known link, or it led elsewhere. Nothing was created; read the dashboard before changing anything.
- `CREATE_ID_UNCERTAIN_RECONCILE`: Start was clicked and no editor address came within 30 s, so an overlay may exist. With `pageError`, the page threw when it was asked, so the overlay may be there and open: read that line before blaming the screen, the tab's focus or the login. Either way, find and reconcile its ID before doing anything else; never create again blindly.
- `CREATE_OVERLAY_NOT_EMPTY_RECONCILE`: the recorded overlay, reopened before any Save, has a layer. Nothing was written; find out who put it there, and never remove it to get past the stop.
- `OVERLAY_NAME_UNCONFIRMED`, `UI_CONTROL_MISSING_OR_AMBIGUOUS`, `LAYER_LIST_CHANGED`, `LAYER_NOT_ADDED`, `LAYER_RENAME_UNCONFIRMED`, `GEOMETRY_UNCONFIRMED`, `PRE_SAVE_MISMATCH` before `save-intent`: the editor did not show the one control, layer, name or value expected (`stage` says at which layer, and `keys` which layer and part differ). Save was not clicked. Inspect the task's page, then run `apply` again, which starts over in a new page.
- `GEOMETRY_UNCONFIRMED` or `PERSISTENCE_INCONCLUSIVE_NO_RETRY` in a create whose checkpoint holds `save-intent`: the reopened overlay is not the approved one. Never Save again; inspect it, and a later `apply` or `verify` only reads back.
- `EGO_OR_UI_INCONCLUSIVE`: inspect the task in Ego (including dialogs/control ownership). Do not dismiss an unsaved-changes dialog, switch profiles in the open space or force navigation; another profile is a new plan with its `profile`.
- `EGO_UNAVAILABLE_OR_INTERRUPTED`: no answer came back from Ego: `ego-browser` is missing or its run was interrupted. The entry point reads the answer from a line it marks for that run, on stdout or stderr (ego-browser builds differ in which stream carries the script's `console.log`), so no wrapper that merges the streams is needed. The browser step may have run in part: inspect the task's pages and the checkpoint before running it again.

Attach the plan digest, source/destination SHAs, compact result, checkpoint phase and release zip evidence to the existing release record, without credentials or OBS URLs. Keep local fixture coverage separate from authenticated StreamElements and OBS validation. The normal path is two agent tool calls after request preparation and the approval; internal page operations are batched, not eliminated. Vault preparation, receipt checking and the writer execute inside those two calls in the normal path; a failed writer adds the explicit resume-note call. No measured token/time saving is claimed.
