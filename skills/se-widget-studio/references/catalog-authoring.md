# Catalog authoring

Use schema version `1` and unique IDs of lowercase letters, numbers, and single hyphens, up to 100 characters: `f-font-name`, not `f-fontName` or `f_font_name`. Scene, theme, background, viewport, and camera IDs become part of every capture variant ID, so the Studio import and `validate` refuse any other ID there at once, with that rule in the message, instead of the job failing later. Keep catalogs small and specific to the widget.

## Layers

Effective field data is shallow-merged in this order:

```text
FIELDS defaults → theme → fixture → scene → temporary preview override
```

- A **theme** contains `fieldData` only.
- A **fixture** provides synthetic `channel`, `recents` (an array of events, as `onWidgetLoad` passes it; `[]` by default), `session` (session data keys such as `follower-goal`, which events then update), `fieldData`, and timed events.
- A **scene** selects a theme/fixture and presentation: background, viewport, output, camera, crop, and capture time.
- The scene's capture time, `captureAtMs`, is read by the screenshot (and the thumbnail and contact sheet made from it), which replays the fixture up to that time (`replayUntil` in `src/capture/renderer.ts`), and by the local CLI's `dev` preview, which plays the fixture up to it when it opens the scene. A video ignores it: its frames start at the fixture's zero (`renderVideoFrames`), and the Studio editor's preview also plays the whole fixture from zero. A widget that needs a warm-up before its loop (a full message stack) gets those events in the video's first seconds, and the loop is cut after them, with `scripts/cut-loop.mjs --period` (see [marketing-assets.md](marketing-assets.md#loops)): in se-jelly-chat on 2026-10-21, a cover loop planned from `captureAtMs` came out right only that way.
- A **scenario** performs deterministic dispatch, field update, wait, and DOM assertion steps. Its steps start once its scene's fixture has been replayed in full, on a clock 1 ms past the fixture's last event: not at zero, and not at the scene's `captureAtMs`. A `wait` counts from there (`replayFixture` in `src/scenarios/runner.ts`). On a 12-message burst whose last event came at 3000 ms, a scenario that waited 1500 ms and looked for the first message failed, because the 5-message limit had already removed it (se-jelly-chat, 2026-10-21). Assert on the newest messages, or give the scenario a `fixture` of its own.
- A scenario takes at most 100 steps and 30,000 ms of `wait` in all: the Studio import refuses one over either limit, and `validate` reports it first, as an error (`SCENARIO_STEPS_LIMIT`, `SCENARIO_WAIT_LIMIT`), so split a longer one.
- A revision takes at most 48 of each catalog kind (themes, fixtures, scenes, scenarios, recipes). `validate` warns above it (`CATALOG_IMPORT_LIMIT`): import a part with `--recipes`, or render with the local CLI, which has no such limit.
- A scenario `wait` is `page.clock.fastForward`: a timer due in it fires once and the timers its callback sets wait for the next step, so a chain (celebration, drain, swap, tween) stops at its first link: walk it in 250 ms waits (se-auto-inc-bar, 2026-11-13).
- Scenario steps advance Web Animations. A single `wait` can finish an entrance and the exit started by its `finished` promise. An animation started by a timer during that wait begins at the end of the step, so give it another `wait`.
- A scenario with `lateSize` opens the widget at that size and gives it the scene's viewport after `onWidgetLoad`, as StreamElements sometimes does to a layer. It fails with `LATE_SIZE` and the selectors of the elements that kept the small size. Give one to every widget of a pack: `{"schemaVersion": 1, "id": "late-size", "name": "Late size", "scene": "<scene>", "fixture": "<fixture>", "lateSize": {"width": 400, "height": 300}, "steps": []}`.
  - `lateSize` is about half the scene's viewport. It must fit that viewport and be smaller on at least one side (`SCENARIO_LATE_SIZE_INVALID`).
  - The fixture or the steps must put the widget's content on screen: sizes are compared after the fixture and after each step that is not an `assert`. The fixture starts 1000 ms after the widget got its final size.
  - It compares only width and height. It does not see a wrong position, a wrong element count, or a canvas whose bitmap stays small while its CSS box grows: write an `assert` for those.
  - An `updateFields` step reloads the widget at the final size, so put what tests the late size before it.
  - The fix is in the widget: measure again on `resize`, then rebuild what used the old size ([known-limits.md](known-limits.md#known-limits)).
- A **recipe** selects scenes and optional theme/background/viewport/camera matrices, then requests screenshots, thumbnails, contact sheets, or video.
- A video needs an even width and height: the scene's `crop`, or its `output` without one, or the viewport without either. `validate` reports an odd size as an error with the nearest even one (`VIDEO_DIMENSIONS_INVALID`); without `validate`, the job fails only after its wait in the render slot queue.
- A video with `"mode": "tutorial"` records a "how to configure" video inside a StreamElements overlay editor replica, driven by `outputs.video.tutorial.steps` (`selectLayer`, `openGroup`, `setField`, `pressButton`, `chat`, `emulate`, `save`, `caption`, `still`, `wait`, `move`, `click`). Read [tutorial-video.md](tutorial-video.md) before authoring one.

Never put background, crop, zoom, or output dimensions in `fieldData` unless they are genuine widget FIELDS.

Themes and scenes may set a `googleFont` field freely: the Studio preview and jobs load Google Fonts as StreamElements does, and fill placeholders with the effective field data in HTML, CSS and JS by StreamElements' rule: `{{field}}`, then `{field}`, when `field` is a key of the field data, with word names only (`{{ field }}` stays as written).

## Field changes

A tutorial `setField` or a scenario `updateFields` reloads the widget with the new values, as the StreamElements editor does: placeholders are substituted again, `onWidgetLoad` fires again, and whatever the widget built before, such as chat messages, is gone. A buyer sees the same in StreamElements, so script tutorials with that in mind: change fields first, then chat and emulate. Each `updateFields` of a scenario adds to the ones before it: a field keeps the last value it got, and never goes back to the scene's by itself. Set `widget.fieldUpdate` to `"event"` (in the local config's `widget`, or the catalog's) only for a widget written against the Studio that must keep its state across a field change and listens to the Studio's `onWidgetUpdate`; StreamElements has no such event. A render manifest records the mode and each change under `fieldUpdate`.

## Theme files

Everything in a widget's `themes/` folder ships with it, for buyers to paste into the StreamElements DATA tab. A widget repository keeps each look there as a pair:

- `themes/<id>.data.json` (optional) is the DATA tab payload, with every field filled in. The Studio does not load it.
- `themes/<id>.json` is the Studio theme. Write it bare (`{"accent": "#a78bfa"}`, the file name gives the ID) or whole (`schemaVersion`, `id`, `name`, `fieldData`). Beside a `.data.json` it may stay partial, only the fields the look changes; without one, it is itself the shipped theme.

A shipped theme (each `.data.json`, each `.json` without one, and a root `data.json`) sets every FIELDS key except buttons, so a key added to FIELDS gets a value chosen for each look: otherwise `validate` fails with `THEME_FIELDS_MISSING`. List in the config's `themes.keepDefault` only the keys the widget handles the same when they are missing as with their FIELDS default; never add a key there to silence the error. That holds only when applying a theme replaces the whole DATA tab: when the widget's guide has buyers copy a theme's values into the field panel by hand, a key left out keeps the previous look's value, so a look key that any theme changes goes in every shipped theme, not in `keepDefault`. A shipped theme also sets no other key: a field removed or renamed in FIELDS leaves its old key in every theme, and `validate` fails with `THEME_FIELDS_EXTRA` until each theme drops or renames it. Each value is one its field takes, or `validate` fails with that rule's own code: a slider or number within its `min` and `max` (`THEME_VALUE_OUT_OF_RANGE`) and a slider on its `step` from its `min` (`THEME_VALUE_OFF_STEP`), a dropdown one of its `options` keys, not a label (`THEME_VALUE_NOT_OPTION`), a color as `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, or `rgba()` (`THEME_VALUE_NOT_COLOR`), a checkbox `true` or `false`, a font a name. A shipped theme is plain ASCII, or `validate` fails with `THEME_NOT_ASCII`: write an emoji or an accented letter as a JSON escape (`\ud83c\udf81`, `\u00e9`), which the widget reads as the same text. A Studio-only look, such as one made for marketing media, goes outside `themes/` (for example in `studio/themes/`, added to the glob) and may stay partial.

`init` writes the theme glob `themes/!(*.data).json`, which loads the first file and skips the second. A widget that ships only `themes/*.data.json` already follows this format: never rename, convert, or rewrite those files. To try one of those looks in the Studio, add `themes/<id>.json` with the partial field data that gives it, or point the config's theme glob at `themes/*.data.json` (the IDs then end in `-data`). A root `data.json`, when present, is the DATA payload of the widget's default look and ships the same way.

A decorative Google font can draw old-style numerals that misread in a counter: Mountains of Christmas drew the zero of `17 / 20` as a degree sign (se-auto-inc-bar, 2026-11-24). Pick a theme's font by its numbers in a render, not by its letters.

## Sample media

Never generate, download, draw, or upload images or videos just to test a widget. The Studio ships sample photos, backdrops, avatars, and a video clip, and every mode (Studio preview, Studio jobs, local CLI) resolves them from the same verified files. Reference one as the whole JSON string `sws-sample:<file>`:

| Gallery reference (1672x941, landscape) | Pair with `color` | Shows |
|---|---|---|
| `sws-sample:gallery/streamer-2.jpg` | `#362a40` | Webcam shot of a smiling streamer with black bangs, headphones, and a mic in a dim purple-lit room |
| `sws-sample:gallery/streamer-1-blur.jpg` | `#7e6567` | Heavily blurred webcam shot of a streamer with dark brown hair and a cream sweater in a mauve room with pink and violet lights |
| `sws-sample:gallery/streamer-2-blur.jpg` | `#392c43` | Heavily blurred `streamer-2`: black hair and top in a dark purple room with a pink and blue light |

| Backdrop reference (1254x1254, drawn with cover) | Tone | Pair with `color` | Shows |
|---|---|---|---|
| `sws-sample:backdrops/aero.jpg` | light | `#9acce9` | Blue sky and sparkling water framed by leaves, bubbles, and a glass ribbon |
| `sws-sample:backdrops/blueprint.jpg` | dark | `#0d4474` | Navy blueprint grid with white technical lines around an open center |
| `sws-sample:backdrops/cute.jpg` | light | `#f2e1dd` | Pastel waves, daisies, sparkles, and checkerboard corners around a cream center |
| `sws-sample:backdrops/cute-2.jpg` | light | `#eaddd4` | Pastel waves and checkerboards with daisies around a cream blob |
| `sws-sample:backdrops/patterns.jpg` | light | `#dcccbd` | Mid-century terracotta, mustard, and slate-blue shapes along the edges of cream paper |
| `sws-sample:backdrops/plants.jpg` | light | `#e7dcce` | Watercolor eucalyptus sprigs and blush blotches in the corners of cream paper |
| `sws-sample:backdrops/plants-2.jpg` | light | `#cbb09d` | Risograph red, blue, and yellow leaves and halftone dots around a cream center |

| Avatar reference (300x300 PNG, opaque) | Shows |
|---|---|
| `sws-sample:avatars/pixel-1.png` | Pink 5x5 pixel pattern on violet |
| `sws-sample:avatars/pixel-2.png` | Yellow 5x5 pixel pattern on coral red |
| `sws-sample:avatars/pixel-3.png` | Mint green 5x5 pixel pattern on blue |
| `sws-sample:avatars/pixel-4.png` | Light blue 5x5 pixel pattern on deep indigo |
| `sws-sample:avatars/pixel-5.png` | Orange 5x5 pixel pattern on teal |
| `sws-sample:avatars/pixel-6.png` | Lavender 5x5 pixel pattern on hot pink |

| Clip reference (1280x720 WebM, VP9, no audio) | Length | Shows |
|---|---|---|
| `sws-sample:clips/neon-road.webm` | 4 s seamless loop | Synthwave sunset with pink grid lines scrolling toward the viewer on a dark floor |

The people in the streamer photos are synthetic. A streamer photo as a 16:9 `background` shows the widget on a stream, and a blurred one keeps the photo from competing with the widget; the backdrops leave their center open for the widget. Either kind works in an image field or as a background. Avatars are mirrored pixel patterns like a default profile picture, drawn in code: use them for a chatter, follower, or tipper picture in event data, or for any small square `image-input`; they are too small for a background. The clip is the only `video-input` sample; it cannot be a background (`validate` fails with `SAMPLE_MEDIA_KIND`), and a sample of the wrong kind for its field is a `SAMPLE_MEDIA_KIND` warning. Pick a backdrop by contrast: a light or white-text widget on a `dark` one (`blueprint`, or `streamer-2` or `streamer-2-blur` at 16:9), a dark-text widget, or one with white cards, on a `light` one. Backdrops are 1254 px square, so a larger stage scales them up (a 2000x2000 still by 1.6x) and softens them. A retired reference fails `validate`, import, and push with the date it was retired; replace it with one from these tables. Alt text and exact metadata are in `sample-media/manifest.json` of the Studio repository (`<checkout>/sample-media/manifest.json` from a checkout or linked skill) and in `GET /api/v1/sample-media` on a deployment that supports samples.

```json
{
  "themes": [{"schemaVersion": 1, "id": "photo", "name": "Photo", "fieldData": {"image": "sws-sample:gallery/streamer-1-blur.jpg"}}],
  "scenes": [
    {
      "schemaVersion": 1,
      "id": "gallery-on-blueprint",
      "name": "Gallery on blueprint",
      "fieldData": {"galleryImages": ["sws-sample:gallery/streamer-1-blur.jpg", "sws-sample:gallery/streamer-2-blur.jpg", "sws-sample:backdrops/cute.jpg"]},
      "background": {"id": "blueprint", "image": "sws-sample:backdrops/blueprint.jpg", "color": "#0d4474"}
    }
  ],
  "recipes": [
    {"schemaVersion": 1, "id": "backdrops", "name": "Backdrops", "scenes": ["gallery-on-blueprint"], "matrix": {"backgrounds": [{"id": "plants", "image": "sws-sample:backdrops/plants.jpg", "color": "#e7dcce"}]}}
  ]
}
```

Rules:

- Only a whole string counts. It works as a media value in theme, fixture, scene, scenario `updateFields`, channel, and event data; as an array element of an `image-input` with `multiple: true`; as a `video-input` value (the clip); and as `background.image` of a scene or a recipe matrix background.
- Unknown references fail `validate` (`SAMPLE_MEDIA_UNKNOWN`), block a Studio import, and make the skill client refuse `import`/`push` before any change. Never put references in widget HTML or CSS or in FIELDS `value`/`default`, because StreamElements cannot resolve them. Hosted import rejects them there; local `validate` does not, so do not rely on it to catch this.
- Do not declare samples under `assets`, and never copy them into the widget directory. They cost no upload or revision asset quota. In the Studio's interactive preview, captured assets and the samples the selected scene shows share one budget (8 MiB in the local Studio, 3 MiB hosted), and the whole response, background image included, must stay under 10 MB as base64 locally (4 MB hosted): plan for well under the budget of raw media per previewed scene.
- Widgets receive an absolute URL: a same-origin `http:` URL in the local CLI and Studio jobs, a verified `data:image/` URL (`data:video/webm` for the clip) in the Studio's interactive preview. Code that resolves media with `new URL(value, location.href)` works unchanged when it also accepts `data:` URLs; code that keeps only `http:`, `https:`, or `blob:` shows the image in jobs and the local CLI but not in the hosted preview, as with any captured asset.
- Do not fill empty media fields silently. StreamElements shows an empty field as empty, so keep at least one scene with the media fields empty when the widget has an empty state, and put samples in the scenes that show media. The editors' **Fill empty image fields** button is an explicit, temporary choice.
- `sound-input` has no samples yet, and there are no emote, transparent, animated-image, or portrait samples. Leave those fields empty or ask the user; do not generate replacements, and do not point such a value at an external `http(s)` URL: `validate`, `import --config`, and `catalog --config` warn with `FIXTURE_NETWORK_URL` (see "External URL in the catalog" in [known-limits.md](known-limits.md#capture)).
- The clip in a render: a local or Studio job captures what Chrome's video decoder shows at each frame, which follows wall-clock playback rather than the render's virtual clock, so a video frame can differ between two renders of the same recipe. Report it as local simulation.

## Widget media files

Name a widget's own test media by its path relative to the widget root, such as `studio/media/gallery/01.jpg`, alone or in an array for a `multiple` field; in a local config, list it in `widget.assets` when it lives outside `assets/`, `fonts/`, and `media/`. Widgets receive the file's absolute URL in every mode, as with samples above. Do not write the local Studio's internal `/__sws/widget/<path>` URL: local runs still accept it, but hosted import refuses it.

## Studio assets

For a Studio import with `--catalog`, list local binary dependencies explicitly as `{path, file, contentType}`. `file` is relative to the production widget root and is consumed only by the skill helper; the server stores the resulting private upload ID. Never use broad directory globs or include credentials, source maps, development configuration, or unrelated repository files. `import --config` declares the files the config's `widget.assets` match, so keep those globs as narrow as the media the catalog uses.

## Compact example

```json
{
  "schemaVersion": 1,
  "name": "Listing setup",
  "widget": {
    "viewport": {"width": 430, "height": 640},
    "ready": {"selector": "#widget", "timeoutMs": 10000}
  },
  "channel": {"username": "synthetic_streamer"},
  "themes": [
    {"schemaVersion": 1, "id": "violet", "name": "Violet", "fieldData": {"accent": "#a78bfa"}}
  ],
  "fixtures": [
    {
      "schemaVersion": 1,
      "id": "message",
      "name": "Synthetic message",
      "events": [{"atMs": 100, "listener": "message", "event": {"data": {"displayName": "Preview viewer", "text": "Synthetic preview"}}}]
    }
  ],
  "scenes": [
    {
      "schemaVersion": 1,
      "id": "portrait",
      "name": "Portrait",
      "theme": "violet",
      "fixture": "message",
      "output": {"width": 430, "height": 640, "format": "png"},
      "captureAtMs": 250
    }
  ],
  "scenarios": [
    {
      "schemaVersion": 1,
      "id": "smoke",
      "name": "Smoke",
      "scene": "portrait",
      "steps": [{"action": "assert", "selector": "#widget", "visible": true}]
    }
  ],
  "recipes": [
    {
      "schemaVersion": 1,
      "id": "listing-images",
      "name": "Listing images",
      "scenes": ["portrait"],
      "outputs": {"screenshots": true, "thumbnails": {"width": 215, "height": 320, "fit": "cover"}, "contactSheet": true}
    },
    {
      "schemaVersion": 1,
      "id": "listing-video",
      "name": "Listing video",
      "scenes": ["portrait"],
      "outputs": {"screenshots": false, "video": {"enabled": true, "durationMs": 5000, "fps": 30, "format": "mp4", "codec": "h264", "audio": "none"}}
    }
  ]
}
```

Use synthetic content only. For WebM alpha, select VP9 WebM with `yuva420p`; MP4 requires H.264 and does not preserve alpha. Video the widget plays (a `video-input` value, an asset) may be MP4 (H.264) or WebM (VP9): the local Studio runs the machine's Google Chrome, which decodes both. A Chromium build does not decode H.264, and there an MP4 fails the whole job with `Video failed to load: …`; that is the paused hosted deployment (see [studio-workflow.md](studio-workflow.md#hosted-deployment-paused)) and any machine without Google Chrome, where `doctor` warns with `BROWSER_NO_H264`. Pick WebM only for a catalog that must also run there. A local render deletes the PNG frames after a validated encode; add `"keepFrames": true` to `outputs.video` only when all the frames are wanted for inspection or post-processing (a loop cut at frame 0, a higher-quality re-encode). For a poster or a mid-animation still, add `"stills": [{"name": "poster", "atMs": 0}]` to `outputs.video` instead: Studio jobs publish stills. Leave it out of Studio catalogs: Studio jobs never publish frames, so `import --config` drops it; keep frames with the local CLI. Video output, MP4 and WebM, local and hosted, is converted with the BT.709 matrix and tagged BT.709 since the deployment of 2026-09-29; earlier videos are BT.601 without tags. H.264 is encoded at CRF 16 since 2026-10-09 (x264's default, 23, before); `outputs.video.crf` changes it, and each manifest entry's `videoEncoding` records it. A tool that re-encodes a Studio video should let FFmpeg read the tags (its default) instead of forcing `in_color_matrix`: forcing `bt601` on a newer video shifts its colors. Keep marketplace-specific constraints in dated presets with official source URLs, not in generic recipes.

A transparent widget whose root resolves to a dark color scheme comes out on an opaque `#121212` box: Chrome paints an opaque canvas behind an iframe whose color scheme differs from the page that embeds it. The Studio embeds widgets in a light page and runs Chrome with a light system scheme (`colorScheme: "light"` in `src/capture/browser.ts`), so there the box comes from `color-scheme: dark`, in screenshots and videos (seen in a local capture) and in the tutorial's editor replica. The StreamElements overlay and OBS paint it too when the system is dark, also for `color-scheme: light dark`, which a UI library may declare on the root. On 2026-10-16, with macOS dark, a custom widget whose UI library injects `@layer jelly { :root { color-scheme: light dark } }` showed as a black 700×900 box in the overlay editor. On 2026-10-20, OBS 32.2.2 (CEF, Chromium 127.0.6533.120) followed the system (`prefers-color-scheme: dark`), and a two-iframe probe in a browser source showed the library's rule black and the fix transparent: the box reaches the stream. Because the Studio renders in a light scheme, `light dark` resolves to light there and its renders do not show that case: look for `color-scheme` in the widget's CSS and in the libraries it loads. The fix is `:root { color-scheme: normal; }` in the widget's CSS, outside any layer (an unlayered rule wins over every `@layer` rule), which made the box transparent in the overlay editor and in OBS. Do not work around it in the catalog, and do not edit the widget: tell the user which rule gives the widget a dark scheme, and give them the fix.
