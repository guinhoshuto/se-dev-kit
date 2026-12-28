import type {Diagnostic, RecipeDefinition, ResolvedProject, SceneDefinition} from "../types.js";
import {defaultViewport} from "../config/load.js";

interface Size {
  width: number;
  height: number;
}

type Crop = NonNullable<SceneDefinition["crop"]>;

/** Whether the recipe's video halves its chroma planes (4:2:0), which needs an even width and height. */
function has420Video(recipe: RecipeDefinition): boolean {
  const video = recipe.outputs?.video;
  if (!video?.enabled) return false;
  const pixelFormat = video.pixelFormat ?? "yuv420p";
  return pixelFormat === "yuv420p" || pixelFormat === "yuva420p";
}

/** One more, or one less when `room` (the space from the crop's origin to the output's edge) has no pixel left for it. */
function nearestEven(value: number, room: number): number {
  if (value % 2 === 0) return value;
  return value + 1 > room && value > 1 ? value - 1 : value + 1;
}

/**
 * The problem with a 4:2:0 video of this scene, or undefined when its size is even. `planRecipe` throws it and
 * `validate` reports it (#113: a 900x171 clip passed `validate` and failed after 2 h 14 min in the render slot queue).
 */
export function oddVideoSizeProblem(subject: string, output: Size, crop: Crop | undefined): string | undefined {
  const {width, height} = crop ?? output;
  if (width % 2 === 0 && height % 2 === 0) return undefined;
  const evenWidth = nearestEven(width, crop ? output.width - crop.x : Infinity);
  const evenHeight = nearestEven(height, crop ? output.height - crop.y : Infinity);
  return `${subject} is ${width}x${height}; 4:2:0 video requires even width and height. The nearest even size is ${evenWidth}x${evenHeight}.`;
}

/** `oddVideoSizeProblem` for one variant of a planned recipe. */
export function variantVideoSizeProblem(
  recipe: RecipeDefinition,
  variant: {id: string; scene: SceneDefinition; output: Size}
): string | undefined {
  return has420Video(recipe) ? oddVideoSizeProblem(`Variant "${variant.id}"`, variant.output, variant.scene.crop) : undefined;
}

/**
 * One error per recipe, scene, and distinct odd size, in catalog order. It does not expand the matrix, which throws
 * above the matrix limit: of its dimensions only a viewport can change the size, and only without a scene output.
 */
export function videoSizeDiagnostics(project: ResolvedProject): Diagnostic[] {
  return project.recipes.flatMap(({id, value: recipe}) => {
    if (!has420Video(recipe)) return [];
    const problems = recipe.scenes.flatMap((sceneId) => {
      const scene = project.scenes.find((item) => item.id === sceneId)?.value;
      if (!scene) return [];
      const viewports = recipe.matrix?.viewports?.length ? recipe.matrix.viewports : [scene.viewport ?? defaultViewport(project)];
      // A crop has one size whatever the viewport, and its even size must fit the smallest one.
      const smallest = {width: Math.min(...viewports.map(({width}) => width)), height: Math.min(...viewports.map(({height}) => height))};
      const outputs: Size[] = scene.output ? [scene.output] : scene.crop ? [smallest] : viewports;
      return outputs.flatMap((output) => oddVideoSizeProblem(`Recipe "${id}", scene "${sceneId}"`, output, scene.crop) ?? []);
    });
    return [...new Set(problems)].map((detail): Diagnostic => ({status: "error", code: "VIDEO_DIMENSIONS_INVALID", detail}));
  });
}
