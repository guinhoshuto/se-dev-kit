# Private OBS bench on macOS

Use this to measure a trusted local fixture in a real OBS browser source. This checks OBS playback independently of the Studio simulator and the StreamElements editor. It does not publish, stream, use a browser profile or inspect a live overlay.

Use Node 24, a built Studio engine, OBS in /Applications and both ffmpeg and ffprobe on PATH. Leave any running OBS session alone. The command refuses to start beside it and queues for the shared render slot. Choose a new output directory under an existing task folder.

```sh
node <skill>/scripts/obs-bench.mjs --fixture <task>/pulse.html --out <task>/obs-run --seconds 5
```

The fixture is a trusted test page, never a downloaded widget, customer upload or secret-bearing overlay URL. Prepare it outside the production widget. Start its timeline at page load. OBS records before the local server releases the page. The server appends a script that signals the first animation frame before the playback timer starts. Allow time for local resources and the end of the sound within the requested playback window (1–120 whole seconds, default 5). The browser and canvas default to 640 × 480 at 30 fps. Append `--width 1920 --height 1080 --fps 60` for full HD at 60 fps. Use even dimensions from 32 through 1920 × 1080 and an integer rate from 1 through 60. The background in the recording is black.

Inline resources or put a small selection of trusted assets in a dedicated directory and add `--assets <directory>`. Reference them by relative filename. Only top-level regular files with lowercase extensions .js, .css, .png, .webp, .wav, .mp3, .webm and .woff2 are served. The temporary server binds to loopback on a random port and uses a random URL prefix. The page policy disallows external resources. This is not a sandbox for untrusted code.

For a smoke test, save this as pulse.html and expect two attacks and a non-null first visible frame.

```html
<body style="background:black">
<script>
const context = new AudioContext();
context.resume().then(() => {
  for (const delay of [0.6, 1.8]) {
    const tone = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0.12;
    tone.connect(gain).connect(context.destination);
    tone.start(context.currentTime + delay);
    tone.stop(context.currentTime + delay + 0.15);
    setTimeout(() => document.body.style.background = "white", delay * 1000);
    setTimeout(() => document.body.style.background = "black", delay * 1000 + 150);
  }
});
</script>
```

## Reading the result

- `width`, `height` and `fps` are checked against the recorded video with ffprobe. `cpuPercent` is the main OBS process's average CPU during playback, sampled with macOS ps. One fully occupied core is 100%. The figure excludes separate browser helpers and the later FFmpeg analysis.
- `track-1.mkv` is the OBS recording. `report.json` measures its decoded audio and video. An attack starts at a 10 ms mono window with an absolute peak of at least 328 in signed 16-bit PCM at 48 kHz. Five consecutive quiet windows separate attacks. Continuous music and overlapping effects may count as one.
- `firstVisibleFrame` counts decoded frames from zero, including startup. It is the first frame with a grayscale sample at least 24/255 after area downsampling to 160 × 120. A black or very dim fixture can yield null. Zero attacks and a null frame are measurements, not proof of a working alert.
- `personalConfigUnchanged` checks the owner's global.ini, user.ini, websocket configuration and .ini, .json and .bak files under basic before and after. The bench runs with HOME and CFFIXED_USER_HOME pointing to a temporary folder, verifies the Foundation support directory, and uses its own profile, collection and browser audio routed to track 1. No microphone or desktop source is configured.
- The collection's Lua controller waits for frontend initialization and polls for the scene every 100 ms for up to 15 seconds. This avoids the early scene-list request that returned websocket status 207. The websocket server stays off. An overall deadline includes 100 seconds for startup and shutdown. On failure inspect the reported phase, preserve any incomplete output and retry in a new directory.
