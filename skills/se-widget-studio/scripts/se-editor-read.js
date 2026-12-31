/**
 * The read-only half of the page script that moves a sold widget's overlay to a new commit in the real StreamElements
 * overlay editor (references/se-editor-update.md). It never clicks, types, focuses, or writes code, so it runs before
 * the owner approves the update and again after the reload that checks the Save. `se-editor-update.js` adds the
 * functions that write.
 *
 * Load this file with `se-editor-load.js` on `https://streamelements.com/overlay/<id>/editor` (or paste it into the
 * DevTools console), then call:
 *
 *   seEditor.use(<the JSON se-editor-plan.mjs printed>)
 *   seEditor.layers()          // the layer names
 *   await seEditor.canvas()    // for each widget in the canvas: its JS and CSS are the old commit's, the new one's,
 *                              // either (UNVERIFIABLE: with its placeholders filled, the code fits both), or other
 *   seEditor.labels()          // each new FIELDS label in the field panel: shown whole, or cut
 *
 * Every call evaluates to a JSON string. It refuses a page that is not a StreamElements overlay editor, so it never
 * runs on the Studio's private editor, and it reads no input's value: one of them is the overlay's link for OBS, with
 * its key.
 */
(() => {
  const VERSION = 1;
  const TABS = ['html', 'css', 'js', 'fields'];
  const CANVAS_TABS = ['js', 'css'];
  const HEX = /^[0-9a-f]{64}$/;
  const out = (result) => JSON.stringify(result);
  if (location.hostname !== 'streamelements.com' || !/^\/overlay\/[0-9a-f]{24}\/editor\/?$/.test(location.pathname)) {
    return out({ok: false, error: 'This page is not a StreamElements overlay editor. Nothing was defined.'});
  }
  const api = globalThis.seEditor && globalThis.seEditor.version === VERSION ? globalThis.seEditor : {version: VERSION, state: {}};
  globalThis.seEditor = api;

  const short = (hash) => (typeof hash === 'string' ? hash.slice(0, 12) : hash);
  const sha256 = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
  // StreamElements reformats FIELDS when it saves and drops the final newline, so FIELDS compare as parsed JSON; HTML,
  // CSS, and JS come back byte for byte. FIELDS that do not parse hash to null, which matches nothing.
  const tabHash = async (tab, text) => {
    if (tab !== 'fields') return sha256(text);
    let normalized;
    try {
      normalized = JSON.stringify(JSON.parse(text));
    } catch {
      return null;
    }
    return sha256(normalized);
  };
  const plan = () => api.state.plan;
  // A tab whose code is the same in both commits reads NEW.
  const status = (expect, hash) => (hash === expect.new ? 'NEW' : hash === expect.old ? 'OLD' : 'OTHER');
  // After Done, StreamElements fills each {{field}} placeholder in the canvas with the field's value, so a commit whose
  // code has placeholders shows as its template's pieces in order: the first at the start, the last at the end, and
  // each other one at its earliest place after the one before, which finds a match whenever there is one.
  const fits = async (text, pieces) => {
    const at = async (index, piece) => text.startsWith(piece.head, index)
      && (await sha256(text.slice(index, index + piece.length))) === piece.sha256;
    const first = pieces[0];
    const last = pieces[pieces.length - 1];
    const end = text.length - last.length;
    if (end < first.length || !(await at(0, first))) return false;
    let from = first.length;
    for (const piece of pieces.slice(1, -1)) {
      if (!piece.length) continue;
      let index = text.indexOf(piece.head, from);
      while (index !== -1 && index + piece.length <= end && !(await at(index, piece))) index = text.indexOf(piece.head, index + 1);
      if (index === -1 || index + piece.length > end) return false;
      from = index + piece.length;
    }
    return at(end, last);
  };
  // In the canvas, a commit's code shows byte for byte or, when it has placeholders, as its template. Code that fits
  // both commits (they differ only next to a placeholder) reads UNVERIFIABLE.
  const canvasStatus = async (expect, text) => {
    const hash = await sha256(text);
    const shows = async (side) => hash === expect[side] || (!!expect.templates[side] && (await fits(text, expect.templates[side])));
    const isNew = await shows('new');
    const isOld = expect.old !== expect.new && (await shows('old'));
    return isNew ? (isOld ? 'UNVERIFIABLE' : 'NEW') : isOld ? 'OLD' : 'OTHER';
  };
  // A template is the literal pieces between a commit's placeholders: two or more, each its first characters (none
  // only when it is empty), length, and SHA-256. Null when the plan's are malformed.
  const piece = (entry) => !!entry && typeof entry.head === 'string' && Number.isSafeInteger(entry.length)
    && entry.length >= entry.head.length && (entry.head.length > 0 || entry.length === 0) && HEX.test(entry.sha256);
  const templatesOf = (given) => {
    if (given === undefined) return Object.freeze({});
    if (!given || typeof given !== 'object' || Array.isArray(given)) return null;
    const templates = {};
    for (const [side, pieces] of Object.entries(given)) {
      if (!['old', 'new'].includes(side) || !Array.isArray(pieces) || pieces.length < 2 || !pieces.every(piece)) return null;
      templates[side] = Object.freeze(pieces.map(({head, length, sha256: hash}) => Object.freeze({head, length, sha256: hash})));
    }
    return Object.freeze(templates);
  };
  const visible = (el) => el.getClientRects().length > 0;
  const noPlan = {ok: false, error: 'Call seEditor.use(plan) first, with the JSON se-editor-plan.mjs printed.'};

  // StreamElements' redesign of 2026-11 splits the selected layer's panel into sections (Layers, Settings, Position,
  // size and style, Animation settings), one open at a time: a click on a header opens its section and closes the open
  // one. Which one is open lives in the tab, never in the overlay. Two builds of it, each header a
  // `[data-editor-action="<title> toggle expand state"]`:
  // - seen 2026-11-17 to -23: a header is a div marked `.se-widget-details-v3__header__expanded` while open, and every
  //   section stays in the page while closed, with no height; the layer's fields are in `#widget-details__widget-settings`,
  //   marked `.expanded` while open;
  // - seen 2026-11-30 (the editor's public JavaScript, read on 2026-12-01): a section is a Base UI collapsible whose
  //   header, a button, says `aria-expanded` and, while open, names its content in `aria-controls`; a closed section's
  //   content leaves the page, the layer list and the fields with it.
  const SETTINGS_ID = 'widget-details__widget-settings';
  const sectionHeader = (title) => document.querySelector(`[data-editor-action="${title} toggle expand state"]`);
  const sectionOpen = (header) => header.getAttribute('aria-expanded') === 'true' || header.classList.contains('se-widget-details-v3__header__expanded');
  // The selected layer's Settings section, {header, open, panel}: the panel holds the layer's Open Editor button and
  // fields, and is null while the 2026-11-30 build has the section closed. Null on the editor before the redesign.
  const settingsSection = () => {
    const header = sectionHeader('Settings');
    const kept = document.getElementById(SETTINGS_ID);
    if (kept) return {header, open: kept.classList.contains('expanded') || Boolean(header && sectionOpen(header)), panel: kept};
    if (!header) return null;
    const open = sectionOpen(header);
    const id = header.getAttribute('aria-controls');
    return {header, open, panel: open && id ? document.getElementById(id) : null};
  };
  // A field's label in the Settings section: a `[data-slot="field-label"]`, whose whole text is the label, an icon
  // inside it or not (the editor's public JavaScript, read on 2026-11-22 and 2026-12-01); or, for a media picker, the
  // legend of its field set, with no field-label at all: `<fieldset data-slot="field-set"><legend data-slot="field-legend"
  // data-variant="label">`, then the file's name and its Change and Clear buttons (an image-input and a sound-input of
  // the Ashley wheel overlay, seen on 2026-12-13, #70). A legend wraps where a field-label is cut.
  const FIELD_LABEL = '[data-slot="field-label"], [data-slot="field-set"] > [data-slot="field-legend"]';
  // Each layer of the layer list: its name, the element a click selects it by, and whether the list marks it selected.
  // Until the 2026-11-30 build, a `.widget-layers-list-item` marked `.selected`, its name a `.widget-layers-list-item--name`,
  // always in the page; since, an `li[data-editor-action="Select widget"]` marked `[data-selected]`, its name its own
  // span, in the Layers section (each widget in the canvas, a `se-widget`, has that data-editor-action too).
  const layerRows = () => {
    const kept = [...document.querySelectorAll('.widget-layers-list-item--name')].map((el) => {
      const item = el.closest('.widget-layers-list-item');
      return {name: el.textContent.trim(), item, target: el, marked: () => Boolean(item && item.classList.contains('selected'))};
    });
    if (kept.length) return kept;
    return [...document.querySelectorAll('li[data-editor-action="Select widget"]')].map((item) => {
      const own = item.querySelector(':scope > span');
      return {name: own ? own.textContent.trim() : '', item, target: item, marked: () => item.hasAttribute('data-selected')};
    });
  };

  const use = (input) => {
    let given = input;
    try {
      if (typeof input === 'string') given = JSON.parse(input);
    } catch {
      given = undefined;
    }
    if (!given || given.version !== 1 || !given.tabs || typeof given.tabs !== 'object') {
      return {ok: false, error: 'Pass the JSON se-editor-plan.mjs printed.'};
    }
    const extra = Object.keys(given.tabs).filter((tab) => !TABS.includes(tab));
    if (extra.length) return {ok: false, error: `The plan names ${extra.join(', ')}: only ${TABS.join(', ')} are written, never DATA.`};
    const tabs = {};
    for (const tab of TABS) {
      const expect = given.tabs[tab];
      if (!expect || typeof expect.file !== 'string' || !expect.file || !HEX.test(expect.old) || !HEX.test(expect.new)) {
        return {ok: false, error: `The plan's ${tab} tab needs a file and the old and new SHA-256.`};
      }
      const templates = CANVAS_TABS.includes(tab) ? templatesOf(expect.templates) : Object.freeze({});
      if (!templates) return {ok: false, error: `The plan's ${tab} templates need two or more pieces, each with its head, length, and SHA-256.`};
      tabs[tab] = Object.freeze({file: expect.file, old: expect.old, new: expect.new, templates});
    }
    const labels = Array.isArray(given.labels) ? given.labels.filter((label) => typeof label === 'string') : [];
    const targets = given.labelTargets ?? [];
    if (!Array.isArray(targets) || targets.some((entry) => !entry ||
        !['key', 'text', 'group', 'type'].every((key) => typeof entry[key] === 'string'))) {
      return {ok: false, error: 'Invalid FIELDS label targets.'};
    }
    // Older plans and explicit overrides name labels by text alone.
    const wanted = labels.flatMap((text) => {
      const fields = targets.filter((entry) => entry.text === text);
      return fields.length ? fields.map((entry) => Object.freeze({...entry})) : [text];
    });
    api.state.plan = Object.freeze({from: String(given.from || ''), to: String(given.to || ''), tabs: Object.freeze(tabs), labels, wanted: Object.freeze(wanted)});
    api.state.files = undefined;
    return {
      ok: true,
      from: api.state.plan.from.slice(0, 7),
      to: api.state.plan.to.slice(0, 7),
      changing: TABS.filter((tab) => tabs[tab].old !== tabs[tab].new),
      placeholders: CANVAS_TABS.filter((tab) => Object.keys(tabs[tab].templates).length),
      labels
    };
  };

  const layers = () => {
    const names = layerRows().map((row) => row.name);
    const twice = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
    if (!names.length) return {ok: false, error: 'No layer is listed: open the Layers section.'};
    return twice.length ? {ok: true, layers: names, duplicates: twice} : {ok: true, layers: names};
  };

  // Each custom widget in the canvas is a sandboxed blob: iframe whose document holds the widget's CSS in a <style>
  // and its JS in a <script>, as the editor last applied them (saved, or applied by Done and not saved yet), with
  // their placeholders filled.
  const canvasState = async () => {
    const current = plan();
    if (!current) return noPlan;
    const widgets = [];
    for (const frame of document.querySelectorAll('iframe')) {
      if (!frame.src.startsWith('blob:')) continue;
      let doc;
      try {
        doc = new DOMParser().parseFromString(await (await fetch(frame.src)).text(), 'text/html');
      } catch {
        widgets.push({js: 'UNREADABLE', css: 'UNREADABLE'});
        continue;
      }
      const match = async (selector, tab) => {
        let found = 'OTHER';
        for (const el of doc.querySelectorAll(selector)) {
          const result = await canvasStatus(current.tabs[tab], el.textContent);
          if (result === 'NEW') return 'NEW';
          if (result === 'OLD' || (result === 'UNVERIFIABLE' && found === 'OTHER')) found = result;
        }
        return found;
      };
      widgets.push({js: await match('script', 'js'), css: await match('style', 'css')});
    }
    const count = (tab) => {
      const counts = {NEW: 0, OLD: 0, UNVERIFIABLE: 0, OTHER: 0, UNREADABLE: 0};
      for (const widget of widgets) counts[widget[tab]] += 1;
      return counts;
    };
    return {
      ok: widgets.length > 0 && widgets.every((widget) => widget.js === 'NEW' && widget.css === 'NEW'),
      widgets: widgets.length,
      js: count('js'),
      css: count('css'),
      each: widgets
    };
  };

  // The box a label's text is laid out in: the leaf itself, or its first ancestor that is not inline.
  const box = (el) => {
    let current = el;
    while (current.parentElement && getComputedStyle(current).display === 'inline') current = current.parentElement;
    return current;
  };

  const groupControl = (label, panel) => {
    const triggers = [...panel.querySelectorAll('button[aria-controls]:not([data-editor-action])')];
    for (let el = label.parentElement; el && el !== panel; el = el.parentElement) {
      if (!el.id) continue;
      const controls = triggers.filter((button) => button.getAttribute('aria-controls') === el.id);
      if (controls.length) return controls.length === 1 ? controls[0] : null;
    }
    const item = label.closest('[data-slot="accordion-item"]');
    const controls = item ? [...item.querySelectorAll('button[data-slot="accordion-trigger"]:not([data-editor-action])')]
      .filter((button) => button.closest('[data-slot="accordion-item"]') === item) : [];
    const own = controls.length === 1 ? controls[0] : null;
    if (own) return own;
    const group = label.closest('custom-widget-fields-group');
    const toggles = group?.querySelectorAll('button.custom-fields__toggle[aria-expanded]');
    return toggles?.length === 1 ? toggles[0] : null;
  };
  const inGroup = (el, panel, target) => !target.group || groupControl(el, panel)?.textContent.trim() === target.group;
  // Only buttons inside a field group can be FIELDS controls. Exclude accordion headers, editor actions and pickers.
  const fieldMatches = (panel, settings, target) => {
    const text = typeof target === 'string' ? target : target.text;
    const matches = (el) => el.textContent.trim() === text && inGroup(el, panel, target);
    const leaves = settings ? [...panel.querySelectorAll(FIELD_LABEL)] : [...panel.querySelectorAll('custom-widget-fields-group label')];
    if (target.type !== 'button') {
      const labels = leaves.filter(matches);
      if (labels.length || typeof target !== 'string') return labels;
    }
    return [...panel.querySelectorAll('button')].filter((el) => matches(el)
      && el.closest('[data-slot="accordion-content"], custom-widget-fields-group .custom-fields, [data-slot="field"]')
      && !el.matches('[data-editor-action], [aria-controls], [aria-expanded], [data-slot="accordion-trigger"], .custom-fields__toggle, [role="combobox"]')
      && !el.closest('[data-slot="field-set"]'));
  };

  const labels = (texts) => {
    const wanted = Array.isArray(texts) ? texts : plan() ? plan().wanted : [];
    // Since StreamElements' redesign of 2026-11 the selected layer's fields are in its Settings section, each label a
    // FIELD_LABEL. The editor before the redesign has no such section.
    const settings = settingsSection();
    if (settings && !settings.open) {
      return {ok: false, error: 'The selected layer\'s Settings section is closed: open it by its ref (find "Settings" and click the ref) and call labels() again.'};
    }
    const panel = settings ? settings.panel : [...document.querySelectorAll('.widget-form')].find(visible);
    if (!panel) return {ok: false, error: 'No field panel is shown: select a custom widget layer and open its Settings.'};
    const edge = panel.getBoundingClientRect().right;
    const measure = (target) => {
      const text = typeof target === 'string' ? target : target.text;
      const matches = fieldMatches(panel, settings, target);
      if (matches.length > 1) return {text, status: 'ambiguous'};
      if (!matches.length) {
        if (target.type === 'button') return {text, status: 'not found'};
        // Asset rows can have a plain text leaf instead of field-label. Restrict the fallback to this
        // Settings panel, one visible exact leaf, and measure both its box and its parent's edge.
        const fallback = [...panel.querySelectorAll('*')].filter((el) => !el.children.length
          && el.textContent.trim() === text && inGroup(el, panel, target) && visible(el) && !el.closest('button, input, textarea, select'));
        if (fallback.length !== 1) return {text, status: fallback.length ? 'ambiguous' : 'not found'};
        const leaf = fallback[0];
        const outer = box(leaf);
        const range = document.createRange();
        range.selectNodeContents(leaf);
        const bounds = range.getBoundingClientRect();
        const parent = leaf.parentElement.getBoundingClientRect();
        const cut = outer.scrollWidth > outer.clientWidth + 1 || bounds.right > Math.min(edge, parent.right) + 1;
        return {text, status: cut ? 'cut' : 'whole', fallback: true, width: outer.scrollWidth, room: outer.clientWidth};
      }
      // A label in a closed group has no client rect, so only a label on screen is measured here: whole or cut, with
      // its box's width against its room (the first shown one's, or the cut one's).
      const shown = matches.filter(visible);
      if (shown.length) {
        let first;
        for (const leaf of shown) {
          const range = document.createRange();
          range.selectNodeContents(leaf);
          if (leaf.tagName === 'BUTTON') {
            const rect = leaf.getBoundingClientRect();
            const parent = leaf.parentElement.getBoundingClientRect();
            const bounds = range.getBoundingClientRect();
            const cut = !leaf.clientWidth || getComputedStyle(leaf).visibility !== 'visible'
              || leaf.scrollWidth > leaf.clientWidth + 1 || rect.right > Math.min(parent.right, edge) + 1
              || rect.left < Math.max(parent.left, panel.getBoundingClientRect().left) - 1
              || bounds.right > rect.right + 1 || bounds.left < rect.left - 1;
            return {text, status: cut ? 'cut' : 'whole', width: leaf.scrollWidth, room: leaf.clientWidth};
          }
          const outer = box(leaf);
          const measured = {width: outer.scrollWidth, room: outer.clientWidth};
          if (outer.scrollWidth > outer.clientWidth + 1 || range.getBoundingClientRect().right > edge + 1) {
            return {text, status: 'cut', ...measured};
          }
          first ??= measured;
        }
        return {text, status: 'whole', ...first};
      }
      if (groupControl(matches[0], panel)?.getAttribute('aria-expanded') !== 'false') return {text, status: 'not found'};
      // A label inside a closed group has no box: its width on one line, against the panel's, is only an estimate.
      const copy = matches[0].cloneNode(true);
      copy.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;width:auto;max-width:none';
      panel.appendChild(copy);
      const width = copy.scrollWidth;
      copy.remove();
      return {text, status: width <= panel.clientWidth ? 'closed group, fits' : 'closed group, too wide', width, room: panel.clientWidth};
    };
    const results = wanted.map((target) => {
      // Two planned fields with the same caption and kind in one group cannot share a single DOM match.
      if (typeof target !== 'string' && wanted.some((other) => other !== target && other.text === target.text
          && other.group === target.group && (other.type === 'button') === (target.type === 'button'))) {
        return {text: target.text, target, status: 'ambiguous'};
      }
      const result = measure(target);
      return typeof target === 'string' ? result : {...result, target};
    });
    const overflow = panel.scrollWidth > panel.clientWidth;
    return {
      ok: !overflow && results.every((result) => result.status === 'whole' || result.status === 'closed group, fits'),
      panel: {overflow, scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth},
      labels: results
    };
  };

  // Whether the editor has rendered what a transaction touches, read once and without a click: the editor loads its
  // layer list and toolbar a while after the page does (seen 2026-12-05: a layer lookup 270 ms after the load found no
  // list). Ready when the tab is in front, exactly one Save control is shown (enabled or not), and every name asked for
  // is in the layer list. `closed` says the Layers section is closed with no list in the page (the 2026-11-30 build
  // takes the list out then): with no name asked that page is ready too, but a closed section never stands in for a
  // name asked (on 2026-12-07 it ended the wait with "Custom widget" unlisted, #76); the caller opens it
  // (seEditor.showLayers()) and asks again. Only counts, flags, and the caller's own names come back.
  const ready = (names) => {
    const wanted = Array.isArray(names) ? names.filter((name) => typeof name === 'string') : [];
    const hidden = document.visibilityState !== 'visible';
    const save = [...document.querySelectorAll('button')].filter((el) => visible(el)
      && (el.textContent.trim() === 'Save' || el.getAttribute('aria-label') === 'Save')).length;
    const listed = layerRows().map((row) => row.name);
    const missing = wanted.filter((name) => !listed.includes(name));
    const header = sectionHeader('Layers');
    const closed = !listed.length && Boolean(header && !sectionOpen(header));
    const list = missing.length === 0 && (listed.length > 0 || closed);
    return {ok: !hidden && save === 1 && list, hidden, rows: listed.length, missing, save, closed};
  };

  api.core = {TABS, plan, short, sha256, tabHash, status, canvasState, noPlan, sectionHeader, sectionOpen, settingsSection, layerRows, groupControl, fieldMatches};
  api.use = (input) => out(use(input));
  api.layers = () => out(layers());
  api.canvas = async () => out(await canvasState());
  api.labels = (texts) => out(labels(texts));
  api.ready = (names) => out(ready(names));
  return out({ok: true, version: VERSION, calls: ['use(plan)', 'layers()', 'await canvas()', 'labels([texts])', 'ready([names])']});
})();
