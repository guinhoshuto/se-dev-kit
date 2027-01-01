# Web API

This reference describes the routes implemented in this checkout. Use the application's own origin as the base URL, for example `http://127.0.0.1:3000` locally. The `/api/v1` routes cover project import/replacement, uploads, and the sample media list; `/api/studio` routes also power the editor. They are not StreamElements API endpoints.

## Authorization and request rules

Project creation returns a random editing capability once. All subsequent project routes require `Authorization: Bearer <capability>`. There are no accounts, list-all-projects endpoint, recovery flow, capability rotation, or delete endpoint. Save the capability privately; the server retains its hash, not a recoverable copy.

Creation can optionally require `X-Studio-Key` when the operator configures `STUDIO_CREATE_KEY`. That workspace key grants creation only; it does not replace a project's editing capability. The web import screen accepts it in the **Workspace creation key** field without persisting it.

Send `Content-Type: application/json` for JSON requests. Bodies are capped at **4,000,000 bytes**, including base64 expansion. JSON responses use `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.

Cross-origin browser API access is disabled. An `Origin` header, when present, must match the request's external origin; `Origin: null` is rejected. Server-side clients can omit `Origin`. Local mode accepts only loopback hosts. Do not work around these checks by proxying untrusted browser requests.

## Snapshot format

Submit a JSON object, not a ZIP, multipart upload, file paths, or executable configuration. The strict top-level shape is:

| Property | Contract |
| --- | --- |
| `schemaVersion` | Required; exactly `1`. |
| `name` | Required; trimmed, 1–100 characters. |
| `widget` | Required object with string `html`, `css`, `js` and JSON `fields`; optional `viewport`, `ready`, and `fieldUpdate`. |
| `channel` | JSON object; defaults to `{"username":"streamer"}`. Synthetic data only. |
| `themes`, `fixtures`, `scenes`, `scenarios`, `recipes` | Arrays of versioned catalog objects; each defaults to `[]`, at most 48 entries each. |
| `assets` | Asset objects described below; defaults to `[]`. |

`widget.viewport` defaults to `{"width":430,"height":640}`. Its dimensions are integers from 1 to 4096; optional `deviceScaleFactor` is 0.25–2. Each raster dimension after device scaling must remain at most 4096. During capture, `deviceScaleFactor` sets the widget’s `window.devicePixelRatio`. A widget can use it to size a canvas backing buffer. Studio saves one PNG pixel per CSS pixel of `crop` or, without a crop, `output`.

`widget.ready` accepts optional `selector` and `timeoutMs` (100–30,000); runtime timeout defaults to 10,000 ms. `widget.fieldUpdate` is `"reload"` (the default) or `"event"`: how a scenario `updateFields` step or a tutorial `setField` reaches the widget in jobs, either by reloading it with the new values as StreamElements does, or by dispatching the Studio's `onWidgetUpdate` (see [Runtime](RUNTIME.md#bridge-sequence)). The editor preview always reloads.

`{{field}}` and `{field}` placeholders in `html`, `css`, and `js` are replaced with the effective field values in previews and jobs, as StreamElements does; the stored source keeps them (see [Placeholders](RUNTIME.md#placeholders)).

`widget.fields` accepts object-form FIELDS, an array whose entries have `id` or `name`, or an object with a `fields` property. Object-form dropdown options map stored values to labels: `{"compact":"Compact"}`. Unsupported field types remain available as raw data.

All catalog entries require `schemaVersion: 1`, `id`, and `name`, and accept optional `description`. Catalog IDs are unique within each catalog and match `[a-zA-Z0-9_-]{1,100}`. Unknown keys in the versioned configuration objects are rejected; JSON field/event data remains open-ended.

| Catalog | Additional properties |
| --- | --- |
| Theme | Required `fieldData` JSON object. |
| Fixture | Optional JSON objects `channel`, `session`, `fieldData`; optional `recents`, an array of event objects as `onWidgetLoad` passes it (`{}` from older fixtures reads as `[]`); `events` defaults to `[]`. Each event is `{atMs, listener, event}`, with a nonnegative integer timestamp and JSON payload. |
| Scene | Optional `theme`, `fixture`, `fieldData`, `background`, `viewport`, `output`, `camera`, `crop`, `captureAtMs`. Theme/fixture IDs must exist. |
| Scenario | Required `steps`; optional `theme`, `fixture`, `scene`, `lateSize`. Supported actions are listed below. `lateSize` is `{width, height}`, integers from 1 to 4096: the widget opens at that size and gets the scene's viewport after `onWidgetLoad`, and the test fails when an element keeps its old size ([Late size](CONFIGURATION.md#late-size)). It must fit the scene's viewport and be smaller on at least one side. A deployment older than this key rejects it. |
| Recipe | Required nonempty `scenes` array; optional `matrix`, `outputs`, `marketplacePreset`, `limit`. Use explicit existing theme IDs in `matrix.themes`; the local CLI's `"*"` theme shorthand is not accepted here. |

Scene and recipe presentation objects use these keys:

- `background`: required `id`; optional `label`, `color`, `image`, `checkerboard`. Images must be captured project resources, supported image data URLs, or built-in `sws-sample:` references (see [Sample media](#sample-media)). The editor stage displays the verified background image returned by preview.

Values of `image-input`, `video-input`, and `sound-input` fields in FIELDS `value`/`default` and in theme, fixture, and scene `fieldData` are prepared like HTML references, whether one string or an array (a `multiple` field): a relative path must name a declared asset and is normalized (`./media/a.png` becomes `media/a.png`), and a public HTTPS URL is captured as an asset. Empty strings, data URLs, non-string items, and `sws-sample:` references stay as written. A `/__sws/widget/<path>` value, the local Studio's own URL for a widget file, blocks the revision with a message naming `<path>`, which local runs accept too. Preview and jobs hand the widget a URL it can load for every whole string equal to a captured asset path.
- `viewport`: `width`, `height`, optional `deviceScaleFactor`. The factor affects the widget’s device pixel ratio while the captured PNG keeps the CSS dimensions of `crop` or `output`. Recipe matrix viewports also require `id`, with optional `label`.
- `output`: `width`, `height`, optional `format` (`png` or `jpeg`) and `quality` (1–100).
- `camera`: required `id`, `scale` (0.05–20), `x`, `y`; optional `label` and `origin`. A scale above 1 can soften text when the browser enlarges an existing raster. For [sharp text](CONFIGURATION.md#scenes), use scale 1 and increase the widget’s font size.
- `crop`: nonnegative integer `x`, `y`, positive integer `width`, `height`.
- `matrix`: optional arrays `themes`, `backgrounds`, `viewports`, `cameras`.
- `outputs`: optional `screenshots`, `thumbnails`, `contactSheet`, `video`. Thumbnails require `width`, `height`, with optional `fit` (`contain` or `cover`) and `format` (`png` or `jpeg`). Video requires `enabled`, `durationMs`, `fps`; optional `format` (`mp4` or `webm`), `codec` (`h264` or `vp9`), `pixelFormat` (`yuv420p` or `yuva420p`), `crf` (H.264 only, an integer from 0 to 51, default 16; a deployment older than this key rejects it), `audio` (only `none`), `keepFrames` (boolean; hosted jobs ignore it and never retain frames; a deployment older than this key rejects it), and `stills` (stage videos only: up to 32 `{name, atMs}`, unique names of lowercase letters, numbers, and single hyphens, `atMs` below `durationMs`; each becomes a `<variant>-still-<name>.png` artifact, the first frame at or after `atMs`; a deployment older than this key rejects it). MP4 requires H.264; WebM requires VP9; alpha requires VP9 WebM. Thumbnails/contact sheets cannot be combined with `screenshots: false`.

Scenario steps are strict objects:

```json
[
  {"action":"dispatch","listener":"message","event":{"data":{"displayName":"Preview viewer","text":"Synthetic message"}}},
  {"action":"updateFields","fieldData":{"title":"Preview"}},
  {"action":"wait","ms":100},
  {"action":"assert","selector":"#widget","exists":true,"visible":true,"count":1,"text":"Preview","attribute":{"name":"data-state","value":"ready"}}
]
```

For an `assert` step, only `action` and `selector` are required; include the checks you intend. The attribute check requires `name`, with optional `value`.

See [catalog examples](CONFIGURATION.md), [shared schemas](../src/config/schemas.ts), and [web-specific validation](../lib/schema.ts). Local CLI configuration supports additional trusted-code features and wider limits; it is not a hosted snapshot schema.

### Minimal working snapshot

```json
{
  "schemaVersion": 1,
  "name": "Synthetic title widget",
  "widget": {
    "html": "<main id=\"widget\"></main>",
    "css": "body{margin:0;color:#ffffff;background:#242032;font:32px Arial,sans-serif}main{padding:32px}",
    "js": "const apply=({detail})=>document.querySelector('#widget').textContent=detail.fieldData.title;window.addEventListener('onWidgetLoad',apply);window.addEventListener('onWidgetUpdate',apply);",
    "fields": {"title":{"type":"text","label":"Title","value":"Synthetic preview"}},
    "viewport": {"width":430,"height":640},
    "ready": {"selector":"#widget","timeoutMs":10000}
  },
  "scenes": [{"schemaVersion":1,"id":"portrait","name":"Portrait","captureAtMs":100}],
  "scenarios": [{"schemaVersion":1,"id":"title-smoke","name":"Title smoke","scene":"portrait","steps":[{"action":"assert","selector":"#widget","text":"Synthetic preview"}]}],
  "recipes": [{"schemaVersion":1,"id":"portrait-image","name":"Portrait image","scenes":["portrait"],"outputs":{"screenshots":true}}]
}
```

### Import unchanged production files from Node.js

Run this example from the Studio checkout after the local server is running. Set `WIDGET_ROOT` to an approved widget directory; set `STUDIO_URL` for a deployed origin. It only reads widget files. It writes the returned secret access bundle to a new, mode-0600 file under the ignored `.studio-data` directory; do not attach or publish that file.

```sh
WIDGET_ROOT=/absolute/path/to/widget node --input-type=module <<'NODE'
import {readFile, mkdir, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

if (!process.env.WIDGET_ROOT) throw new Error('Set WIDGET_ROOT.');
const root = resolve(process.env.WIDGET_ROOT);
const base = new URL(process.env.STUDIO_URL ?? 'http://127.0.0.1:3000');
const read = name => readFile(resolve(root, name), 'utf8');
// For the alternative layout, select index.html, style.css, script.js, fields.json.
const [html, css, js, fields] = await Promise.all(
  ['widget.html', 'widget.css', 'widget.js', 'widget.json'].map(read)
);
const snapshot = {
  schemaVersion: 1, name: 'My widget',
  widget: {html, css, js, fields: JSON.parse(fields)}
};
const headers = {'Content-Type': 'application/json'};
if (process.env.STUDIO_CREATE_KEY) headers['X-Studio-Key'] = process.env.STUDIO_CREATE_KEY;
const response = await fetch(new URL('/api/v1/projects', base), {
  method: 'POST', headers, body: JSON.stringify(snapshot)
});
const created = await response.json();
if (!response.ok) throw new Error(`Create failed (${response.status}): ${created.error}`);
await mkdir('.studio-data', {recursive: true});
const accessFile = resolve('.studio-data', `access-${created.projectId}.json`);
await writeFile(accessFile, JSON.stringify({...created, origin: base.origin}), {flag: 'wx', mode: 0o600});
console.log({projectId: created.projectId, status: created.status, accessFile});
NODE
```

This file-only example does not discover a widget's themes or assets. Include those catalogs and dependencies in the snapshot when required. Missing assets produce a blocked revision; they do not modify the consumer directory. Open the saved `editorUrl` relative to `origin` in a trusted browser; do not send its fragment to a server or log it.

## Projects and immutable revisions

### Create

`POST /api/v1/projects` accepts the full snapshot and returns HTTP `201`:

```text
{ projectId, revisionId, status, editorUrl, token, etag }
```

`editorUrl` is a relative `/p/<projectId>#key=<capability>` link. `token` is the same capability and appears only in this creation response. Dependency preparation runs during creation. `status` can be `ready` or `blocked`; inspect the authorized project read for `diagnostics`. A blocked revision is retained for editing, but cannot run a job.

### Read

`GET /api/v1/projects/:id` returns HTTP `200`:

```text
{
  project: { id, name, revisionId, createdAt, updatedAt },
  revision: { id, projectId, createdAt, snapshot, status, diagnostics, prepared? },
  etag,
  revisions: [{ id, createdAt, status }],
  jobs: [...]
}
```

`snapshot` is the submitted, normalized source data. `prepared` is a derived offline-ready snapshot plus captured-asset metadata and warnings. Use `revision.snapshot`, not `prepared.snapshot`, as the starting point for a source edit. Treat `etag` as an opaque value from the **JSON body**; these routes do not expose an HTTP `ETag` response header.

`GET /api/studio/projects/:id/revisions/:revisionId` returns an authorized historical `Revision`.

### Full replacement

`PUT /api/v1/projects/:id` accepts a complete snapshot and requires `If-Match` containing the most recent JSON `etag` exactly as returned. Success returns a new `ProjectView` and new `etag`. The previous revision remains immutable.

This is replacement, not merge or PATCH: omitted catalogs/assets become empty arrays and other omitted optional properties take schema defaults. Preserve the full source snapshot when changing one field. Missing `If-Match` returns `428`; a stale value returns `409`. On conflict, fetch the latest snapshot, reconcile deliberately, and retry with its `etag`; never silently overwrite with a stale draft.

### Restore

`POST /api/studio/projects/:id/restore` requires the same authorization and `If-Match`, with body `{"revisionId":"<historical revision ID>"}`. It creates a new revision from the historical source and its already-prepared dependencies, then returns a `ProjectView`. It does not mutate history or refetch those dependencies.

## Assets and direct uploads

An asset is `{path, contentType?, ...source}`. Choose exactly one source:

- `content`: a string; optional `encoding` is `utf8` (default) or `base64`.
- `url`: a public HTTPS resource URL without credentials or custom ports. Preparation captures the resource and supported static dependencies; runtime networking remains disabled.
- `uploadId`: a completed upload belonging to this project.

Paths must be relative and normalized, without traversal, backslashes, query strings, fragments, percent escapes, control characters, or spaces. Paths starting with `.` and the reserved files `widget.html`, `widget.css`, `widget.js`, and `fields.json` are rejected. Submit HTML as widget source, not an HTML asset.

For files that do not fit comfortably in the JSON request:

1. Create the project first; if it references missing assets, it may initially be blocked.
2. `POST /api/v1/projects/:id/uploads` with `{"bytes":1234,"contentType":"image/png"}` and the project capability. The exact positive byte count is required.
3. A `201` reservation returns `{uploadId, url, method, headers, requiresAuthorization, expiresAt?}`. Send the raw file bytes using that method and **all returned headers**. This is not a multipart request.
4. If `requiresAuthorization` is `true`, resolve the relative URL against the Studio origin and include the project bearer header. If `false`, the absolute URL is a short-lived private Blob PUT capability: **do not forward your project Authorization header to Blob**.
5. Replace the project using its latest `etag`, including `{"path":"assets/preview.png","uploadId":"<reservation ID>"}` in `assets` and the corresponding source reference.

Local reservations point to `PUT /api/v1/projects/:id/uploads/:uploadId`; Blob reservations expire after five minutes. Uploads cannot overwrite existing binaries. Preparation checks project ownership, completion, and exact byte count. Reservations consume upload budget even if abandoned. An upload ID from another project cannot be used when creating a new project.

The JSON schema accepts up to 256 asset declarations, but preparation enforces at most **128 captured files**, including discovered dependencies. Dynamic URLs created inside JavaScript and ES module imports are not captured. Inline HTML event handlers, embedded frames/objects, import maps, and `srcset` are unsupported; keep widget behavior in classic JavaScript.

## Sample media

The deployment ships the AI-generated images in [`sample-media/`](../sample-media/README.md) so a widget can be tested without creating or uploading media. Reference one as the whole JSON string `sws-sample:<file>`, for example `sws-sample:gallery/streamer-1-blur.jpg` or `sws-sample:backdrops/plants.jpg`:

- as a media value in theme, fixture, scene, scenario, or channel data, including arrays of `image-input` fields with `multiple: true`;
- as `scene.background.image` or `recipe.matrix.backgrounds[].image`.

Preparation validates every reference against the deployed `sample-media/manifest.json` and blocks the revision on an unknown one; for a reference the manifest lists as retired, the error names the date it stopped shipping. A reference is kept literally in the revision and recorded in `prepared.sampleMedia` with the SHA-256 of the deployed bytes; it never becomes an asset, upload, or Blob object and does not count toward the asset or upload limits. Preview and jobs refuse a revision whose pinned hash differs from the current deployment, or that pinned a sample retired since. References are rejected in widget HTML/CSS and in FIELDS `value`/`default`, because StreamElements cannot resolve them. Do not declare them in `assets`.

`GET /api/v1/sample-media` needs no capability and returns `{schemaVersion: 1, items: [{reference, kind, contentType, width, height, bytes, sha256, label, alt, color, tone?}]}` for the verified files this deployment ships. It never returns the image bytes. A deployment that predates sample media answers 404, and one whose files do not match the manifest answers 503. Call it before creating or replacing a project that uses `sws-sample:` references, because an older deployment either blocks the revision with an unrelated path error or passes array values through unresolved; the skill client does this and refuses to continue.

## Deployed version

`GET /api/v1/version` needs no capability and returns `{schemaVersion: 1, version, commit, dirty}`: the `dist/build-info.json` written while this deployment was built (`commit` is the Git SHA Vercel built, and `dirty` is `false` there). It is never cached, answers 503 when the file is missing or malformed, and a deployment that predates it answers 404. Local execution adds `workerUserOk`, a boolean reporting whether a fresh Node process with the worker environment could resolve its home directory and OS user within three seconds. `node scripts/verify-hosted.mjs --base-url <origin> --allow-hosted --wait-for <sha>` polls it until a push is live.

## Active jobs

`GET /api/v1/active-jobs` needs no capability and returns `{schemaVersion: 1, activeJobs}`: how many jobs of every project hold a lease, that is, are queued or running within their budget, not counting a local job whose server process is gone. It names no project or job, changes nothing, and is never cached; a deployment that predates it answers 404. A local job runs inside the server process, so a session that started the local Studio stops it only at `0`, through `studio-client.mjs stop`, which asks this count itself (`studio-client.mjs active` prints it).

## Interactive preview

`POST /api/studio/projects/:id/preview` takes an object with optional `snapshot` (a complete unsaved draft), `sceneId`, `themeId`, and `fieldData`. `{}` previews the saved revision. Success returns `{html, state, backgroundImage?, sessionId, nonce}`; the response contains no project capability.

Draft preparation stays in request memory and does not create a revision. New external resources in field overrides must be included in a prepared snapshot. Sample references in the effective field data, channel, recents, and the scene fixture's events, including overrides, are embedded as verified data URLs; references used only by other scenes are not. `backgroundImage` is the scene background as a verified data URL. The effective fields merge shallowly as `FIELDS defaults → theme → fixture → scene → explicit fieldData`.

Google Fonts in a preview: stylesheets written in the widget's HTML or CSS arrive in `html` as `data:` CSS. A stylesheet the widget adds at runtime is held back by the frame, which asks the editor with `frame:font-request`; the editor resolves it with `POST /api/studio/projects/:id/fonts` and the project capability (body `{url, sampleText?, revisionId?}`; answer `{status: "ok", css, partial}`, or `{status: "upstream-4xx" | "unavailable", message}`), and returns it with `host:font-response`. That route is rate limited per project (HTTP `429`). Font files load from `GET /api/fonts/v1/f/<file>`, which needs no capability, only reads the cache, and returns immutable responses; a client address that makes more than 600 requests a minute to one function instance gets `429` with `Retry-After`. See [Google Fonts](RUNTIME.md#google-fonts).

Prefer the supplied editor for interactive manipulation. A custom client must load `html` into `srcdoc` on an iframe with exactly the restricted `sandbox="allow-scripts"` policy, preserve its CSP, and implement the existing bridge's source/origin/session/nonce validation. Never inject preview HTML into the editor DOM or add `allow-same-origin`. See [the preview component](../components/widget-preview.tsx) and [runtime message handling](../src/runtime/frame.ts).

## Jobs and artifact download

`POST /api/studio/projects/:id/jobs` accepts:

```json
{"kind":"render","selection":"portrait-image"}
```

`kind` is `render` or `test`. For render, select a configured recipe ID, `scene:<sceneId>`, or `video:<sceneId>`. For tests, select a scenario ID or `all`; browser smoke checks also run. A job pins the project's current immutable revision when created. A later save does not change an existing job.

HTTP `202` means accepted, not complete. The response is a `Job` with `id`, `projectId`, `revisionId`, `kind`, `selection`, `status`, timestamps, `progress`, `artifacts`, and optional `error`/execution metadata. Poll `GET /api/studio/projects/:id/jobs/:jobId`, which returns that one `Job` (HTTP `404` once no such job exists) and reads only the project and that job's record. `GET /api/studio/projects/:id/jobs` lists every job the project has run, reading each record, so do not poll it. Statuses are `queued`, `running`, `completed`, `failed`, or `cancelled`; there is currently no cancel endpoint. Stop polling on a terminal state and report `error` for failures. In the local Studio a job runs inside the server process and records its PID (`server.pid`); once that process is gone, the next read of the job (a poll, the job list, or a new job's lease check) marks it `failed` with `The local Studio stopped while this job ran, and the job stopped with it. Run the job again.`, which releases its project. A live PID counts as the server. Use a bounded polling deadline and avoid aggressive polling; jobs have a ten-minute execution budget measured from creation.

