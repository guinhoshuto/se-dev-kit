// Chrome for a test of this folder. The product gives each of a launch's two starts a fixed 30 s; on 2026-12-30, at load 9
// to 32 on 8 cores, seven tests of one run missed both, with nothing wrong in the change (#117).
import {LAUNCH_TIMEOUT_MS, launchStudioBrowser} from "../../dist/capture/browser.js";
import {busyLoad, chromeTimeout} from "../unit/load.mjs";

// Read with the test file, as node:test reads its tests' timeouts: two starts that run out then always end before the test
// does, with the BROWSER_LAUNCH_TIMEOUT by which the runner knows a file to run again.
const registered = busyLoad();

/**
 * `launchStudioBrowser` with a limit for each start that follows the load, never under 3x the product's.
 * Not for a `before` hook: two starts that both run out take longer than the 120 s the runner gives a hook. `limitMs`
 * stands in for the product's limit in this helper's own test.
 */
export function launchChrome({limitMs = LAUNCH_TIMEOUT_MS, ...options} = {}) {
  return launchStudioBrowser({...options, launchTimeoutMs: chromeTimeout(limitMs, registered)});
}
