# Ego publication

Publish through the real StreamElements UI with Ego, never an unofficial mutation API. Read the installed `ego-browser skill` and check the machine before the first browser operation. Use Node 24. Inputs, uploads, plan, checkpoint, `result.json` and evidence belong in the task's `.cache/` directory; keep them private and out of git. Nothing reads authentication inputs, OBS links or DATA. Page-script source and widget source travel from local files to the page without entering agent context.

## Update

Write `request.json` with `mode: "update"`, `product`, absolute `repo`, `from` and `to` commits, the canonical `editor` URL (`https://streamelements.com/overlay/<24 hex ID>/editor`), and `layers` (an array of exact unique layer names). Optional `dir` (or CLI `--dir <customer-build>` when planning) is the customer build's folder relative to the repo root. The destination commit must already be on a fetched `origin/` branch; fetch the consumer repo before planning. The runner pins both SHAs and verifies all four tabs against those commits, including normalized JSON for FIELDS.

```sh
node <skill>/scripts/se-editor-publish.mjs plan --input <task>/request.json --vault <vault-root> --scope <product-note-folder> --out <task>/publication
node <skill>/scripts/se-editor-publish.mjs apply --out <task>/publication --approve <approval printed by plan> --writer <vault-writer>
```

Between the two calls, use the existing owner approval box: product, editor, layers, source/destination commits, changed tabs and one Save. DATA and existing layer settings are preserved. Ask the owner to reload other tabs on this overlay. A release request naming this product can already authorize its creation; keep the existing release and evidence rules. The digest identifies the authorized plan; possession of a digest is not permission. Never apply on the test overlay without explicit Save authorization: “Teste” allows editor testing without Save only.

The apply call reopens the same editor with normal navigation, rechecks target and baseline before writing, checks uploads, scans every selected layer before writing any and again before Save, measures labels, clicks Save once, navigates back normally and rereads HTML, CSS, JS and FIELDS. Successful output lists each hash match and the observed state. `already-applied` performs no Save. Missing, cut, ambiguous or hidden labels stop the operation. The restricted exact visible leaf fallback reports `fallback: true`; it never approves missing text. Closed groups require diagnosis and visible measurement before a new authorized plan.

## Product note and shared approval

Resolve the vault root, product-note folder and authorized writer from the vault's AGENTS and tooling instructions; the CLI takes explicit paths and does not encode central vault locations. The planner searches only the selected product-note folder by canonical filename and the known repository identity (`noteRepository` in the request when the note's public repo URL differs from the local checkout). Before planning, follow `/produto`'s scoped name/subject check against the project's index; exact filename/repository matching cannot resolve semantic aliases. Pass the correct canonical product title in the request. More than one candidate, a mismatched title or a different existing editor link stops for reconciliation. A valid existing `se_link` returns `reuse-existing-overlay`; use update with that editor and its known `from` commit, never allocate another overlay.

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

## Failures and resumption

The command returns compact JSON with `state`, `stage` and a safe error code; no raw browser errors or field contents are printed. Failed operations leave their task pages for diagnosis, preserving unrelated tabs. Inspect the named task's pages and private checkpoint. Successful operations close only pages owned by that task. Do not rerun plan into an existing publication folder.

- `BASELINE_CHANGED`, `CODE_DIVERGED`, `TARGET_CHANGED_OR_LOGIN`: stop and reconcile; never automatically refetch and overwrite. Login requires the owner's normal Ego handoff.
- `LABEL_MISSING_CUT_OR_PANEL_OVERFLOW`, `LABEL_NEEDS_VISIBLE_MEASUREMENT`: no Save; inspect the field panel and fix the source or expand/restore groups under the manual procedure.
- `SAVE_UNCERTAIN_RECONCILE_NO_RETRY`, `PERSISTENCE_INCONCLUSIVE_NO_RETRY`: the checkpoint contains `save-intent`. Reapplying can only confirm an already applied result; it cannot issue another Save. Verify the remote editor before any new operation.
- `CREATE_ID_UNCERTAIN_RECONCILE`: Start may have created an overlay. Find and reconcile its ID before doing anything else; never create again blindly.
- `CREATE_CONFIGURATION_UNCERTAIN_RECONCILE`: the ID is known, but configuration may be partial. Inspect that overlay, never add another widget automatically. A known ID in a later checkpoint resumes that overlay.
- `EGO_OR_UI_INCONCLUSIVE`: inspect the task in Ego (including dialogs/control ownership). Do not dismiss an unsaved-changes dialog, switch profiles or force navigation.

Attach the plan digest, source/destination SHAs, compact result, checkpoint phase and release zip evidence to the existing release record, without credentials or OBS URLs. Keep local fixture coverage separate from authenticated StreamElements and OBS validation. The normal path is two agent tool calls after request preparation and the approval; internal page operations are batched, not eliminated. Vault preparation, receipt checking and the writer execute inside those two calls in the normal path; a failed writer adds the explicit resume-note call. No measured token/time saving is claimed.
