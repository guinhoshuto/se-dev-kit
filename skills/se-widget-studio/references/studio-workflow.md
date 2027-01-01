# Studio workflow

The client (`scripts/studio-client.mjs`) uses only Node.js built-ins and the Studio HTTP API; `--config` also uses the engine of the Studio checkout the skill runs from. In the examples, `SKILL_DIR` means the real path of the directory containing this skill and `STUDIO_DIR` the Studio checkout. Agents load the skill through a link (`~/.claude/skills/se-widget-studio`), where `../..` is `~/.claude`, so resolve both before the first command: `SKILL_DIR="$(realpath <skill>)"` and `STUDIO_DIR="$(realpath "$SKILL_DIR/../..")"`. Do not create a shell variable named `HOME` or expose access-file contents.

The client talks to the local Studio, `http://127.0.0.1:4310`, unless `--origin` or `SE_WIDGET_STUDIO_URL` selects another one. The hosted deployment is paused (see [its section](#hosted-deployment-paused)).

## Start the local Studio

The local Studio is the Studio web app, served by the checkout on loopback, with its projects in `$STUDIO_DIR/.studio-data/` and its jobs run on this machine. Before the first client command of a task, ask it for its build:

```sh
curl -s http://127.0.0.1:4310/api/v1/version
```

- No answer: start it. In `$STUDIO_DIR`, on `main`, with Node 24 first in `PATH` (`/opt/homebrew/opt/node@24/bin` on the Studio's Mac), run `npm run build` when `.next/` is missing or older than the checkout's last commit, then `npm run serve` in the background, its output to `$STUDIO_DIR/.cache/studio-server.log`, and record its PID in a file of your own, `PID_FILE`, in your task's folder (for example `<task-folder>/studio-server.pid`; never a name other sessions share):

  ```sh
  cd "$STUDIO_DIR"
  PATH=/opt/homebrew/opt/node@24/bin:$PATH nohup npm run serve >> .cache/studio-server.log 2>&1 &
  echo $! > "$PID_FILE"
  ```

  Wait until the version route answers. You started it: when the task ends, stop it with `stop`, never with `kill`, `pkill`, or by its port:

  ```sh
  node "$SKILL_DIR/scripts/studio-client.mjs" stop --pid-file "$PID_FILE"    # {"origin":"http://127.0.0.1:4310","running":false,"stopped":[<pid>,…]}
  ```

  Every session uses the server on the port, not only the one that started it, and a local job runs inside the server process: stopping it with a job of any project active kills that job. So `stop` first checks that what listens on the port is the recorded process or one of its children, then asks the Studio how many jobs of every project are active (`GET /api/v1/active-jobs`, which `studio-client.mjs active` prints); with a count above 0 it names it and exits with 1, and so it does when the count cannot be read or the server is not the one you recorded, sending no signal. Then leave the Studio running and say so in your answer. Otherwise it sends SIGTERM to the recorded process and its children and waits, up to 30 s, until the version route no longer answers; when the Studio still answers after that, it fails without sending anything else: tell the user. The count needs no capability and names no project or job.
- An answer whose `commit` is not `git -C "$STUDIO_DIR" rev-parse HEAD`, or whose `dirty` is true: another session's server is running an older or uncommitted build. Do not stop it; tell the user, and work with it only if the change you need is already in that build.
- `npm run build` writes about 330 MB to `.next/`. It and the server's jobs follow the machine rules: check free disk first, and render one job at a time.

The Studio checkout works on `main` only; a branch under review lives in a worktree (see the checkout's `AGENTS.md`). The local Studio accepts loopback hosts only.

## Import a production widget

The helper autodetects either `widget.html + widget.css + widget.js + widget.json` or `index.html + style.css + script.js + fields.json`. It reads the production files without modifying them. With no `--access-out`, the private bundle is stored under the user's `~/.se-widget-studio` directory.

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" import \
  --widget-root /absolute/path/to/widget \
  --name "Widget name"
```

Use `--catalog /absolute/path/to/catalog.json` when the widget needs Studio metadata. The catalog may contain top-level `channel`, `themes`, `fixtures`, `scenes`, `scenarios`, `recipes`, and `assets`; `widget` may contain only `viewport`, `ready`, and `fieldUpdate` (see [catalog-authoring.md](catalog-authoring.md#field-changes)). Real production source always wins and cannot be overridden by the catalog. `--origin` selects another Studio.

Local assets are opt-in; the helper never scans or uploads the rest of the widget directory. Declare each required file with a safe destination and a path relative to the widget root:

```json
{
  "assets": [
    {"path": "assets/logo.png", "file": "assets/logo.png", "contentType": "image/png"},
    {"path": "fonts/widget.woff2", "file": "fonts/widget.woff2", "contentType": "font/woff2"}
  ]
}
```

These skill-only `file` entries are uploaded through private reservations after project creation and become ordinary immutable `uploadId` assets in the final revision. Files are contained under the widget root, limited to 10 MiB each and 100 MiB total. Public `url` and inline `content` asset sources use the API schema directly.

Creation writes a new project to the selected Studio. Confirm the intended widget root and, when it is not the local Studio, the target origin before running it. The command prints only safe identifiers and the access-file path. If the response is uncertain, do not import again; inspect the access file or service state first.

If `import` prints `"status": "blocked"`, the project already exists and the output lists its `diagnostics` (`status` shows them again). Fix the catalog, then `pull` and `push` on that same project; do not import again.

When the catalog uses `sws-sample:` references, `import` and `push` first check them, before any change: offline against `sample-media/manifest.json` of the Studio repository (`$STUDIO_DIR/sample-media/manifest.json`, present when the skill runs from a checkout or a linked skill directory), then against `GET /api/v1/sample-media` on the selected origin. If the Studio answers that it does not support them or does not serve a reference, nothing is created or pushed: stop and tell the user that the Studio must be updated first (for the local Studio: pull, build, and restart it). Do not upload, draw, or generate images as a workaround.

### Widgets with a local Studio config

Import a widget that has a `se-widget-studio.config.mjs` with `--config` in place of `--widget-root` and `--catalog`. The helper reads the config with the engine of the Studio checkout the skill runs from, exactly as the local CLI does, and nothing in the widget directory changes:

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" import \
  --config /absolute/path/to/widget/se-widget-studio.config.mjs \
  --recipes gallery-stills,hero-video
```

- Each catalog glob becomes an array; a plain field-data file, such as a production theme preset, gets the ID the local CLI derives from its file name. `widget.viewport`, `widget.ready`, and `widget.fieldUpdate` are kept; `widget.root`, `widget.files`, `widget.assets`, and `output` are not sent.
- Every file the local CLI serves besides the production sources (the `widget.assets` matches and the files the widget source references) becomes a private upload under its path relative to the widget root, except an image that copies a built-in sample (see the last item). A field value such as `studio/media/gallery/01.jpg`, alone or in an array, names that file in the local CLI, the hosted preview, and hosted jobs alike. `/__sws/widget/<path>` values become `<path>`, a recipe matrix `"*"` becomes every theme ID, and `outputs.video.keepFrames` is dropped because jobs never publish frames (keep frames with the local CLI).
- `--recipes` keeps only those recipes and the scenes, themes, and fixtures they use, and leaves scenarios out. Without it, a config that exceeds a per-revision limit is refused with the counts; group recipes as in "Plan a large batch".
- The helper refuses production files outside the two layouts above, `widget.adapter`, and `widget.assets` that match an HTML file. It warns on stderr when the checkout's engine build is dirty or older than its source: run `npm run build:engine` in the checkout, then import. It also prints `validate`'s `FIXTURE_NETWORK_URL` warning on stderr when the config's test data names an external URL, which the render blocks (see "External URL in the catalog" in [known-limits.md](known-limits.md#capture)); the catalog is still written or imported. A copied skill has no checkout, so `--config` fails there; build the catalog by hand following these rules and pass `--catalog`.
- `catalog --config <file> [--recipes <ids>] --out <new-json>` writes the same catalog without contacting any Studio. Use it to inspect what an import would send, to take the arrays of the next recipe group when you `pull` and `push` (keep the draft's `assets`), or to edit before `import --widget-root <root> --catalog <json>`.
- Test media are the Studio's sample images, never uploads: uploads cannot be deleted, a local upload is limited to 4 MB, and uploads share the editor preview's budget (8 MiB in the local Studio, 3 MiB hosted), so a widget whose uploads exceed it imports and renders but does not preview. `import --config` and `catalog --config` replace every image that copies a sample, byte for byte or as the generated original the sample was recompressed from, with its `sws-sample:` reference in every value that names it, leave the file out of the uploads, and print a `Sample copy:` line for it on stderr. A copy that the widget's own HTML, CSS, JavaScript, or FIELDS load stays an upload. Renders from a recompressed sample are not byte-identical to renders from the original. Before the first import of a widget with test media, run `catalog` and read its `assets`: replace any other test image listed there with a sample from [the sample table](catalog-authoring.md#sample-media) in the JSON that `catalog` writes, never in the widget directory, adding the backdrop's paired `color` to a background that has none and dropping the image's `assets` entry; then import that JSON with `--catalog`. Upload a test image only when the user asks for those exact pixels, and keep the uploads under the preview budget. Where a widget has no test media at all, use samples rather than creating images.

## Open and manipulate

Open the fragment-based private editor without putting its capability in the shell command:

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" open-editor --access /absolute/private/access.json
```

For code-driven manipulation, pull a complete capability-free draft into the writable workspace:

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" pull \
  --access /absolute/private/access.json \
  --draft-out /absolute/workspace/.studio-data/widget-draft.json
```

Edit only `snapshot` in that JSON. Preserve `origin`, `projectId`, `revisionId`, and `etag`. Push the full replacement:

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" push \
  --access /absolute/private/access.json \
  --draft /absolute/workspace/.studio-data/widget-draft.json
```

`push` uses the draft's original `etag`. HTTP 409 means another revision won; pull a fresh draft, compare, and reconcile deliberately. Previous revisions remain immutable.

Use `status --access ...` for a safe summary of the current revision, diagnostics, and jobs. It never prints source or capabilities.

To find which access file belongs to which project, list them; never `cat`, `jq`, or otherwise print an access file, since its `editorUrl` carries the project key:

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" projects
```

It reads every `access-*.json` in `~/.se-widget-studio` (`--dir` selects another folder) and prints, for each, the file path, `projectId`, `origin`, `createdAt`, and the project `name` (with `updatedAt`), which it asks the project's Studio for with the key in a request header. When the Studio cannot say, `name` is `null` and `nameUnavailable` says why (`No Studio is running at …`, an HTTP status for a project the Studio no longer has). A file it cannot read is listed under `unreadable` with its path and the reason, never its content.

## Test and render

Use a scenario ID or `all` for tests. Use a recipe ID, `scene:<scene-id>`, or `video:<scene-id>` for rendering.

```sh
node "$SKILL_DIR/scripts/studio-client.mjs" run \
  --access /absolute/private/access.json \
  --kind test \
  --selection all \
  --output-dir /absolute/new/test-output

node "$SKILL_DIR/scripts/studio-client.mjs" run \
  --access /absolute/private/access.json \
  --kind render \
  --selection listing-video \
  --output-dir /absolute/new/render-output

node "$SKILL_DIR/scripts/studio-client.mjs" download \
  --job <job-id> \
  --access /absolute/private/access.json \
  --output-dir /absolute/new/render-output-2
```

The output directory must not exist. The command never cleans or overwrites it. It stops on a terminal job status, verifies every download against server metadata, and writes a capability-free `job.json` report beside the artifacts. A failed test still downloads its `test-report.json` and writes `job.json` with `"status": "failed"`, prints each failed check on stderr as `Failed check <id>: <errors>`, and exits with 1; read the report for the details. A failed render downloads nothing and leaves no output directory. When the render manifest or the test report lists Google Fonts issues, it prints them on one stderr line and adds them as `fontIssues` to its JSON and to `job.json`; read them before using the media. A local job has two hours from its creation, including up to 30 minutes waiting for the render slot while another render holds it; `run` polls for the same time. On a local Studio, `run` first waits for the machine before it submits the job (see the limits below), and that wait does not count. A poll that loses the connection to the Studio (refused, reset, closed, or out of time) is asked again, up to 5 in a row; after that `run` fails with a message that names the job, which was submitted and may still be running. Never submit it again: check it with `status`, and once it is completed download it with `download --job <job-id> --access … --output-dir <new-dir>`, which writes the same files and `job.json` as `run` (kind and selection from the job record), refuses a job that is still queued or running, and needs a new directory, since the interrupted one may hold part of the files. A connection lost while the artifacts download is not asked again; it names the same `download --job` command. `run` polls every 5 s and reads only that job's record; never watch a job by calling `status` in a loop, because each `status` reads the project's whole revision and job history.

Each downloaded file is `<NNN>-<basename>` (`000-manifest.json`, `001-a.png`), and `job.json` gives its path in the job as `name` (`listing-video/a.png`), the path the render manifest uses. To show a render job's media, write the review page over the output directory with the Studio checkout's CLI:

```sh
node "$STUDIO_DIR/dist/cli/index.js" review /absolute/review/index.html /absolute/new/render-output
```

`--trails` and `--sheet <seconds>` work on that folder too: they decode the downloaded MP4 (a job keeps no frames) with the local FFmpeg.

Each render manifest in the folder becomes a section, every image and video under its review code (`LT-03`), linked to its downloaded file relative to the page; the test report stays out. A code is the file's position in its recipe, so every render of an unchanged recipe gives a file the same code; a review round that drops, adds, or reorders scenes takes a new recipe ID (`data-templates-2` gives `DT2-01`), so that no code already quoted in a review names another file. Several output directories, or a folder that holds them, go on one page. A folder written by a client that predates `name` is matched by basename and refused with `REVIEW_JOB_AMBIGUOUS` or `REVIEW_JOB_FILE_MISSING` when one is shared or absent: run the job again with the current client.

Start a recipe ID with a letter: the review code takes the ID's initials, and `01-first-look` gives `0FL-01`, which the vault's review kit and `entrega.py` do not cite (se-auto-inc-bar, 2026-11-13).

### Run a local batch

From this Studio checkout's build, run an ordered list of jobs for one widget under one render slot turn. Prepare the checkout with `npm run build` on Node 24.

```sh
node "$SKILL_DIR/scripts/studio-batch.mjs" --plan /absolute/batch.json
```

```json
{
  "import": {"widgetRoot": "/absolute/widget", "catalog": "/absolute/catalog.json"},
  "jobs": [
    {"kind": "test", "selection": "all", "outputDir": "review/test"},
    {"kind": "render", "selection": "scene:hero", "outputDir": "review/hero"}
  ]
}
```

Paths are relative to the plan file. `catalog` is optional. Use `"config": "/absolute/se-widget-studio.config.mjs"` in place of `widgetRoot` and `catalog` to execute an explicitly trusted local configuration. Its optional `recipes` list limits the catalog like `import --config --recipes`. Every job needs a new, distinct output directory. Use `--help` for the plan format.

Before asking for the render slot, the batch checks the plan, sample references, upload sizes and both the initial and final project snapshots. It starts its own loopback Studio on a private port. Projects stay isolated in a temporary directory. The checkout keeps its font cache between batches. It imports one project and verifies each job's downloads before starting the next. After an error or signal, it finishes draining any accepted job before stopping its server and releasing the slot. Completed outputs stay available. A failure after startup can retain private access and job records in the directory named on stderr. Inspect the records before deciding whether another submission is appropriate. Keep the directory private.

## Motion against a reference

A widget that recreates a reference video is measured against it before a preview or a render reaches the owner, in every phase of its motion: entrance, growth, swap, exit. Checking times and audio does not replace this: on 2026-12-20 Gift Box Alerts reached the owner twice with the box rising 29 px before it opened, where the reference grows in place.

`track-diff` pairs frames by absolute time and stretches a render of another shape to the reference's size (`ASPECT_DIFFERS`), so cut one clip per phase from each video first:

- Both clips start on the same moment of the motion, have the same frame count and fps, and stop before the next phase starts.
- Crop the reference to the render's width and height, with the element at the same place and size. Scale it first when the element's size differs.

Follow the element with two seeds per clip, because neither measures both properties:

- Position: `box:`, the same size on both sides. On a flat face it reads the scale up to 5% wrong.
- Scale: `color:` of the element's main surface, each side with its own colour. The mask's centre moves as the element grows, so it gives no position. A colour that also appears elsewhere in the frame needs a tighter crop, the same size on both sides.

Look at each track's `overlay-*.png` before trusting it. The `video-extractor` skill explains the seeds.

```sh
EXTRACTOR=~/dev/firulas/video-extractor/bin/video-extractor

ffmpeg -ss <start> -i <reference.mp4> -frames:v <n> -vf crop=<w>:<h>:<x>:<y> -an -c:v libx264 -crf 12 growth-reference.mp4
ffmpeg -ss <start> -i <render.mp4> -frames:v <n> -an -c:v libx264 -crf 12 growth-render.mp4

"$EXTRACTOR" track growth-reference.mp4 --seed "box:<x>,<y>,<w>,<h>@0" --out growth-box-reference --json --no-wait
"$EXTRACTOR" track growth-render.mp4 --seed "box:<x>,<y>,<w>,<h>@0" --out growth-box-render --json --no-wait
"$EXTRACTOR" track-diff growth-box-reference growth-box-render --json > growth-position.json

"$EXTRACTOR" track growth-reference.mp4 --seed "color:#<RRGGBB>~25@0" --out growth-color-reference --json --no-wait
"$EXTRACTOR" track growth-render.mp4 --seed "color:#<RRGGBB>~25@0" --out growth-color-render --json --no-wait
"$EXTRACTOR" track-diff growth-color-reference growth-color-render --json > growth-scale.json

node "$SKILL_DIR/scripts/motion-verdict.mjs" growth:position=growth-position.json growth:scale=growth-scale.json
```

One `motion-verdict.mjs` call takes every phase, each with both properties, and prints a Markdown table; it exits with 1 when a row is `BLOCKED` and 2 when a file or an argument is wrong. A row is `OK` within this tolerance:

- The largest residual is at most 3 px of position, at the reference clip's size, and 0.03 of scale, where 1 is the element's size in the first frame. When the reference's largest step between two consecutive frames is larger, that step is the limit: a render sampled a fraction of a frame apart differs by up to that much on a fast move.
- The render runs at most 1 frame early or late. An element that holds its position has no offset, which does not block.
- At least half of the frames were compared. A property that could not be measured blocks.

A constant displacement does not count, since the residual leaves it out. On the growth of that widget, the version with the jump read 27.9 px against a limit of 3 and the approved one 0; on its drop, the approved one read 13.1 px against a limit of 28.3, where a flat 3 px would have blocked it.

`BLOCKED` holds the preview: fix the widget, render, and measure again, and never raise the tolerance. A deliberate departure from the reference is the owner's decision, asked with the numbers. The table goes into the report that accompanies the preview.

## Plan a large batch

A local job has no daily quota and no video length, frame-rate, or variant cap beyond the revision limits below. The machine is the limit:

- Estimate the peak disk use before submitting a video job: the final media plus the frames of its largest variant, at 1.2 bytes per output pixel per frame (0.3 in tutorial mode). A 15-second, 30 fps full-HD variant estimates about 1.1 GiB. The job is refused, after it is accepted, with `OUTPUT_DISK_LOW: Recipe … needs an estimated peak of … which has … free` when that exceeds 70% of the free space; free disk or shorten the variant rather than retrying. Frames are deleted after each validated encode.
- Local `run` checks `GET /api/v1/active-jobs` and, if any jobs are active, checks this project with its private access. An active job here stops the command immediately. Two active jobs elsewhere make it wait for capacity. If another submission wins the race (HTTP 429), it checks again and retries with its original arrival. Capacity and machine readiness share a four-hour limit. During the machine wait the client probes `GET /api/v1/version` before each check and every 20 seconds. A refused connection ends the wait and removes the ticket.
- When only the slot, its queue and possibly memory block it, the client queues as `vez: se-widget-studio.job`. A chain using `hold --ceder` yields to it. If the machine is busy at its turn, it keeps its ticket until the check clears. It submits with the ticket still live and waits up to 30 seconds for the worker to appear. The first pass uses the client's arrival time. The worker reports slot and machine waits in job progress and has 30 minutes for both before `RENDER_SLOT_TIMEOUT` or `MACHINE_BUSY_TIMEOUT`.
- **Several short jobs for one pack** should share one turn. Follow [Run a local batch](#run-a-local-batch) to list the jobs in a plan and run them in order with `studio-batch.mjs --plan`. On 2026-12-28, two 15-job runs under a single turn took 404 s and 345 s. Another pack took 12 min 36 s for 15 batches and a third took 8 min 26 s for five widgets.
- Keep every artifact within 512 MiB and a job's artifacts within 1 GiB in total.
- When the catalog exceeds a per-revision limit, group recipes so that each group's scenes, themes, and assets fit one revision. Import once; for each later group, `pull`, replace the catalog arrays in `snapshot`, `push`, and run that group's jobs. Each job stays pinned to the revision it was submitted against. Prefer this to one project per group, because projects cannot be listed or deleted.
- `scene:<id>` renders one still of a catalog scene, and `video:<id>` always records a 5-second, 30 fps H.264 MP4 without alpha. Use a recipe for any other duration, a WebM, a transparent video, or a matrix.
- Give every job its own new output directory.

## Boundaries

These hold in the local Studio and in the hosted deployment:

- Complete JSON request: 4 MB. Preview response: 10 MB in the local Studio, 4 MB in the hosted deployment (a Vercel Function's cap); base64 makes embedded uploads and samples about a third larger, so 3 MiB of them need the local Studio.
- A revision holds at most 48 themes, fixtures, scenes, scenarios, and recipes each, and at most 128 asset files and 100 MB of assets, 10 MB per file (4 MB per upload in the local Studio).
- A render recipe has at most 48 variants.
- Interactive editor preview: captured assets and the `sws-sample:` images the previewed scene uses share one budget: 8 MiB in the local Studio, 3 MiB in the hosted deployment. The preview response carries them as base64 together with the stage background image and must stay under 10 MB locally (4 MB hosted), so plan for well under the budget, background included; an image the widget HTML or CSS references directly is embedded more than once. When a revision is too large to preview, preview a smaller revision; render jobs keep the 100 MB revision budget. Sample media never count toward the 128-file or 100 MB revision budget.
- A saved revision pins each sample it uses to its SHA-256. If a Studio ever served different bytes for that reference, preview and jobs fail with `Sample media changed since this revision was saved` instead of rendering other pixels.
- One active job per project, two at once in total. A local job that a stopped server took along fails with `The local Studio stopped while this job ran, and the job stopped with it. Run the job again.` once the restarted Studio reads it (a poll, the job list, or a new job), and stops holding its project.
- There is no account recovery, capability rotation, cancel endpoint, project listing, or delete endpoint.
- Google Fonts (`fonts.googleapis.com` `/css` and `/css2`, `fonts.gstatic.com` `/s/`) are served from the Studio cache and fetched on demand, with no preparation. `/icon` and `text=` URLs are outside that list (see "Fonts"). All other runtime network access stays blocked and must be captured during preparation.

## Hosted deployment (paused)

`https://se-dev-kit.vercel.app` is paused: its Blob store is suspended over the Hobby plan's quota, and the API answers 503 naming it. Use it only when the user asks, with `--origin`. It keeps the limits that protect its personal quotas, which the local Studio does not have:

- 50 jobs, 10 projects, and 100 MiB of uploads per UTC day for the whole deployment; creation may require `STUDIO_CREATE_KEY` from the environment (never ask for its value in chat or pass it as an argument; on HTTP 403, ask the user to set it).
- A job has ten minutes from its creation. Video is limited to 15 seconds and 30 fps per variant, four variants per video recipe, and 900 frames per job; scene capture times to 15 seconds. The worker rejects an oversized recipe only after the job is accepted, and the failed job still counts against the daily limit.
- Artifacts: at most 100 MB per file and 250 MB per job.
- Jobs run HeadlessChrome 139, a Chromium build without H.264: an MP4, M4V, or MOV that the widget plays fails to load and fails the whole job with `Video failed to load: …`; use WebM (VP9) test media there. The local Studio uses the machine's Google Chrome, which plays H.264.
- Its storage has a monthly operation quota: never watch a job with `status` in a loop.
- `sws-sample:` references need a deployment that ships sample media, announced by `GET /api/v1/sample-media`; the client check prevents an older one from blocking the revision with an unrelated path error.

These are application limits, not guaranteed provider quota. Do not provision paid capacity as an implicit retry.

## Known gaps

- Revision preparation captures stylesheets, scripts, images, and `url()`/`@import` references written in the widget's HTML and CSS. Apart from Google Fonts (see "Fonts"), nothing the JavaScript requests at runtime is captured: a script injected from a CDN (for example three.js) does not load, so whatever depends on it breaks. When this would change requested marketing media, stop before submitting render jobs, name the affected themes, and ask the user how to proceed; the local CLI blocks runtime network requests as well. Do not edit the widget.

## Fonts

- Google Fonts work as in StreamElements, in the editor preview and in jobs: a stylesheet written in HTML or CSS, or one a script assigns at runtime (a `setFont()` driven by a `googleFont` field). Themes and scenes may change `googleFont` freely. Never ask to vendor a font or edit the widget because of it.
- A widget may point its font link at another family before the first one has loaded (a default font at startup, then the theme's in `onWidgetLoad`): Chrome aborts the first request, and the job serves the new font. Jobs before 2026-09-29 failed on this with `FONT_UNAVAILABLE … net::ERR_ABORTED`; run them again.
- Material Icons (`/icon`) and `text=` stylesheets written in the widget's HTML or CSS are copied into the revision at import, like any public HTTPS dependency, and render from that copy as in StreamElements; the copy does not change after import. The same URLs built at runtime, by a script or through a `{{field}}` placeholder, are not captured: jobs fail with `FONT_UNSUPPORTED`, and the editor preview cannot load them either.
- StreamElements placeholders, `{{field}}` and then `{field}`, are filled with the effective `fieldData` in HTML, CSS and JS, in preview and in jobs, by StreamElements' own rule: word names only, and a `{field}` with no such field stays as written.
- Saving a revision prewarms the font cache, and prewarm warnings appear in the revision diagnostics. A job may show `Fetching Google Fonts (pass n/4)`; a later render of the same revision does not contact Google.
- Results are in the job's `manifest.json` → `fonts` (`served` with URL and SHA-256; `issues`) and in the test report → `fonts`; `run` repeats the issues as `fontIssues`.
- Codes: `FONT_UNAVAILABLE` (Google or the cache could not serve the font; retry later), `FONT_DISCOVERY_LIMIT`, `FONT_SETTLE_TIMEOUT` and `FONT_UNSUPPORTED` (an `/icon` or `text=` URL built at runtime). The `upstream-4xx` warning means Google refused the family and the text uses the fallback, as StreamElements would.
- The `fonts-ready-forced` and `fonts-ready-stalled` warnings mean `document.fonts.ready` did not resolve by itself in the widget frame although no font was loading, as in a frame the browser was not rendering: the capture forced a layout, or went on without it. Look at the media before using it. A `FONT_SETTLE_TIMEOUT` names the stylesheets still waited for, the Google Fonts requests without a response, the faces by status, and, in a video, where it happened.
- The hosted deployment was verified on 2026-09-27 with the verification fixture, and the local Studio rendered the se-windows widget with its Google Fonts on 2026-09-30. Canvas text (`fillText`) with a Google Font was proven in a local Studio job on 2026-10-25: from a stylesheet in the HTML, from one added at load (`document.fonts.load` before it existed, one draw in the next frame), and drawn on every animation frame without waiting; each still showed the Google glyphs, unlike the same canvas in a system font. Reassigning the same stylesheet `href` is not proven: look at the render before relying on it for marketing media.
- The asset example `fonts/widget.woff2` above is for a widget's own font files, not for Google Fonts.
