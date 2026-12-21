# Ego publication

Publish through the real StreamElements UI with Ego, never an unofficial mutation API. Read the installed `ego-browser skill` and check the machine before the first browser operation. Use Node 24. Inputs, uploads, plan, checkpoint, `result.json` and evidence belong in the task's `.cache/` directory; keep them private and out of git. Nothing reads authentication inputs or OBS links. Update and create never read DATA. In [Data](#data) mode only key names, key counts and hashes leave the page. [Export](#export) transfers raw tabs directly to private local files. Page-script source, widget source and a theme's text travel from local files to the page without entering agent context.

## Private test

Use only for an authorized editor check on the private `Teste` overlay. Confirm the current address with its source. Never use a product editor, public overlay or share link. Write a private request like this, using the actual canonical editor URL and a trusted local widget directory.

```json
{
  "mode": "private-test",
  "editor": "https://streamelements.com/overlay/<24 hex ID>/editor",
  "editorSource": "current-note",
  "widget": "/absolute/path/to/widget",
  "events": ["gift", "subscriber", "cheer", "tip"]
}
```

`editorSource` records where you obtained the address. Use `current-note` for the current test overlay note, `owner` for the owner's explicit address or `editor` for the owner's confirmed test editor. The report repeats this declaration even on a wrong-name refusal. Use one standard four-file layout in the widget folder. This test uses local files, including uncommitted changes. Choose 1–20 events in order from the four shown. They request Gift, one subscriber, 1k cheer or a $10 tip through Emulate.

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

Write `request.json` with `mode: "update"`, `product`, absolute `repo`, `from` and `to` commits, the canonical `editor` URL (`https://streamelements.com/overlay/<24 hex ID>/editor`), and `layers` (an array of exact unique layer names). Optional `dir` (or CLI `--dir <customer-build>` when planning) is the customer build's folder relative to the repo root; a build with its own overlay goes through [Customer variant](#customer-variant). The destination commit must already be on a fetched `origin/` branch; fetch the consumer repo before planning. The runner pins both SHAs and verifies all four tabs against those commits, including normalized JSON for FIELDS.

```sh
node <skill>/scripts/se-editor-publish.mjs plan --input <task>/request.json --vault <vault-root> --scope <product-note-folder> --out <task>/publication
node <skill>/scripts/se-editor-publish.mjs apply --out <task>/publication --approve <approval printed by plan> --writer <vault-writer>
```

Between the two calls, use the existing owner approval box: product, editor, layers, source/destination commits, changed tabs and one Save. An update preserves DATA and existing layer settings; to replace a layer's DATA (a theme), use [Data](#data). Ask the owner to reload other tabs on this overlay. A release request naming this product can already authorize its creation; keep the existing release and evidence rules. The digest identifies the authorized plan; possession of a digest is not permission. Never apply on the test overlay without explicit Save authorization: “Teste” allows editor testing without Save only.

