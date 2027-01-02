/**
 * The writing half of the page script that moves a sold widget's overlay to a new commit in the real StreamElements
 * overlay editor (references/se-editor-update.md). Load it with or after `se-editor-read.js`, in the same tab, and only once
 * the owner approved the update: it selects layers, opens the code editor and its HTML, CSS, JS, and Fields tabs,
 * writes code, and clicks Done. Nothing here clicks Save. Only the Ego data and export modes open
 * the Data tab, hashLayer, for the layers an update leaves out, and readDefaults and writeDefaults, for an update that
 * changes a default. Only writeData and writeDefaults write it. exportLayer returns private
 * source to the local exporter only; hashLayer returns hashes, never text.
 *
 *   seEditor.attach()                  // a file input, for the browser tool's file upload of the plan's `upload` paths
 *   await seEditor.files()             // the uploaded files, checked against the plan
 *   await seEditor.run(['name', ...])  // each widget in turn: open, check, write, Done, and the canvas shows it
 *
 * or one widget a step at a time: await seEditor.open(name), scan(), apply(), done(). A widget is written only when
 * every code tab holds the old commit's code or the new one's; a tab with any other code stops it with nothing written.
 * seEditor.showLayers() opens a closed Layers section with one click and no wait, for a caller that polls its list.
 *
 * With no plan, one value in a widget's fields, which the overlay keeps only once someone clicks Save:
 *
 *   await seEditor.readField('Label', 'layer')          // the field's value
 *   await seEditor.setField('Label', 'value', 'layer')  // writes it; the result carries the old value
 *
 * These two are the only calls that read an input's value, and only that of a field's own input, found by its label
 * inside a custom widget's form: one of the editor's inputs is the overlay's link for OBS, with its key.
 * Every call evaluates to a JSON string.
 */
