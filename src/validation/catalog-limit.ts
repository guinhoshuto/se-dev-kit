import type {Diagnostic, ResolvedProject} from "../types.js";

// The Studio import's limit for each kind of catalog item. `parseSnapshot` (lib/schema.ts) refuses a catalog above it
// with HTTP 422, and `validate` warns before that: both read this constant. The skill client keeps its own copy
// (`CATALOG_LIMIT` in studio-client.mjs), because a copied skill has no engine to read it from.
export const CATALOG_MAX_ITEMS = 48;

const KINDS = ["themes", "fixtures", "scenes", "scenarios", "recipes"] as const;

/** One warning that names every kind above the import's limit, never an error: a local render has no such limit. */
export function catalogLimitDiagnostics(project: ResolvedProject): Diagnostic[] {
  const over = KINDS.filter((kind) => project[kind].length > CATALOG_MAX_ITEMS);
  if (over.length === 0) return [];
  return [{
    status: "warning",
    code: "CATALOG_IMPORT_LIMIT",
    detail: `This config has ${over.map((kind) => `${project[kind].length} ${kind}`).join(", ")}; the Studio import takes at most ${CATALOG_MAX_ITEMS} of each kind.`,
    hint: "Import a part of it with --recipes <id,...>: those recipes and the scenes, themes, and fixtures they use, without scenarios. A local render has no such limit."
  }];
}