A job whose widget asks for Google Fonts outside the job's font files runs again after the Studio fetches them, at most four passes; `progress` then reads `Fetching Google Fonts (pass n/4).` The render `manifest.json` and the `test-report.json` carry a `fonts` section with what the job served and any font issues (see [Google Fonts](RUNTIME.md#google-fonts)).

An accepted selection can still fail during execution. If the runner cannot start, POST returns HTTP `422` with the failed **Job object**, not the usual `{error}` wrapper. A failed media job can retain useful manifests/images. Final web video requires successful encoding and probing; without FFmpeg/ffprobe, use the [local CLI's explicit PNG-sequence intermediate](CAPTURE.md) instead. Web jobs do not retain temporary frame sequences.

Artifact entries have `{id, name, key, contentType, bytes, sha256}`. Use `GET /api/studio/projects/:id/artifacts/:artifactId` with the project capability, not the internal storage `key`:

- Local storage returns the bytes with attachment, content type, and no-store headers.
- Blob storage returns `307` to a private signed download URL valid for one minute. Follow it **without forwarding the Studio bearer capability**; never use a client's option that forwards credentials across redirect hosts. The signed URL is itself a temporary secret.

Check downloaded length and SHA-256 against artifact metadata. Write to a new, explicitly chosen output file, or ask for overwrite authorization; artifact names are not permission to write arbitrary paths. There is no API that overwrites a consumer's output directory.

## Application limits

These are application guardrails in the current source, not Vercel plan quotas or a promise of free capacity. Provider limits can be stricter. Daily counters are shared by this workspace, not per project or caller, and use UTC dates.

| Resource | Current application limit |
| --- | --- |
| JSON request / complete preview response | 4,000,000 bytes |
| Projects | 10 creations per UTC day; 100 total per store |
| Jobs | 50 per UTC day; 2 active globally; 1 active per project |
| Job execution | 10 minutes; active reservations expire after 11 minutes |
| Upload reservations | 100 MiB per UTC day; at most 10 MiB per file on Blob, 4,000,000 bytes locally |
| Prepared assets | 10 MiB per file; 100 MiB and 128 captured files per revision |
| Preview captured assets / background | One 3 MiB budget shared by embedded captured assets and the sample media the previewed state uses; background also capped at 3 MiB. The whole preview response, which carries them as base64 with the background, must stay under 4,000,000 bytes, so plan for well under 3 MB of raw media |
| Ready timeout / scene capture time | 30 seconds / 15 seconds |
| Scenario | 100 steps; sum of explicit waits at most 30 seconds |
| Render recipe | At most 48 variants; at most 4 variants when video is enabled |
| Video | At most 15 seconds, 30 fps, and 900 total frames per job |
| Raster dimensions | At most 4096 per dimension for submitted widget/scene/crop/thumbnail dimensions after applicable scaling |
| Published job artifacts | 256 files; 100 MiB per file; 250 MiB total |

## Errors and safe automation

Most failures return `{"error":"English diagnostic"}`. Inspect HTTP status, and also inspect revision/job status on successful requests.

| HTTP status | Typical meaning |
| --- | --- |
| `400` | Invalid JSON, identifier, storage path, or local-upload route used in Blob mode. |
| `403` | Missing/invalid capability, creation key, host, or origin. |
| `404` | Missing project, revision, upload reservation, or artifact. |
| `409` | Stale save/restore, immutable object collision, or active job for this project. |
| `413` | Request/preview size or local upload size exceeds the limit. |
| `415` | JSON request missing `application/json` content type. |
| `422` | Invalid snapshot/options, blocked revision, bad upload size, or failed job startup. |
| `428` | Missing `If-Match` for replacement or restore. |
| `429` | Personal budget or global concurrency limit reached. |
| `503` | Storage configuration missing, local storage forbidden on Vercel, or storage contention. |
| `500` | Unexpected server operation failure; inspect protected server diagnostics. |

For humans, agents, and CI:

1. Read only explicitly scoped consumer files; never execute submitted `.mjs` configuration on the hosted server.
2. Submit synthetic, public-safe data. Reject live credentials, viewer information, and private URLs before upload.
3. Store access bundles outside version control with restricted permissions. Never print full creation responses, bearer headers, signed URLs, iframe payloads containing sensitive data, or editing-link fragments.
4. Check preparation status and diagnostics before running jobs. Preserve the complete source snapshot and use `If-Match`; do not retry conflicts blindly.
5. Poll within an explicit deadline, stop on terminal status, verify downloaded hashes, and report exact artifact paths and validation boundaries.
6. Do not provision paid capacity or download browser/media tools as an implicit retry. Follow the [operator deployment procedure](VERCEL.md).