(() => {
  const api = globalThis.seEditor;
  const out = (result) => JSON.stringify(result);
  if (!api || api.version !== 1 || !api.core) return out({ok: false, error: 'Load se-editor-read.js in this tab first.'});
  const {TABS, plan, short, sha256, tabHash, status, canvasState, noPlan, sectionHeader, sectionOpen, settingsSection, layerRows, groupControl, fieldMatches} = api.core;
  // Each tab's name in the code editor (the name of its li.md-nav-item, the text of its React tab button), and the Monaco language of its model.
  const NAV = {html: 'html', css: 'css', js: 'js', fields: 'fields'};
  const LANGUAGE = {html: 'html', css: 'css', js: 'javascript', fields: 'json'};
  const INPUT_ID = 'se-editor-update-files';
  const LABEL = 'se-editor-update files';
  // A custom widget's fields, in the editor's own template. `.widget-form` alone would not do: the panel with the
  // overlay's link for OBS, with its key, has that class too (`.details-content.widget-form`, `#overlay-url`).
  const FIELD_LABELS = '.widget-form custom-widget-fields-group label';
  // Since StreamElements' redesign of 2026-11, a layer's Settings section (settingsSection in se-editor-read.js) holds
  // its Open Editor button and its fields, each a `[data-slot="field"]` row with its `[data-slot="field-label"]` (the
  // editor's public JavaScript, read on 2026-11-22 and 2026-12-01). Nothing outside that section is read: the page may
  // still hold an input with the overlay's link.
  const SETTINGS_FIELD_LABELS = '[data-slot="field"] [data-slot="field-label"]';
  const settingsPanel = () => {
    const section = settingsSection();
    return section ? section.panel : null;
  };
  const FIELD_ROW = 'md-input-container, .custom-fields__item, [data-slot="field"]';
  const VALUE_TYPES = ['text', 'number', 'search', 'url', 'email', 'tel'];
  // How long the editor gets to show a written value as its own: React renders it and AngularJS applies it right away.
  const SETTLE_MS = 150;
  const RENAME_MS = 600;
  // Timers stall in a background tab (a setTimeout there held a page-script call for 45 s), so every wait is bounded
  // and nothing waits in a hidden tab.
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (probe, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value || Date.now() >= end) return value;
      await sleep(50);
    }
  };
  // AngularJS Material keeps the click handler on the <button> it renders inside li.md-nav-item and md-button; the React tab is the button.
  const press = (el) => (el.matches('button') ? el : el.querySelector('button') || el).click();
  // The code editor is AngularJS Material's md-dialog or, since StreamElements' redesign (seen 2026-11-11), a React dialog holding a Monaco editor.
  // A React dialog that is closing can still be in the page, so only a dialog with a client rect counts as open.
  const dialog = () => document.querySelector('md-dialog.code-editor-dialog')
    || [...document.querySelectorAll('[role="dialog"]')].find((el) => el.querySelector('.monaco-editor') && el.getClientRects().length > 0)
    || null;
  const tabButton = (box, tab) => box.querySelector(`.md-nav-item[name="${NAV[tab]}"]`)
    || [...box.querySelectorAll('[role="tab"]')].find((el) => el.textContent.trim().toLowerCase() === NAV[tab])
    || null;
  const doneButton = (box) => box.querySelector('.exit-code-editor')
    || [...box.querySelectorAll('button:not([role="tab"])')].find((el) => el.textContent.trim() === 'Done')
    || null;
  const openEditorButton = () => {
    const panel = settingsPanel();
    return document.querySelector('.custom-event-list-editor-button-container button')
      || (panel && [...panel.querySelectorAll('button[data-slot="button"]')].find((el) => el.textContent.trim() === 'Open Editor'))
      || null;
  };
  // The redesigned editor shows one section of the layer's panel at a time, and a click on the open one's header closes
  // it. Which one is open lives in the tab, not in the overlay, so opening a section is never saved. Settings is open
  // once its panel is in the page. The editor before the redesign has no such header, and nothing is clicked there.
  const settingsOpen = () => {
    const section = settingsSection();
    return Boolean(section && section.open && section.panel);
  };
  const openSettings = async (name) => {
    const section = settingsSection();
    if (!section || !section.header) return {ok: true, clicked: false};
    if (!settingsOpen()) {
      section.header.click();
      if (!(await waitFor(settingsOpen, 1500))) {
        return {ok: false, error: `"${name}": its Settings section did not open: open it by its ref (find "Settings" and click the ref) and call again.`};
      }
      return {ok: true, clicked: true};
    }
    return {ok: true, clicked: false};
  };
  // The Layers header while its section is closed with no list in the page; never an open one, which a click would close.
  const closedLayers = () => {
    const header = sectionHeader('Layers');
    return !layerRows().length && header && !sectionOpen(header) ? header : null;
  };
  // A layer is picked in the layer list. The 2026-11-30 build takes the list out of the page while the Layers section is
  // closed, as it is whenever Settings is open: then the Layers section is opened first, which closes Settings, and the
  // call opens Settings again once the layer is selected.
  const listedLayers = async () => {
    const header = closedLayers();
    if (!header) return layerRows();
    header.click();
    await waitFor(() => layerRows().length > 0, 1500);
    return layerRows();
  };
  const hidden = () => (document.visibilityState === 'visible' ? null
    : {ok: false, error: 'The editor tab is in the background, where its timers stall: bring it to the front and call again.'});
  // For the transaction's wait (ready() in se-editor-transaction.mjs), which polls from Node until the names it asks for
  // are listed: opens a closed Layers section with one click on its header, and waits for nothing.
  const showLayers = () => {
    const stop = hidden();
    if (stop) return stop;
    const header = closedLayers();
    if (header) header.click();
    return {ok: true, clicked: Boolean(header)};
  };
  const needFiles = () => (!plan() ? noPlan : api.state.files ? null
    : {ok: false, error: 'Load the new files first: seEditor.attach(), the file upload, then await seEditor.files().'});
  const report = (found) => Object.fromEntries(TABS.map((tab) => {
    const entry = found[tab];
    return [tab, entry.hash ? `${entry.status} ${short(entry.hash)}` : entry.count > 1 ? `${entry.status} (${entry.count} models)` : entry.status];
  }));

  const attach = () => {
    if (!plan()) return noPlan;
    let input = document.getElementById(INPUT_ID);
    if (!input) {
      input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.id = INPUT_ID;
      input.setAttribute('aria-label', LABEL);
      input.style.cssText = 'position:fixed;left:0;bottom:0;z-index:2147483647;width:160px;height:24px;opacity:0.01';
      document.body.appendChild(input);
    }
    return {ok: true, label: LABEL, files: TABS.map((tab) => plan().tabs[tab].file)};
  };

  const files = async () => {
    if (!plan()) return noPlan;
    const input = document.getElementById(INPUT_ID);
    if (!input || !input.files || !input.files.length) {
      return {ok: false, error: 'No file was uploaded: call seEditor.attach(), then upload every path in the plan\'s "upload".'};
    }
    const texts = {};
    for (const file of input.files) texts[file.name] = await file.text();
    const checked = {};
    let ok = true;
    for (const tab of TABS) {
      const {file} = plan().tabs[tab];
      const hash = Object.hasOwn(texts, file) ? await tabHash(tab, texts[file]) : undefined;
      checked[file] = hash === undefined ? 'missing' : hash === plan().tabs[tab].new ? 'ok' : `MISMATCH ${short(hash)}`;
      if (checked[file] !== 'ok') ok = false;
    }
    if (ok) {
      api.state.files = Object.freeze(Object.fromEntries(TABS.map((tab) => [tab, texts[plan().tabs[tab].file]])));
      input.remove();
    }
    return {ok, files: checked};
  };

  // Opens each code tab, which creates its Monaco model, and finds the one model of the tab's language whose code is
  // the old commit's or the new one's.
  const inspect = async () => {
    const box = dialog();
    if (!box) return {ok: false, error: 'No code editor is open.'};
    // The editor loads Monaco only when the first code editor opens after the page loads (seen on 2026-10-24).
    if (!(await waitFor(() => typeof monaco !== 'undefined' && monaco.editor, 10000))) {
      return {ok: false, error: 'The code editor has no Monaco.'};
    }
    const found = {};
    for (const tab of TABS) {
      const item = tabButton(box, tab);
      if (!item) return {ok: false, refusedTabs: [tab], error: `The code editor has no ${tab} tab.`};
      press(item);
      const models = await waitFor(() => {
        const matching = monaco.editor.getModels().filter((model) => model.getLanguageId() === LANGUAGE[tab]);
        return matching.length ? matching : null;
      }, 3000);
      if (!models) {
        found[tab] = {status: 'MISSING'};
        continue;
      }
      const hashed = [];
      for (const model of models) hashed.push({model, hash: await tabHash(tab, model.getValue())});
      const expected = hashed.filter(({hash}) => hash === plan().tabs[tab].old || hash === plan().tabs[tab].new);
      if (expected.length === 1) found[tab] = {status: status(plan().tabs[tab], expected[0].hash), ...expected[0]};
      else if (expected.length > 1) found[tab] = {status: 'AMBIGUOUS', count: expected.length};
      else found[tab] = {status: 'OTHER', hash: hashed.length === 1 ? hashed[0].hash : undefined, count: hashed.length};
    }
    return {ok: true, found};
  };

  const scan = async () => {
    const stop = hidden() || (plan() ? null : noPlan);
    if (stop) return stop;
    const result = await inspect();
    if (!result.ok) return result;
    return {ok: TABS.every((tab) => ['OLD', 'NEW'].includes(result.found[tab].status)), tabs: report(result.found)};
  };

  const apply = async () => {
    const stop = hidden() || needFiles();
    if (stop) return stop;
    const result = await inspect();
    if (!result.ok) return result;
    const {found} = result;
    const unexpected = TABS.filter((tab) => !['OLD', 'NEW'].includes(found[tab].status));
    if (unexpected.length) {
      return {ok: false, refusedTabs: unexpected, tabs: report(found), error: `Unexpected code in ${unexpected.join(', ')}: nothing was written.`};
    }
    const written = [];
    for (const tab of TABS) {
      if (found[tab].status !== 'OLD') continue;
      const {model} = found[tab];
      const before = model.getValue();
      model.setValue(api.state.files[tab]);
      written.push({tab, model, before});
      const after = await tabHash(tab, model.getValue());
      if (after === plan().tabs[tab].new) continue;
      const restored = {};
      for (const entry of written.reverse()) {
        entry.model.setValue(entry.before);
        restored[entry.tab] = (await tabHash(entry.tab, entry.model.getValue())) === plan().tabs[entry.tab].old ? 'restored' : 'NOT RESTORED';
      }
      const left = Object.keys(restored).filter((name) => restored[name] !== 'restored');
      return {ok: false, refusedTabs: [tab], tabs: report(found), restored,
        error: `The editor changed the ${tab} code as it was written (${short(after)}): `
          + (left.length ? `the tabs written were put back but ${left.join(', ')}, which holds neither commit's code: click neither Done nor Save.`
            : 'the tabs written were put back.')};
    }
    return {ok: true, tabs: Object.fromEntries(TABS.map((tab) => [tab, found[tab].status === 'OLD' ? 'written' : 'already new']))};
  };

  const done = async () => {
    const box = dialog();
    if (!box) return {ok: false, error: 'No code editor is open.'};
    const button = doneButton(box);
    if (!button) return {ok: false, error: 'The code editor has no Done button.'};
    press(button);
    return (await waitFor(() => !dialog(), 3000)) ? {ok: true} : {ok: false, error: 'The code editor did not close after Done.'};
  };

  const open = async (name) => {
    const stop = hidden();
    if (stop) return stop;
    if (dialog()) return {ok: false, error: 'A code editor is already open: close it with seEditor.done() first.'};
    const rows = (await listedLayers()).filter((row) => row.name === name);
    if (rows.length !== 1) {
      return {ok: false, error: rows.length ? `${rows.length} layers are named "${name}": tell them apart by ref instead.` : `No layer is named "${name}".`};
    }
    const previous = openEditorButton();
    rows[0].target.click();
    // The selected layer's settings replace the previous one's; wait for its Open Editor button (or, while the closed
    // Settings section is out of the page, for the list to mark the layer), open its Settings section, then take what
    // is there.
    await waitFor(() => {
      const current = openEditorButton();
      return current ? current !== previous : rows[0].marked();
    }, 1500);
    const settings = await openSettings(name);
    if (!settings.ok) return settings;
    // The list can mark the layer before its panel is drawn, and with no Settings header clicked nothing had waited for the
    // button (2026-12-27, #115). A layer that is not a custom widget has none, and is said so only after this wait.
    const button = await waitFor(openEditorButton, 1500);
    if (!button) return {ok: false, error: `"${name}" shows no Open Editor button: it may not be a custom widget.`};
    press(button);
    return (await waitFor(dialog, 3000)) ? {ok: true} : {ok: false, error: `Open Editor did not open the code editor of "${name}".`};
  };

  const run = async (names) => {
    const stop = hidden() || needFiles();
    if (stop) return stop;
    if (!Array.isArray(names) || !names.length || names.some((name) => typeof name !== 'string') || new Set(names).size !== names.length) {
      return {ok: false, error: 'Pass the layer names to update, each once.'};
    }
    // A widget whose JS or CSS changes shows it in the canvas after Done: one more iframe holds the new code.
    const watched = ['js', 'css'].filter((tab) => plan().tabs[tab].old !== plan().tabs[tab].new);
    const widgets = [];
    for (const name of names) {
      const before = await canvasState();
      const opened = await open(name);
      if (!opened.ok) {
        widgets.push({name, ...opened});
        break;
      }
      const applied = await apply();
      if (!applied.ok) {
        widgets.push({name, ...applied, error: `${applied.error} The code editor is still open.`});
        break;
      }
      const closed = await done();
      if (!closed.ok) {
        widgets.push({name, tabs: applied.tabs, ...closed});
        break;
      }
      const wrote = watched.filter((tab) => applied.tabs[tab] === 'written');
      // One more widget reads NEW or, when the two commits differ only next to a placeholder, NEW or UNVERIFIABLE.
      const shown = !wrote.length || await waitFor(async () => {
        const now = await canvasState();
        return wrote.every((tab) => now[tab].NEW > before[tab].NEW
          || now[tab].NEW + now[tab].UNVERIFIABLE > before[tab].NEW + before[tab].UNVERIFIABLE);
      }, 5000);
      if (!shown) {
        widgets.push({name, ok: false, tabs: applied.tabs,
          error: `No more widgets in the canvas show the new ${wrote.join(' and ')} after Done: the code may not have reached the widget.`});
        break;
      }
      widgets.push({name, ok: true, tabs: applied.tabs});
    }
    const canvas = await canvasState();
    return {
      ok: widgets.length === names.length && widgets.every((widget) => widget.ok),
      widgets,
      canvas: {widgets: canvas.widgets, js: canvas.js, css: canvas.css},
      // Widgets in the canvas still on the old commit's JS or CSS: 0 once every widget of the overlay is done.
      left: watched.length ? canvas.each.filter((widget) => watched.some((tab) => widget[tab] === 'OLD')).length : null
    };
  };

  const layerClicks = new Map();
  const selectLayer = async (given) => {
    const rows = await listedLayers();
    const names = rows.map((row) => row.name);
    if (given === undefined && names.length !== 1) {
      return {ok: false, error: names.length ? `Name the layer, one of: ${names.join(', ')}.` : 'No layer is listed: open the Layers section.'};
    }
    const name = given === undefined ? names[0] : given;
    const matching = rows.filter((row) => row.name === name);
    if (matching.length !== 1) {
      return {ok: false, error: matching.length ? `${matching.length} layers are named "${name}": rename one or tell them apart first.` : `No layer is named "${name}".`};
    }
    return selectRow(matching[0]);
  };
  const selectRow = async (row) => {
    const {name} = row;
    const isSelected = () => {
      const selected = layerRows().filter((other) => other.marked());
      return selected.length === 1 && selected[0].item === row.item;
    };
    let previous = null;
    // A second click on a layer's name within 500 ms opens its rename input, so a selected layer gets no click, and one
    // left and come back to in that time waits for it.
    if (!isSelected()) {
      const early = (layerClicks.get(name) ?? 0) + RENAME_MS - Date.now();
      if (early > 0) await sleep(early);
      layerClicks.set(name, Date.now());
      previous = openEditorButton();
      row.target.click();
      // After the click come the new panel's button, its fields, and last the mark in the layer list, 43 to 69 ms later
      // (measured on 2026-11-05). Until the mark, the list names the previous layer and the page may hold its fields.
      await waitFor(isSelected, 3000);
    }
    // The 2026-11-30 build takes the list out of the page when Settings opens, so the mark is read before.
    if (!isSelected()) return {ok: false, error: `"${name}" shows no field panel: it may not be a custom widget.`};
    const section = await openSettings(name);
    if (!section.ok) return section;
    // As in open(): the list can mark the layer before its panel is drawn (#115), while the page still holds the button
    // of the layer selected before. One that never leaves is `stale`: it may still open that layer's code.
    await waitFor(() => { const current = openEditorButton(); return current && current !== previous; }, 1500);
    const button = openEditorButton();
    return button ? {ok: true, name, stale: button === previous}
      : {ok: false, custom: false, error: `"${name}" shows no field panel: it may not be a custom widget.`};
  };

  // A closed group keeps its inputs in the page, and a group left open is saved with the overlay, so no group is opened.
  const fieldInput = (label, layer) => {
    if (typeof label !== 'string' || !label.trim()) return {ok: false, error: "Pass the field's label."};
    const panel = settingsPanel();
    const labels = [...document.querySelectorAll(FIELD_LABELS), ...(panel ? panel.querySelectorAll(SETTINGS_FIELD_LABELS) : [])];
    const matching = labels.filter((el) => el.textContent.trim() === label.trim());
    if (!matching.length) {
      // A media picker's label is its field set's legend (FIELD_LABEL in se-editor-read.js), never a field-label.
      const legends = panel ? [...panel.querySelectorAll('[data-slot="field-set"] [data-slot="field-legend"]')].filter((el) => el.textContent.trim() === label.trim()) : [];
      if (legends.length === 1) return {ok: false, unsupported: true, error: `The field "${label}" of "${layer}" is a media picker: nothing was read or written.`};
      return {ok: false, error: `No field of "${layer}" is labelled "${label}": nothing was read or written. A field its FIELDS show only under a condition may be hidden now.`};
    }
    if (matching.length > 1) return {ok: false, error: `${matching.length} fields of "${layer}" are labelled "${label}": nothing was read or written.`};
    const row = matching[0].closest(FIELD_ROW);
    const inputs = row ? [...row.querySelectorAll('input, textarea')].filter((el) => (el.tagName === 'TEXTAREA' || VALUE_TYPES.includes(el.type))
      && el.getAttribute('aria-hidden') !== 'true' && !el.readOnly && !el.disabled) : [];
    if (inputs.length !== 1) {
      return {ok: false, unsupported: true, error: `The field "${label}" of "${layer}" is not one text or number input (a dropdown, a checkbox, a color, an asset): nothing was read or written.`};
    }
    return {ok: true, input: inputs[0]};
  };

  // A React field keeps its own copy of the value behind the element's `value` property and takes an `input` event only
  // when the element's value differs from that copy, so the value goes in through the prototype's setter. `input` is
  // what the React and the AngularJS fields read; `focusout` is what makes the field commit it, as leaving it would.
  const typeInto = (input, text) => {
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new FocusEvent('focusout', {bubbles: true}));
  };

  // A number field shows its value grouped by the browser's locale: 1500 as "1,500".
  const ungrouped = (text) => text.replace(/[.,\s]/g, '');
  const keeps = (input, shown, written) => shown === written || (input.inputMode === 'numeric' && ungrouped(shown) === ungrouped(written));

  const readField = async (label, layer) => {
    const stop = hidden();
    if (stop) return stop;
    const selected = await selectLayer(layer);
    if (!selected.ok) return selected;
    const found = fieldInput(label, selected.name);
    if (!found.ok) return found;
    return {ok: true, layer: selected.name, label, value: found.input.value};
  };

  const setField = async (label, value, layer) => {
    const stop = hidden();
    if (stop) return stop;
    if (typeof value !== 'string' && !Number.isFinite(value)) return {ok: false, error: 'Pass the value as a string or a number.'};
    const selected = await selectLayer(layer);
    if (!selected.ok) return selected;
    const found = fieldInput(label, selected.name);
    if (!found.ok) return found;
    const {input} = found;
    const old = input.value;
    const written = String(value);
    typeInto(input, written);
    await sleep(SETTLE_MS);
    const shown = input.value;
    if (keeps(input, shown, written)) return {ok: true, layer: selected.name, label, old, value: shown};
    typeInto(input, old);
    await sleep(SETTLE_MS);
    const restored = keeps(input, input.value, old);
    return {ok: false, layer: selected.name, label, old, shown, restored,
      error: `The editor showed "${shown}" for "${written}": ${restored ? 'the old value was put back.' : 'the old value did not come back: do not Save.'}`};
  };

  // A label in a closed field group has no box to measure. Its group is opened by its own control (a Base UI accordion
  // trigger whose aria-controls names an ancestor of the label, or else the trigger of the label's own accordion item,
  // or the custom-widget-fields-group toggle), the label is measured as labels() measures a shown one, and the group is
  // closed again whatever happened. A group's open state is saved with the overlay, so a group that does not close
  // again must stop the Save. Only the measurement comes back.
  // On 2026-12-08 a closed group's trigger in the real editor had no aria-controls (the open Settings trigger had one),
  // so the closed «Spiral & rounds» and «Squares» groups were found only by their accordion item (#78). A media picker's
  // label is its field set's legend (FIELD_LABEL in se-editor-read.js, #70).
  const measureInGroup = async (target) => {
    const text = typeof target === 'string' ? target : target.text;
    const stop = hidden();
    if (stop) return {...stop, clicked: false};
    const section = settingsSection();
    const panel = section ? section.panel : [...document.querySelectorAll('.widget-form')].find((el) => el.getClientRects().length);
    const found = panel ? fieldMatches(panel, section, target) : [];
    // The status tells a label the panel does not hold yet, which the transaction asks for again, from the other stops.
    if (found.length !== 1) return {ok: false, text, status: found.length ? 'ambiguous' : 'not found', clicked: false, error: found.length ? `${found.length} field labels read "${text}".` : `No field label reads "${text}".`};
    const [label] = found;
    const control = groupControl(label, panel);
    if (!control || control.getAttribute('aria-expanded') !== 'false') {
      return {ok: false, text, clicked: false, error: `"${text}" is in no closed group whose control this script knows: measure it by hand.`};
    }
    const expanded = (value) => control.isConnected && control.getAttribute('aria-expanded') === value;
    let result = {ok: false, text, error: `The group of "${text}" did not open.`};
    let restored = false;
    try {
      control.click();
      if (await waitFor(() => expanded('true') && label.getClientRects().length > 0, 1500)) {
        const measured = JSON.parse(api.labels([target]));
        const entry = measured.labels ? measured.labels[0] : {status: 'not found'};
        result = {ok: entry.status === 'whole' && !measured.panel.overflow, text, status: entry.status, width: entry.width, room: entry.room,
          overflow: measured.panel ? measured.panel.overflow : undefined};
      }
    } finally {
      if (!expanded('false')) control.click();
      restored = Boolean(await waitFor(() => expanded('false'), 1500));
    }
    return {...result, clicked: true, restored};
  };

  // Tab lookup for Ego data and export: the Data and Fields tabs both hold
  // JSON in Monaco, so a tab's editor is never picked by language, nor among the dialog's visible editors (on 2026-12-07
  // that read the wrong one): it is the one editor inside the panel the selected tab names by `aria-controls`.
  const panelTabs = {data: ['data', 'fielddata'], fields: ['fields']};
  const tabEditor = async (kind) => {
    const box = dialog();
    if (!box) return {ok: false, error: 'No code editor is open.'};
    if (!(await waitFor(() => typeof monaco !== 'undefined' && monaco.editor, 10000))) return {ok: false, error: 'The code editor has no Monaco.'};
    const names = panelTabs[kind] || [NAV[kind]];
    const tabs = [...box.querySelectorAll('[role="tab"]')].filter((el) => names.includes(el.textContent.trim().toLowerCase()))
      .concat(names.flatMap((name) => [...box.querySelectorAll(`.md-nav-item[name="${name}" i]`)]));
    const found = [...new Set(tabs.map((el) => el.closest('.md-nav-item') || el))];
    if (found.length !== 1) return {ok: false, error: `The code editor has ${found.length} ${kind} tabs.`};
    const tab = found[0];
    const button = tab.matches('[role="tab"]') ? tab : tab.querySelector('[role="tab"]') || tab;
    press(tab);
    const selected = () => button.getAttribute('aria-selected') === 'true' || tab.classList.contains('md-active');
    if (!(await waitFor(selected, 3000))) return {ok: false, error: `The ${kind} tab was not selected.`};
    await sleep(400);
    const id = button.getAttribute('aria-controls') || tab.getAttribute('aria-controls');
    const panel = id ? document.getElementById(id) : null;
    if (!panel || !box.contains(panel) || panel.hidden) return {ok: false, error: `The ${kind} tab names no shown panel in the code editor.`};
    const editors = monaco.editor.getEditors().filter((editor) => panel.contains(editor.getContainerDomNode()));
    if (editors.length !== 1) return {ok: false, error: `The ${kind} panel holds ${editors.length} editors.`};
    return {ok: true, model: editors[0].getModel()};
  };
  // One layer's five tabs, read and closed with Done, which writes nothing back. Use the position in a checked list,
  // since several layers may have the same name. With `fresh`, a layer whose own panel never came is not read.
  const layerTabs = async ({index, names}, {fresh = false} = {}) => {
    if (hidden() || dialog()) return {ok: false};
    const rows = await listedLayers();
    if (!rows[index] || rows.length !== names.length || rows.some((row, i) => row.name !== names[i])) return {ok: false};
    const selected = await selectRow(rows[index]);
    if (!selected.ok) return selected;
    if (fresh && selected.stale) return {ok: false};
    press(openEditorButton());
    if (!(await waitFor(dialog, 3000))) return {ok: false};
    const tabs = {};
    for (const key of [...TABS, 'data']) {
      const found = await tabEditor(key);
      if (!found.ok || !found.model) return {ok: false};
      tabs[key] = found.model.getValue();
    }
    if (!(await done()).ok) return {ok: false};
    return {ok: true, tabs};
  };
  const exportLayer = async (spec) => {
    const {custom, ...read} = await layerTabs(spec);
    return read;
  };
  // The same walk for a layer an update leaves out: a hash per tab, and no text. A layer with no Open Editor button is not
  // a custom widget and has none. FIELDS that do not parse are hashed as text, so a change in them still shows.
  const hashLayer = async (spec) => {
    const read = await layerTabs(spec, {fresh: true});
    if (!read.ok) return read.custom === false ? {ok: true, custom: false} : {ok: false};
    const hashes = {};
    for (const [tab, text] of Object.entries(read.tabs)) hashes[tab] = await tabHash(tab, text) ?? await sha256(text);
    return {ok: true, custom: true, hashes};
  };
  const short16 = async (text) => (await sha256(text)).slice(0, 16);
  const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  // Only key names, counts, flags and hashes come back: no value of the DATA leaves the page. With a theme, the keys
  // whose value differs from it, the DATA keys outside it (`extra`), those not in FIELDS (`unknown`), and those in FIELDS
  // whose value is not its default (`extraNotDefault`; a FIELDS entry with no default never holds it). Keys are compared
  // parsed, never as raw text: after Done the editor fills every key the text lacks with its FIELDS default.
  const compareData = (data, theme, fields) => {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const themeDiffering = Object.keys(theme).filter((key) => !Object.hasOwn(data, key) || !same(data[key], theme[key]));
    const extra = Object.keys(data).filter((key) => !Object.hasOwn(theme, key));
    const unknown = extra.filter((key) => !Object.hasOwn(fields, key));
    const extraNotDefault = extra.filter((key) => Object.hasOwn(fields, key) && !(fields[key].has && same(data[key], fields[key].value)));
    return {themeDiffering, extra, unknown, extraNotDefault};
  };
  const readData = async (spec) => {
    const stop = hidden();
    if (stop) return stop;
    const found = await tabEditor('data');
    if (!found.ok) return found;
    const text = found.model.getValue();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    const json = plainObject(data);
    const result = {ok: true, json, keys: json ? Object.keys(data).length : null, hash: await short16(text)};
    if (!plainObject(spec?.theme)) return result;
    const fields = await tabEditor('fields');
    if (!fields.ok) return fields;
    result.fieldsHash = await tabHash('fields', fields.model.getValue());
    return json ? {...result, ...compareData(data, spec.theme, plainObject(spec.fields) ? spec.fields : {})} : result;
  };
  // Sets the Data tab's text and reads it back; anything else puts the old text back. Nothing clicks Done or Save.
  const writeData = async (text) => {
    const stop = hidden();
    if (stop) return stop;
    if (typeof text !== 'string') return {ok: false, error: 'Pass the DATA text.'};
    const found = await tabEditor('data');
    if (!found.ok) return found;
    const before = found.model.getValue();
    found.model.setValue(text);
    await sleep(300);
    if (found.model.getValue() !== text) {
      found.model.setValue(before);
      return {ok: false, error: 'The DATA did not read back as written: the old text was put back.', restored: found.model.getValue() === before};
    }
    return {ok: true, length: text.length, hash: await short16(text)};
  };
  // What an update asks of a layer's DATA when its plan changes a default (`changed`: key, and the old and new default
  // where there is one). Only key names, which default each key holds and a hash of the other keys leave the page. `rest`
  // names the keys to hash; without it they are the DATA keys in `fields`, minus those `replace` moves to the new default.
  const openedData = async () => {
    const found = await tabEditor('data');
    if (!found.ok) return found;
    let data = null;
    try { data = JSON.parse(found.model.getValue()); } catch { data = null; }
    return plainObject(data) ? {ok: true, data} : {ok: false, json: false, error: 'The DATA is not a JSON object.'};
  };
  const againstDefaults = async (data, {changed, fields = [], rest, replace = false}) => {
    const holds = (entry, name) => Object.hasOwn(entry, name) && JSON.stringify(data[entry.key]) === JSON.stringify(entry[name]);
    const stored = changed.map((entry) => {
      const is = !Object.hasOwn(data, entry.key) ? 'missing' : holds(entry, 'old') ? 'old default' : holds(entry, 'new') ? 'new default' : 'edited';
      return {key: entry.key, stored: is, action: replace && is === 'old default' && Object.hasOwn(entry, 'new') ? 'replace' : 'keep'};
    });
    const moved = stored.filter(({action}) => action === 'replace').map(({key}) => key);
    const keys = rest ?? Object.keys(data).filter((key) => fields.includes(key) && !moved.includes(key)).sort();
    return {stored, rest: {keys, hash: await sha256(JSON.stringify(keys.map((key) => (Object.hasOwn(data, key) ? [key, data[key]] : [key]))))}};
  };
  const readDefaults = async (spec) => {
    const stop = hidden();
    if (stop) return stop;
    const read = await openedData();
    return read.ok ? {ok: true, ...await againstDefaults(read.data, spec)} : read;
  };
  // Moves every key of `changed` from its old default to its new one, and no other, in the code editor already open.
  // DATA that is not as planned (`rest`: the other keys and their hash) is not written. Nothing clicks Done or Save.
  const writeDefaults = async ({changed, rest}) => {
    const stop = hidden();
    if (stop) return stop;
    const read = await openedData();
    if (!read.ok) return read;
    const now = await againstDefaults(read.data, {changed, rest: rest.keys});
    if (now.stored.some(({stored}) => stored !== 'old default') || now.rest.hash !== rest.hash) return {ok: false, error: 'The DATA is not as planned: nothing was written.'};
    for (const entry of changed) read.data[entry.key] = entry.new;
    return writeData(JSON.stringify(read.data, null, 2));
  };

  api.attach = () => out(attach());
  api.measureInGroup = async (text) => out(await measureInGroup(text));
  api.files = async () => out(await files());
  api.open = async (name) => out(await open(name));
  api.showLayers = () => out(showLayers());
  api.scan = async () => out(await scan());
  api.apply = async () => out(await apply());
  api.done = async () => out(await done());
  api.run = async (names) => out(await run(names));
  // A value holding an overlay's link for OBS answers with the key hidden: an answer stays in the session's transcript.
  const masked = (result) => out(result).replace(/\/overlay\/[0-9a-f]{24}\/[^\s"\\]+/gi, '/overlay/<id>/<key>');
  api.readField = async (label, layer) => masked(await readField(label, layer));
  api.setField = async (label, value, layer) => masked(await setField(label, value, layer));
  api.codeEditorOpen = () => out({ok: true, open: Boolean(dialog())});
  api.exportLayer = async (spec) => out(await exportLayer(spec));
  api.hashLayer = async (spec) => out(await hashLayer(spec));
  api.readData = async (spec) => out(await readData(spec));
  api.writeData = async (text) => out(await writeData(text));
  api.readDefaults = async (spec) => out(await readDefaults(spec));
  api.writeDefaults = async (spec) => out(await writeDefaults(spec));
  return out({ok: true, version: api.version, calls: ['attach()', 'await files()', 'await run([names])', 'await open(name)', 'await scan()', 'await apply()', 'await done()', 'showLayers()', 'await readField(label, layer)', 'await setField(label, value, layer)', 'await measureInGroup(text)', 'codeEditorOpen()', 'await hashLayer({index, names})', 'await readData(spec)', 'await writeData(text)', 'await readDefaults(spec)', 'await writeDefaults(spec)']});
})();
