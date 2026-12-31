// Chrome for a test of this folder. The product gives each of a launch's two starts a fixed 30 s; on 2026-12-30, at load 9
// to 32 on 8 cores, seven tests of one run missed both, with nothing wrong in the change (#117).
import {LAUNCH_TIMEOUT_MS, launchStudioBrowser} from "../../dist/capture/browser.js";
import {chromeTimeout} from "../unit/load.mjs";

/**
 * `launchStudioBrowser` with a limit for each start that follows the load of the moment, never under 3x the product's.
 * Not for a `before` hook: two starts that both run out take longer than the 120 s the runner gives a hook. `limitMs`
 * stands in for the product's limit in this helper's own test.
 */
export function launchChrome({limitMs = LAUNCH_TIMEOUT_MS, ...options} = {}) {
  return launchStudioBrowser({...options, launchTimeoutMs: chromeTimeout(limitMs)});
}
