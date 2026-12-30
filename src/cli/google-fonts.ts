import {readFile} from "node:fs/promises";
import {LOCAL_GOOGLE_FONTS_HINT} from "../capture/fonts.js";
import {isGoogleFontsHost} from "../runtime/google-fonts-url.js";
import {StudioError} from "../shared/errors.js";
import type {Diagnostic, JsonValue, ResolvedProject} from "../types.js";

function hasGoogleFontsUrl(source: string): boolean {
  // Read userinfo before applying CSS token boundaries. Parentheses can occur before the @.
  for (const [literal] of source.matchAll(/(?<![\w$:/@.%-])(?:https?:)?\/\/(?:[^\s"'`<>\\/?#]*@)?[^\s"'`<>()[\]{}\\]*/gi)) {
    const authority = literal.slice(literal.indexOf("//") + 2).split(/[/?#]/, 1)[0];
    if (authority?.includes("@")) continue;
    try {
      const url = new URL(literal.startsWith("//") ? `https:${literal}` : literal);
      if (!url.username && !url.password && isGoogleFontsHost(url.hostname)) return true;
    } catch {
      // A malformed token is not a literal Google Fonts URL.
    }
  }
  return false;
}

function fieldsHaveGoogleFontsUrl(fields: JsonValue): boolean {
  const pending = [fields];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string" && hasGoogleFontsUrl(value)) return true;
    if (value && typeof value === "object") for (const child of Object.values(value)) pending.push(child);
  }
  return false;
}

export async function localFontDiagnostic(project: ResolvedProject): Promise<Diagnostic | undefined> {
  const {html, css, js} = project.files;
  if (!project.fields.some((field) => field.type === "googlefont")
    && !fieldsHaveGoogleFontsUrl(project.rawFields)
    && !(await Promise.all([html, css, js].map((file) => readFile(file, "utf8")))).some(hasGoogleFontsUrl)) return;
  return {
    status: "warning",
    code: "FONT_UNAVAILABLE",
    detail: "This widget declares a Google Fonts field or URL. Local CLI browser tests and renders cannot load Google Fonts.",
    hint: LOCAL_GOOGLE_FONTS_HINT
  };
}

export async function requireLocalFonts(project: ResolvedProject): Promise<void> {
  const diagnostic = await localFontDiagnostic(project);
  if (diagnostic) throw new StudioError(diagnostic.code, diagnostic.detail, diagnostic.hint);
}
