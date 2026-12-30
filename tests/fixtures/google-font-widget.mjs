import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const FREDOKA = {face: {type: 'googleFont', label: 'Typeface', value: 'Fredoka'}};
export const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Fredoka';
export const FONT_FILE = 'https://fonts.gstatic.com/s/fredoka/v1/fixture.woff2';

/** A tiny synthetic widget and the same catalog in the two public input formats. */
export async function googleFontWidget(root, {html = '<main id="ready">Ready</main>', css = '', js = '', fields = {}} = {}) {
  const viewport = {width: 96, height: 64};
  const scene = {schemaVersion: 1, id: 'hero', name: 'Hero', viewport, output: {...viewport, format: 'png'}, captureAtMs: 50};
  const scenario = {schemaVersion: 1, id: 'ready', name: 'Ready', scene: 'hero', steps: [{action: 'assert', selector: '#ready', visible: true}]};
  const screenshot = {schemaVersion: 1, id: 'still', name: 'Still', scenes: ['hero'], outputs: {screenshots: true}};
  const tutorial = {schemaVersion: 1, id: 'tutorial', name: 'Tutorial', scenes: ['hero'], outputs: {screenshots: false, video: {
    enabled: true, mode: 'tutorial', durationMs: 2000, fps: 5, format: 'mp4', codec: 'h264', audio: 'none',
    tutorial: {overlayName: 'Overlay', layerName: 'Layer', steps: [{action: 'wait', ms: 100}]}
  }}};
  const widget = {viewport, ready: {selector: '#ready', timeoutMs: 1500}};
  const config = {schemaVersion: 1, widget: {root: '.', ...widget}, scenes: {glob: 'scenes/*.json'}, scenarios: {glob: 'scenarios/*.json'}, recipes: {glob: 'recipes/*.json'}};
  const catalog = {widget, scenes: [scene], scenarios: [scenario], recipes: [screenshot, tutorial]};
  for (const folder of ['scenes', 'scenarios', 'recipes']) await mkdir(join(root, folder), {recursive: true});
  await Promise.all([
    writeFile(join(root, 'widget.html'), html), writeFile(join(root, 'widget.css'), css),
    writeFile(join(root, 'widget.js'), js), writeFile(join(root, 'widget.json'), JSON.stringify(fields)),
    writeFile(join(root, 'se-widget-studio.config.mjs'), `export default ${JSON.stringify(config)};\n`),
    writeFile(join(root, 'catalog.json'), JSON.stringify(catalog)),
    ...['scenes', 'scenarios', 'recipes'].flatMap(group => catalog[group].map(item => writeFile(join(root, group, `${item.id}.json`), JSON.stringify(item))))
  ]);
  return catalog;
}
