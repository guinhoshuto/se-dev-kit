import type {Diagnostic, ResolvedProject, SceneDefinition, WidgetViewport} from "../types.js";
import {defaultViewport} from "../config/load.js";

// StreamElements sometimes gives a layer its final size after `onWidgetLoad` (2 of 5 loads in the real editor on
// 2026-12-23): a widget that reads `window.innerWidth` once stays smaller than its box. A scenario with `lateSize`
// opens the widget at that size and then gives it the scene's viewport (src/scenarios/runner.ts). This file holds
// what needs no browser.

export interface WidgetSize {
  width: number;
  height: number;
}

/** An element of the widget at one checkpoint; `path` is a selector for it from `body`. */
export interface MeasuredElement extends WidgetSize {
  path: string;
}

/** Every element under `body`, once per checkpoint of a run. */
export type Checkpoints = readonly (readonly MeasuredElement[])[];

export interface StuckElement {
  path: string;
  late: WidgetSize;
  expected: WidgetSize;
}

/** How near the size of the run kept small counts as the same size, in CSS pixels. */
const SAME_PX = 0.5;
/** How far from the size of the run opened at the final size counts as another size, in CSS pixels. */
const APART_PX = 1;
const MAX_NAMED = 3;

const sizeText = ({width, height}: WidgetSize): string => `${Number(width.toFixed(2))}x${Number(height.toFixed(2))}`;

/**
 * The elements that kept their small size: at one checkpoint, a side in the late run equals the side in the run
 * kept small, and differs from the run opened at the final size. An element whose size is random or animated matches
 * neither, and one that a run does not have is skipped. Only the outermost ones, each path once.
 */
export function stuckElements(late: Checkpoints, expected: Checkpoints, small: Checkpoints): StuckElement[] {
  const stuck = new Map<string, StuckElement>();
  for (const [index, elements] of late.entries()) {
    const expectedByPath = new Map((expected[index] ?? []).map((element) => [element.path, element]));
    const smallByPath = new Map((small[index] ?? []).map((element) => [element.path, element]));
    for (const element of elements) {
      const grown = expectedByPath.get(element.path);
      const kept = smallByPath.get(element.path);
      if (!grown || !kept || stuck.has(element.path)) continue;
      const keeps = (side: "width" | "height") =>
        Math.abs(element[side] - kept[side]) <= SAME_PX && Math.abs(element[side] - grown[side]) > APART_PX;
      if (!keeps("width") && !keeps("height")) continue;
      stuck.set(element.path, {
        path: element.path,
        late: {width: element.width, height: element.height},
        expected: {width: grown.width, height: grown.height}
      });
    }
  }
  return [...stuck.values()].filter(({path}) => {
    for (let end = path.lastIndexOf(" > "); end > 0; end = path.lastIndexOf(" > ", end - 1)) {
      if (stuck.has(path.slice(0, end))) return false;
    }
    return true;
  });
}

/** The scenario's one error for its stuck elements, or undefined without any. */
export function stuckMessage(stuck: readonly StuckElement[], lateSize: WidgetSize, finalSize: WidgetSize): string | undefined {
  if (stuck.length === 0) return undefined;
  const named = stuck
    .slice(0, MAX_NAMED)
    .map(({path, late, expected}) => `${path} is ${sizeText(late)}, and ${sizeText(expected)} when the widget opens at ${sizeText(finalSize)}`);
  if (stuck.length > MAX_NAMED) named.push(`and ${stuck.length - MAX_NAMED} more`);
  const count = `${stuck.length} ${stuck.length === 1 ? "element" : "elements"}`;
  return `LATE_SIZE: ${count} kept the size of ${sizeText(lateSize)} after the widget grew to ${sizeText(finalSize)}: ${named.join("; ")}. Measure the layer again on resize.`;
}

/** Why `lateSize` cannot grow to the scene's viewport, or undefined when it can. `validate` and the run say the same. */
export function lateSizeIssue(scenarioId: string, lateSize: WidgetSize, viewport: WidgetSize): string | undefined {
  const fits = lateSize.width <= viewport.width && lateSize.height <= viewport.height;
  const smaller = lateSize.width < viewport.width || lateSize.height < viewport.height;
  if (fits && smaller) return undefined;
  return `Scenario "${scenarioId}" has a lateSize of ${sizeText(lateSize)}; it must fit the scene's viewport of ${sizeText(viewport)} and be smaller on at least one side.`;
}

/** The scene with its widget at `size`, on the stage the scene has without it. */
export function sceneAtSize(scene: SceneDefinition, viewport: WidgetViewport, size: WidgetSize): SceneDefinition {
  return {
    ...scene,
    viewport: {...viewport, width: size.width, height: size.height},
    output: scene.output ?? {width: viewport.width, height: viewport.height, format: "png"}
  };
}

/** One error per scenario whose `lateSize` its scene's viewport cannot take. A missing scene has its own error. */
export function lateSizeDiagnostics(project: ResolvedProject): Diagnostic[] {
  return project.scenarios.flatMap(({id, value}): Diagnostic[] => {
    if (!value.lateSize) return [];
    const scene = value.scene ? project.scenes.find((item) => item.id === value.scene) : project.scenes[0];
    if (value.scene && !scene) return [];
    const detail = lateSizeIssue(id, value.lateSize, scene?.value.viewport ?? defaultViewport(project));
    return detail ? [{status: "error", code: "SCENARIO_LATE_SIZE_INVALID", detail, hint: "Use about half the scene's viewport."}] : [];
  });
}
