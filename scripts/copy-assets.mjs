import {execFileSync} from "node:child_process";
import {chmod, cp, mkdir, readFile, writeFile} from "node:fs/promises";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The local batch calls the same snapshot parser as the API, from Node without a TypeScript loader.
await build({
  absWorkingDir: projectRoot,
  entryPoints: ["lib/schema.ts"],
  outfile: "dist/studio-schema.js",
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node22"
});
const copies = [
  ["src/studio-ui/index.html", "dist/studio-ui/index.html"],
  ["src/studio-ui/styles.css", "dist/studio-ui/styles.css"]
];

for (const [source, destination] of copies) {
  const absoluteDestination = resolve(projectRoot, destination);
  await mkdir(dirname(absoluteDestination), {recursive: true});
  await cp(resolve(projectRoot, source), absoluteDestination);
}
// The editor replica's fonts and their licenses (src/studio-ui/fonts/README.md).
await cp(resolve(projectRoot, "src/studio-ui/fonts"), resolve(projectRoot, "dist/studio-ui/fonts"), {recursive: true});

// The widget frame's vendored jQuery and its license (src/runtime/vendor/README.md), before dist/runtime is published.
await cp(resolve(projectRoot, "src/runtime/vendor"), resolve(projectRoot, "dist/runtime/vendor"), {recursive: true});

await chmod(resolve(projectRoot, "dist/cli/index.js"), 0o755);
await mkdir(resolve(projectRoot, "public/engine/runtime"), {recursive: true});
await cp(resolve(projectRoot, "dist/runtime"), resolve(projectRoot, "public/engine/runtime"), {recursive: true});
await cp(resolve(projectRoot, "dist/version.js"), resolve(projectRoot, "public/engine/version.js"));

// Which build a render came from (manifest studio.commit/dirty). Vercel builds have no .git
// checkout but expose the commit; a local build asks git. Untracked files do not count as dirty.
const git = (...args) => {
  try {
    return execFileSync("git", ["-C", projectRoot, ...args], {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
  } catch {
    return null;
  }
};
const packageVersion = JSON.parse(await readFile(resolve(projectRoot, "package.json"), "utf8")).version;
const vercelCommit = process.env.VERCEL_GIT_COMMIT_SHA || null;
const commit = vercelCommit ?? git("rev-parse", "HEAD");
const status = vercelCommit ? "" : git("status", "--porcelain", "--untracked-files=no");
await writeFile(resolve(projectRoot, "dist/build-info.json"), `${JSON.stringify({
  version: packageVersion,
  commit,
  dirty: status === null ? null : status.length > 0
}, null, 2)}\n`);