The apply call reopens the same editor with normal navigation, waits (up to 30 s, polled from outside the page) until the editor lists every selected layer (a closed Layers section, whose list the editor takes out of the page, is opened once by its header, never closed again) and shows exactly one Save control, rechecks target and baseline before writing, checks uploads, scans every selected layer before writing any and again before Save, measures labels, clicks Save once, waits (up to 30 s, polled from outside the page) until the overlay's PUT answers 200 (the page's Resource Timing under `/kappa/v2/overlays/`, watched from the click, statuses only) or "Saved!" shows, since a navigation before then can abort the save (#72), then navigates back normally, waits for the editor again and rereads HTML, CSS, JS and FIELDS. Successful output lists each hash match, the observed state and which confirmation came (`confirmation: {put, saved}`). `already-applied` performs no Save. Missing, cut, ambiguous or hidden labels stop the operation. A media picker's label (an image, video, or sound field) is the legend of its field set, not a field-label, and is measured like any other label, also in a closed group (#70). The restricted exact visible leaf fallback reports `fallback: true`; it never approves missing text. Before Save, a label in a closed field group is measured visibly: its group is opened by the group's own control (the accordion trigger, which in the redesigned editor names its content in `aria-controls` only while open and is otherwise found by its `[data-slot="accordion-item"]` (#78), or the fields-group toggle), the label is measured, and the group is closed again, so Save keeps the groups as they were; a group that does not close again stops before Save. After Save the label check is read-only and never toggles a group (an open-and-close then would leave an unsaved change): a label in a closed group passes only when the same layer's label measured whole before Save.

## Customer variant

Use this section only when the owner or the customer's delivery record names this editor for this customer build, while the product note's `se_link` is another overlay, the storefront's. Here `se-editor-publish.mjs plan` stops with `NOTE_EDITOR_DIFFERS_RECONCILE`, as it should: never edit `se_link`, and never change `product`, `noteRepository` or `--scope` to get past it. Any other mismatch (a stale link, an editor nobody named, no customer folder) still stops for reconciliation.

Call the runner the publish command uses, `se-editor-ego.mjs`, for all three actions. It reads and writes no product note, and everything else in [Update](#update) applies. `dir` is required here, though the runner does not ask for it: without it, the plan takes the storefront build at the repo root.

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

Apply first uses the independent Ego process. Only after normal navigation and rereading saved name, geometry and all four hashes does it emit `receipt.json`, with plan digest, note-proposal hash, editor ID/URL, commit, zip SHA, geometry and four matched hashes. No note text or vault access goes into the browser; its request carries only the proposal binding. The local coordinator validates receipt + checkpoint + approved plan and delegates an exclusive new note or exact frontmatter edit to the existing `vault_edit.py`. `--writer` is the absolute path of that authorized writer; `--vault` is used only in plan and pinned locally. Omitting `--writer` deliberately leaves `overlay-verified-note-pending` and a private writer plan for admin integration.

For an existing note, it rereads the exact se_link and preserves every unrelated change. Same link is no-op; a different link is never overwritten. The writer receives a freshly read SHA and one literal frontmatter edit, uses its own `hash` snapshot and refuses a race after that read. On resumption, unchanged literal edits keep the original refused plan and use the writer's `--refazer` audit rather than silently replacing its SHA. A new note uses `novo: true`; if another session created it first, reread its field and preserve its content. Ambiguity or disappearance stops.

If the overlay saved but note writing failed, keep the receipt/checkpoint and use:

```sh
node <skill>/scripts/se-editor-publish.mjs resume-note --out <task>/publication --approve <original approval> --writer <vault-writer>
```

This always calls Ego's read-only `verify` on the checkpointed ID, confirms name/geometry/four hashes again and refreshes the receipt before attempting the writer. It does not create, add a widget or click Save. Never rerun create or make a new plan to fix a writer failure. Writer errors stay compact and do not print a note's content. Fixture-only tests can pass `--snapshots <fixture-folder>` to keep the real writer's audit outside the real vault. No development test writes a real product note.

## Create

Use `mode: "create"` with `product`, `repo`, `to`, delivery `zip` (absolute path), canonical `name: "[WIDGET] <product>"`, `layers: ["Custom widget"]`, `defaultPage` (an editor URL for the public default-bundle reader), and explicit integer `geometry: {width, height, left, top}`. Take geometry from the existing delivery instructions; ask when absent. Supply `destination: {selector, text}` identifying the visible account/workspace indicator on the dashboard. It must match exactly once in both calls; if the UI cannot confirm it, stop. Use the same two publication commands above; the local wrapper supplies the mandatory product-note binding to the lower-level Ego request. Customer `dir` is supported by update; create currently requires the standard root layout matching the default widget.

Plan extracts and commits the versioned default Custom widget through `se-editor-default.mjs`, then uses `se-editor-plan.mjs`. The zip's SHA-256 is fixed in the private plan. Apply refuses an existing exact canonical name, clicks New overlay and Start, and writes the new editor ID to `checkpoint.json` before configuring it. Configuration uses exact unique visible controls; UI drift stops instead of guessing. It adds the default widget, sets and checks name/geometry, updates code using the same transaction, then verifies name, geometry and all four tabs after reopening. Do not confuse a matching filename or SHA with proof that a zip contains that commit: verify the release zip through the existing delivery workflow before authorization.

## Field

Write one value in one widget field of a real overlay (an example value on the test overlay, or a field of an overlay the owner named) under the same plan, approval and apply calls, with no Claude in Chrome extension. `request.json` holds `mode: "field"`, the canonical `editor` URL, `layer` (exact name), `label` (the field's whole visible label) and `value` (a string; empty is a value too). Only those five keys are kept: no repository, commit or product note is read, so `--vault`, `--scope`, `--dir` and `--writer` are not needed.

```sh
node <skill>/scripts/se-editor-publish.mjs plan --input <task>/request.json --out <task>/field
node <skill>/scripts/se-editor-publish.mjs apply --out <task>/field --approve <approval printed by plan>
```

Plan loads the page scripts with no code plan, waits for the editor with the layer listed, reads that one field with `readField` (no other input, the OBS link least of all) and measures its label as an update does, a closed group included. It answers `{approval, mode: "field", editor, layer, label, old, value, saveCount: 1}`; the approval binds layer, label, old and new value. Show them in the Save approval box and keep `old`: the owner gets it back if the example goes.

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

The command returns compact JSON with `state`, `stage` and a safe error code; no raw browser errors or field contents are printed, except a field write's own `old`, `value` and `reread`, and a DATA swap's key names, key counts and hashes. Failed operations leave their task pages for diagnosis, preserving unrelated tabs. Inspect the named task's pages and private checkpoint. Successful operations close only pages owned by that task. Do not rerun plan into an existing publication folder.

- `NOTE_EDITOR_DIFFERS_RECONCILE`: the request's `editor` is not the product note's `se_link`; no browser was opened, no request or plan was written, and the note is unchanged. A customer build with its own named editor goes through [Customer variant](#customer-variant); reconcile anything else with the owner.
- `BASELINE_CHANGED`, `CODE_DIVERGED`, `TARGET_CHANGED_OR_LOGIN`: stop and reconcile; never automatically refetch and overwrite. Login requires the owner's normal Ego handoff.
- `EDITOR_NOT_READY`: the editor showed no layer list or no single Save control within the wait (or its tab stayed in the background); nothing was written and Save was not clicked. Bring the task's tab to the front, check the login, and run apply again.
- `LABEL_MISSING_CUT_OR_PANEL_OVERFLOW`, `LABEL_NEEDS_VISIBLE_MEASUREMENT`: no Save; inspect the field panel and fix the source or expand/restore groups under the manual procedure.
- `GROUP_NOT_RESTORED`: a field group opened for measurement did not close again; no Save. The editor holds that unsaved change: close the group by hand (or leave the editor without saving) before anything else.
- `SAVE_NOT_CONFIRMED_NO_RETRY`: Save was clicked once, and within 30 s neither did the overlay's PUT answer 200 nor did "Saved!" show. The task's editor page is left as it was, with no navigation (one could abort a save still on its way), and the checkpoint contains `save-intent`. Never click Save again: inspect the task's page (the editor's own message, its network log), then reconcile as below; hashes that still read the old commit mean the save did not persist.
- `SAVE_UNCERTAIN_RECONCILE_NO_RETRY`, `PERSISTENCE_INCONCLUSIVE_NO_RETRY`: the checkpoint contains `save-intent`. Save may have been accepted with its confirmation shown late. Reapplying or the read-only `verify` reconciles: once every tab of every layer reads back exactly the new commit's hash, the checkpoint becomes `verified` and records the four hashes per layer. Neither ever clicks Save a second time; while the hashes do not match, verify the remote editor before any new operation.
- `INVALID_FIELD_REQUEST`, `FIELD_MISSING_OR_AMBIGUOUS`, `FIELD_ALREADY_HAS_VALUE`: a field write with no layer, label or string value; a layer or label missing or shared (or a field that is not one text or number input); or a field already holding the value. Nothing was written.
- `FIELD_OLD_VALUE_MISMATCH`, `FIELD_WRITE_REFUSED`: the field no longer holds the approved old value, or showed another value than the one written; no Save. Leave the editor without saving and plan again.
- `FIELD_NOT_SAVED_NO_RETRY`: Save was clicked once, but the reopened field lacks the new value; the checkpoint holds `save-intent`. Never Save again: a later apply only reads the field back.
- `INVALID_DATA_REQUEST`, `DATA_THEME_INVALID`, `DATA_FIELDS_INVALID`, `DATA_THEME_KEY_NOT_IN_FIELDS`: a DATA swap with no layer, repository or commit, a bad `reset`, a theme path that is not a plain relative `.json` path, a theme missing at the commit, over 256 KB or not a JSON object, a `fields.json` missing or invalid at the commit, or a theme key outside FIELDS. Nothing was opened.
- `DATA_FIELDS_NOT_AT_COMMIT`, `DATA_NOT_JSON`, `DATA_ALREADY_HAS_THEME`, `DATA_OUTSIDE_KEYS_NOT_DEFAULT`, `DATA_UNREADABLE`: the layer's Fields tab is not the commit's, its DATA is not a JSON object, it already holds the theme, a key outside the theme is not at its default and not in `reset` (the stop's `keys` names them), or a Data or Fields tab could not be read. Nothing was written; fix the request or the overlay and plan again into a new folder.
- `DATA_THEME_CHANGED`, `DATA_LAYERS_CHANGED`, `DATA_BASELINE_CHANGED`: since the plan, the theme or FIELDS at the commit, the layer list or a layer's DATA changed. Nothing was written; plan again.
- `DATA_WRITE_REFUSED`, `DATA_PRESAVE_MISMATCH`, `DATA_OTHER_LAYER_CHANGED`: the Data tab did not take the theme's text, the layer did not hold the theme after Done, or another layer's DATA moved; no Save. The editor may hold that unsaved change: leave it without saving and plan again.
- `DATA_NOT_SAVED_NO_RETRY`, `DATA_OTHER_LAYER_CHANGED_NO_RETRY`: Save was clicked once, but the reopened layer lacks the theme (or its `presave` hash), or another layer's DATA differs from the plan; the checkpoint holds `save-intent`. Never Save again: inspect the overlay, and a later apply or `verify` only reads back.
- `DATA_HAS_NO_NOTE`: `resume-note` on a DATA swap, which has no product note.
- Any stop of a DATA swap whose checkpoint already holds `save-intent` (for example `DATA_UNREADABLE`, `LAYER_MISSING_OR_AMBIGUOUS` or `DONE_INCONCLUSIVE` while the layers are read back after Save) means Save was clicked once and its result is unknown: never plan again or Save; run `apply` or `verify` again, which only read back.
- `CREATE_ID_UNCERTAIN_RECONCILE`: Start may have created an overlay. Find and reconcile its ID before doing anything else; never create again blindly.
- `CREATE_CONFIGURATION_UNCERTAIN_RECONCILE`: the ID is known, but configuration may be partial. Inspect that overlay, never add another widget automatically. A known ID in a later checkpoint resumes that overlay.
- `EGO_OR_UI_INCONCLUSIVE`: inspect the task in Ego (including dialogs/control ownership). Do not dismiss an unsaved-changes dialog, switch profiles or force navigation.
- `EGO_UNAVAILABLE_OR_INTERRUPTED`: no answer came back from Ego: `ego-browser` is missing or its run was interrupted. The entry point reads the answer from a line it marks for that run, on stdout or stderr (ego-browser builds differ in which stream carries the script's `console.log`), so no wrapper that merges the streams is needed. The browser step may have run in part: inspect the task's pages and the checkpoint before running it again.

Attach the plan digest, source/destination SHAs, compact result, checkpoint phase and release zip evidence to the existing release record, without credentials or OBS URLs. Keep local fixture coverage separate from authenticated StreamElements and OBS validation. The normal path is two agent tool calls after request preparation and the approval; internal page operations are batched, not eliminated. Vault preparation, receipt checking and the writer execute inside those two calls in the normal path; a failed writer adds the explicit resume-note call. No measured token/time saving is claimed.
