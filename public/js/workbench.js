// ---------- Shared state ----------
// The app used to assume exactly one suite/scenario/view was ever "open." It now supports a
// virtual tab strip (any suite, scenario, or history view can be open in several tabs at once), a
// suite/folder tree (left pane, replaces the old header suite-switcher), and global (filterable)
// history. The core rendering trick carries over unchanged though: one shared, reused DOM region
// per content type (scenario editor, suite settings, history) that gets repopulated whenever the
// *active* tab changes — exactly like scenario-switching already worked before, just generalized
// to span suites and tab types instead of just scenarios within one suite.

const workbenchGrid = document.getElementById('workbench-grid');
const snippetEditorOverlay = document.getElementById('snippet-editor-overlay');
const templateEditorOverlay = document.getElementById('template-editor-overlay');
const scenarioList = document.getElementById('scenario-list');
const emptyState = document.getElementById('empty-state');

// -- Tabs --
let openTabs = []; // [{ id, type, title, suiteName?, scenarioId?, runFile? }]
let activeTabId = null;

// -- Suite tree / data cache --
let suiteList = []; // flat [{name, displayName, description, baseUrl, logFile, scenarioCount}]
let suiteDataCache = {}; // { [suiteName]: { suite, templateNames } } — full suite.json + its template names

// -- Whichever suite is currently loaded into the shared scenario/suite-detail UI (mirrors the
// active tab's suite when it has one) --
let currentSuiteName = null;
let currentSuite = null;
let templateNames = [];
let suiteHeaderRows = [];

// -- Live run results, per suite now (the tree can show multiple suites' scenarios at once) --
let resultsBySuite = {}; // { [suiteName]: { [scenarioId]: result } }
let inFlightSuiteName = null;
let inFlightScenarioId = null;

// -- Suite-detail tab's scenario list/filter --
let currentFilter = undefined;
let activeSettingsPanel = 'scenarios'; // 'scenarios' | 'settings' | 'headers' | 'templates' | 'shared' — which middle-B panel shows
let flowSelectedId = null; // clicked (not opened) scenario row — highlights its dependency chain
let scenarioHistoryCache = {}; // { [suiteName]: { [scenarioId]: historyEntry[] } } for row sparklines
let expandedFlowSteps = new Set(); // scenario ids currently showing their per-step sub-rows

// -- Scenario tab's editor state --
let selectedScenarioId = null;
let isCreatingNew = false;
let activeRequestSubTab = 'body';
let dependsOnItems = [];
let skipChecked = false;
let usingStepsMode = false;
let stepsDraft = [];
let activeStepIndex = 0;
let stepCaptureRows = [];
let activeResponseEditors = [];
let formDirty = false; // unsaved edits in the scenario form — see markFormDirty/updateSaveIndicator
// "+ Add scenario" opens a real (draft) tab now instead of bypassing the tab system entirely — the
// in-progress field values captured when navigating away from it (see snapshotActiveTabUiState),
// keyed by that tab's id so switching back restores them instead of a blank form. Single-step drafts
// only (see loadConfigForm's consumer) — a draft you'd already switched to steps mode for resets if
// you navigate away, an accepted gap given how rarely you'd do that before ever saving once.
let newScenarioDrafts = {};
let pendingNewScenarioDraft = null;

// -- History (global list -> one run's scenario table -> scenario detail popup). Shared by both
// the "history" tab's own drill-down and any standalone "historyRun" tab — only one tab is ever
// visible at a time, so there's no conflict reusing the same render target/state for whichever is
// currently active; switching tabs just re-fetches/re-renders into it. --
let historyAllRuns = [];
let historyNextCursor = null;
let historySuiteFilter = '';
let historySubView = 'runs'; // 'runs' | 'run' — only meaningful while the 'history' tab is active
let currentRunSuite = null;
let currentRunFile = null;
let currentRunData = null;
let historyOnlyFailures = false;
let historyRunFilterText = '';
let selectedHistoryScenarioId = null;
let activeHistoryEditors = [];

const bodyEditor = attachJsonEditor(document.getElementById('modal-body'));
const assertionCodeEditor = attachJsEditor(document.getElementById('modal-assertion-code'));
const snippetCodeEditor = attachJsEditor(document.getElementById('snippet-code'));
const templateEditor = attachJsonEditor(document.getElementById('template-editor-body'));

const getSharedNames = () => Object.keys(currentSuite?.sharedAssertions ?? {});
attachAssertionAutocomplete(assertionCodeEditor, getSharedNames);
attachAssertionAutocomplete(snippetCodeEditor, getSharedNames);
assertionCodeEditor.on('change', (cm, changeObj) => {
  updateSetupHint();
  updateTabCounts();
  // origin === 'setValue' is CodeMirror's own signal for a programmatic .setValue() (loading a
  // scenario, switching step tabs, restoring a draft) — only a real 'origin' (user typed/pasted/
  // deleted) should mark the form dirty, or every fresh load would show as having unsaved changes.
  if (changeObj.origin !== 'setValue') markFormDirty();
});
bodyEditor.on('change', (cm, changeObj) => {
  if (changeObj.origin !== 'setValue') markFormDirty();
});

function markFormDirty() {
  if (formDirty) return;
  formDirty = true;
  updateSaveIndicator();
}

function updateSaveIndicator() {
  document.getElementById('scenario-save').classList.toggle('has-unsaved-changes', formDirty);
}

// Delegated on the stable #config-form container (its own descendants get repopulated/rebuilt in
// place — see loadStepFormFields/renderKeyValueRows — but the container itself never does, so one
// listener attached once at load covers every field for the lifetime of the page, including ones
// added later like a freshly-added header row). 'input' catches text/textarea typing live; 'change'
// catches the method/template selects and the skip checkbox, which don't fire 'input'.
document.getElementById('config-form').addEventListener('input', markFormDirty);
document.getElementById('config-form').addEventListener('change', markFormDirty);

function setStatus(text, isError = false) {
  const runStatus = document.getElementById('run-status');
  runStatus.textContent = text;
  runStatus.style.color = isError ? 'var(--fail)' : 'var(--text-dim)';
}

function escapeHtml(str) {
  return str.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// Grows a textarea.auto-grow to fit its content (no internal scrollbar, no fixed row count) — reset
// to 'auto' first so shrinking (deleting text) is picked up too, not just growth.
function autoGrowTextarea(el) {
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}
document.querySelectorAll('textarea.auto-grow').forEach((el) => {
  el.addEventListener('input', () => autoGrowTextarea(el));
});

const EMPTY_STATE_ICON =
  '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/></svg>';

// A row/list rebuilt via innerHTML in response to a click (the common pattern throughout this file)
// places fresh DOM nodes directly under the cursor that triggered the rebuild. Chromium/WebKit
// re-run :hover hit-testing on that repaint even without a real mousemove, so the newly created
// button under the pointer can render as "hovered" despite never having been touched — that's the
// "buttons look hovered when the mouse isn't on them" bug. Disabling pointer events for the two
// frames immediately after the rebuild skips that hit-test; real hover resumes as soon as the mouse
// actually moves. Call this right after setting a container's innerHTML.
function suppressHoverFlicker(container) {
  container.style.pointerEvents = 'none';
  requestAnimationFrame(() => requestAnimationFrame(() => (container.style.pointerEvents = '')));
}

// ---------- Modal dialog (replaces native confirm()/prompt()/alert()) ----------

function openDialog({ title, message, withInput, defaultValue = '', confirmLabel = 'OK', validate }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-box">
        <h2 style="margin-top:0;">${escapeHtml(title)}</h2>
        ${message ? `<p class="hint" style="margin:4px 0 14px;">${escapeHtml(message)}</p>` : ''}
        ${withInput ? `<input type="text" class="dialog-input" />` : ''}
        <p class="dialog-error" style="display:none;"></p>
        <div class="row" style="justify-content:flex-end; margin-top:16px;">
          <button class="secondary" data-dialog-cancel>Cancel</button>
          <button data-dialog-confirm>${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const input = overlay.querySelector('.dialog-input');
    const errorEl = overlay.querySelector('.dialog-error');
    if (input) {
      input.value = defaultValue;
      input.focus();
      input.select();
    }

    function finish(result) {
      document.removeEventListener('keydown', onKeydown);
      overlay.remove();
      resolve(result);
    }

    function tryConfirm() {
      const value = withInput ? input.value.trim() : true;
      const error = withInput && validate ? validate(value) : null;
      if (error) {
        errorEl.textContent = error;
        errorEl.style.display = 'block';
        return;
      }
      finish(value);
    }

    function onKeydown(e) {
      if (e.key === 'Escape') finish(withInput ? null : false);
      else if (e.key === 'Enter' && (!withInput || document.activeElement === input)) tryConfirm();
    }

    overlay.querySelector('[data-dialog-confirm]').addEventListener('click', tryConfirm);
    overlay.querySelector('[data-dialog-cancel]').addEventListener('click', () => finish(withInput ? null : false));
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) finish(withInput ? null : false);
    });
    document.addEventListener('keydown', onKeydown);
  });
}

function confirmDialog(message, confirmLabel = 'Delete') {
  return openDialog({ title: 'Confirm', message, confirmLabel });
}

function promptDialog(label, { defaultValue = '', confirmLabel = 'Create', validate } = {}) {
  return openDialog({ title: label, withInput: true, defaultValue, confirmLabel, validate });
}

async function persist() {
  await api.saveSuite(currentSuiteName, currentSuite);
  const cached = suiteDataCache[currentSuiteName];
  if (cached) cached.suite = currentSuite;
}

// ---------- Suite data cache ----------
// Suites are no longer "the one active suite" — the tree can have several expanded at once, and
// several tabs (scenario/suiteDetail) can each need a different suite's data loaded. Fetch once,
// reuse; refreshed whenever that suite is saved (persist() above) or explicitly reloaded.

async function ensureSuiteLoaded(name) {
  if (suiteDataCache[name]) return suiteDataCache[name];
  const [suite, templates] = await Promise.all([api.getSuite(name), api.getTemplates(name)]);
  const entry = { suite, templateNames: templates };
  suiteDataCache[name] = entry;
  return entry;
}

// Points the shared scenario/suite-detail UI at `name`'s data. Call before rendering either.
async function useSuite(name) {
  const entry = await ensureSuiteLoaded(name);
  currentSuiteName = name;
  currentSuite = entry.suite;
  templateNames = entry.templateNames;
}

async function refreshSuiteList() {
  suiteList = await api.getSuites();
}

// ---------- Per-tab UI state cache — refreshing or reopening a tab doesn't lose your place ----------
// Keyed by tab id, sessionStorage-backed so it survives a real page refresh. Snapshotted whenever
// the active tab changes away from a scenario/suiteDetail tab, restored when landing back on one.

const TAB_UI_STATE_KEY = 'autotest.tabUiState';
const OPEN_TABS_KEY = 'autotest.openTabs';

function loadJsonFromSession(key, fallback) {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}

const tabUiState = loadJsonFromSession(TAB_UI_STATE_KEY, {});

function saveTabUiState(tabId, partial) {
  if (!tabId) return;
  tabUiState[tabId] = { ...tabUiState[tabId], ...partial };
  sessionStorage.setItem(TAB_UI_STATE_KEY, JSON.stringify(tabUiState));
}

function persistOpenTabs() {
  sessionStorage.setItem(
    OPEN_TABS_KEY,
    JSON.stringify(openTabs.map(({ id, type, title, suiteName, scenarioId, runFile }) => ({
      id,
      type,
      title,
      suiteName,
      scenarioId,
      runFile,
    })))
  );
}

// results are also cached per suite here so a refresh doesn't reset every status dot back to
// pending just because no explicit "save" happened.
function snapshotResultsCache() {
  sessionStorage.setItem('autotest.resultsBySuite', JSON.stringify(resultsBySuite));
}

resultsBySuite = loadJsonFromSession('autotest.resultsBySuite', {});

// ---------- URL-based navigation — the active tab only; full tab list lives in sessionStorage ----------

function tabUrlParams(tab) {
  const params = new URLSearchParams();
  if (!tab) return params;
  params.set('tab', tab.type);
  if (tab.suiteName) params.set('suite', tab.suiteName);
  if (tab.scenarioId) params.set('scenario', tab.scenarioId);
  if (tab.runFile) params.set('run', tab.runFile);
  return params;
}

function syncUrl(push) {
  const activeTab = openTabs.find((t) => t.id === activeTabId);
  const qs = tabUrlParams(activeTab).toString();
  const url = `${location.pathname}${qs ? `?${qs}` : ''}`;
  if (url === location.pathname + location.search) return;
  history[push ? 'pushState' : 'replaceState']({ app: true }, '', url);
}

function tabDescriptorFromUrl() {
  const params = new URLSearchParams(location.search);
  const type = params.get('tab');
  const suiteName = params.get('suite');
  const scenarioId = params.get('scenario');
  const runFile = params.get('run');
  if (type === 'scenario' && suiteName && scenarioId) return { type: 'scenario', suiteName, scenarioId };
  if (type === 'suiteDetail' && suiteName) return { type: 'suiteDetail', suiteName };
  if (type === 'historyRun' && suiteName && runFile) return { type: 'historyRun', suiteName, runFile };
  if (type === 'history') return { type: 'history' };
  return null;
}

// expandedTreeNodes (which suite/folder nodes are expanded) is sessionStorage-backed and survives a
// plain page reload — so a suite that was expanded before reloading renders immediately with
// treeNodeHtml's "Loading…" placeholder (suiteDataCache always starts empty on a fresh load), same
// as a brand-new manual expand. Unlike a manual expand though (see toggleTreeNode), nothing was ever
// going to fetch that suite's data and re-render — the fetch only happened as part of the click
// handler. Fire it here for every already-expanded suite so "Loading…" actually resolves instead of
// sitting there forever. Not awaited: the tree updates itself in place once each suite loads, no
// need to hold up the rest of restoreFromUrl for it.
function loadExpandedSuiteNodes() {
  const suiteNames = new Set(suiteList.map((s) => s.name));
  const toLoad = [...expandedTreeNodes].filter((path) => suiteNames.has(path) && !suiteDataCache[path]);
  if (toLoad.length === 0) return;
  Promise.all(toLoad.map((name) => ensureSuiteLoaded(name).catch(() => {}))).then(renderTree);
}

// Reconstructs tab list + active tab from sessionStorage/URL. Used for the initial page load and
// for popstate (back/forward) — same logic either way.
async function restoreFromUrl() {
  await refreshSuiteList();
  renderTree();
  loadExpandedSuiteNodes();

  const savedTabs = loadJsonFromSession(OPEN_TABS_KEY, []);
  openTabs = savedTabs.map((t) => ({ ...t, title: t.title ?? tabTitle(t) }));

  const urlDescriptor = tabDescriptorFromUrl();
  if (urlDescriptor) {
    await openItem(urlDescriptor, { newTab: false, fromUrl: true });
  } else if (openTabs.length > 0) {
    await activateTab(openTabs[0].id, { fromUrl: true });
  } else {
    renderTabStrip();
    showActiveTabContent();
  }
  syncUrl(false);
}

window.addEventListener('popstate', () => {
  restoreFromUrl();
});

// ---------- Right-pane collapse ----------

document.getElementById('toggle-right-pane').addEventListener('click', () => {
  workbenchGrid.classList.toggle('right-collapsed');
});

// ---------- Draggable pane dividers ----------
// Each .pane-resizer strip drags one CSS custom property (read by the grid-template-columns of
// .workbench-grid or .suite-detail-split — see autotest.css), persisted across the session so a
// dragged width survives a page refresh. `grow: 'right'` means dragging the handle right increases
// that width (panes anchored on their left edge); the side pane is anchored on its right edge, so
// dragging its handle right shrinks it instead.
const PANE_RESIZE_CONFIG = {
  tree: { cssVar: '--tree-pane-width', min: 200, max: 480, default: 280, grow: 'right' },
  side: { cssVar: '--side-pane-width', min: 240, max: 480, default: 320, grow: 'left' },
  // Middle A is just page-nav + a couple of quick actions now (the scenario table itself lives in
  // middle B) — it doesn't need much room, and only a small range of adjustment, not the wide/very
  // resizable treatment that made sense when it held the table.
  flow: { cssVar: '--flow-pane-width', min: 180, max: 320, default: 240, grow: 'right' },
};
const PANE_WIDTHS_KEY = 'autotest.paneWidths';
const paneWidths = loadJsonFromSession(PANE_WIDTHS_KEY, {});

function applyPaneWidth(name) {
  const cfg = PANE_RESIZE_CONFIG[name];
  document.documentElement.style.setProperty(cfg.cssVar, `${paneWidths[name] ?? cfg.default}px`);
}
Object.keys(PANE_RESIZE_CONFIG).forEach(applyPaneWidth);

document.querySelectorAll('.pane-resizer').forEach((handle) => {
  const cfg = PANE_RESIZE_CONFIG[handle.dataset.resize];
  if (!cfg) return;

  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cfg.cssVar));
    handle.classList.add('resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    function onMove(moveEvent) {
      const delta = moveEvent.clientX - startX;
      const signedDelta = cfg.grow === 'right' ? delta : -delta;
      const newWidth = Math.min(cfg.max, Math.max(cfg.min, startWidth + signedDelta));
      document.documentElement.style.setProperty(cfg.cssVar, `${newWidth}px`);
    }
    function onUp() {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      handle.classList.remove('resizing');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      paneWidths[handle.dataset.resize] = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cfg.cssVar));
      sessionStorage.setItem(PANE_WIDTHS_KEY, JSON.stringify(paneWidths));
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Double-click to reset that one divider back to its default width.
  handle.addEventListener('dblclick', () => {
    document.documentElement.style.setProperty(cfg.cssVar, `${cfg.default}px`);
    delete paneWidths[handle.dataset.resize];
    sessionStorage.setItem(PANE_WIDTHS_KEY, JSON.stringify(paneWidths));
  });
});

// ---------- Minimal dot-path engine (mirrors lib/templateEngine.js — see local-docs/PLAN.md §5.3) ----------
// Duplicated rather than imported: public/js is plain <script> (no bundler), lib/ is server-only.

const PATH_SEGMENT = /^([^[]+)(\[(\d+)\])?$/;

function parseSegment(segment) {
  const match = segment.match(PATH_SEGMENT);
  return { key: match[1], index: match[3] !== undefined ? Number(match[3]) : undefined };
}

function setPath(target, dotPath, value) {
  const segments = dotPath.split('.').map(parseSegment);
  let cursor = target;
  segments.forEach(({ key, index }, i) => {
    const isLast = i === segments.length - 1;
    if (index === undefined) {
      if (isLast) cursor[key] = value;
      else {
        if (typeof cursor[key] !== 'object' || cursor[key] === null) cursor[key] = {};
        cursor = cursor[key];
      }
      return;
    }
    if (!Array.isArray(cursor[key])) cursor[key] = [];
    if (isLast) cursor[key][index] = value;
    else {
      if (typeof cursor[key][index] !== 'object' || cursor[key][index] === null) cursor[key][index] = {};
      cursor = cursor[key][index];
    }
  });
}

function applyOverrides(template, overrides = {}) {
  const result = structuredClone(template);
  for (const [dotPath, value] of Object.entries(overrides)) setPath(result, dotPath, value);
  return result;
}

function isPlainObj(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function diffToOverrides(base, edited) {
  const result = {};
  function walk(baseVal, editedVal, prefix) {
    if (isPlainObj(baseVal) && isPlainObj(editedVal)) {
      for (const key of Object.keys(editedVal)) walk(baseVal[key], editedVal[key], prefix ? `${prefix}.${key}` : key);
      return;
    }
    if (Array.isArray(baseVal) && Array.isArray(editedVal)) {
      editedVal.forEach((item, i) => walk(baseVal[i], item, `${prefix}[${i}]`));
      return;
    }
    if (JSON.stringify(baseVal) !== JSON.stringify(editedVal)) result[prefix] = editedVal;
  }
  walk(base, edited, '');
  return result;
}

// ---------- glob filter ----------

function escapeRegExp(value) {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function globMatch(pattern, value) {
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`);
  return regex.test(value);
}

function parseFilter(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const patterns = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
  return patterns.length === 1 ? patterns[0] : patterns;
}

function matchesFilter(id, filter) {
  if (!filter) return true;
  const patterns = Array.isArray(filter) ? filter : [filter];
  return patterns.some((p) => globMatch(p, id));
}

// ---------- key/value row widgets (headers) ----------

function headersToRows(headers = {}) {
  return Object.entries(headers).map(([key, value]) => ({ key, value }));
}

function rowsToHeaders(rows) {
  const result = {};
  for (const row of rows) if (row.key.trim()) result[row.key.trim()] = row.value;
  return result;
}

function renderKeyValueRows(container, rows, { keyPlaceholder, valuePlaceholder, onChange }) {
  container.innerHTML = rows
    .map(
      (row, i) => `
      <div class="row kv-row" data-row="${i}">
        <input type="text" class="kv-key" placeholder="${keyPlaceholder}" value="${escapeHtml(row.key).replace(/"/g, '&quot;')}" />
        <input type="text" class="kv-value" placeholder="${valuePlaceholder}" value="${escapeHtml(row.value).replace(/"/g, '&quot;')}" />
        <button class="icon-button danger" data-remove-row="${i}" title="Remove">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>`
    )
    .join('');
  suppressHoverFlicker(container);
  container.querySelectorAll('[data-row]').forEach((rowEl, i) => {
    rowEl.querySelector('.kv-key').addEventListener('input', (e) => {
      rows[i].key = e.target.value;
      onChange?.();
    });
    rowEl.querySelector('.kv-value').addEventListener('input', (e) => (rows[i].value = e.target.value));
  });
  container.querySelectorAll('[data-remove-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      rows.splice(Number(btn.dataset.removeRow), 1);
      renderKeyValueRows(container, rows, { keyPlaceholder, valuePlaceholder, onChange });
      onChange?.();
    });
  });
  onChange?.();
}

// ============================================================================
// Tab system: one function (openItem) handles every "click to open" anywhere.
// ============================================================================

function tabId(descriptor) {
  switch (descriptor.type) {
    case 'scenario':
      return `scenario:${descriptor.suiteName}:${descriptor.scenarioId}`;
    case 'newScenario':
      return `newScenario:${descriptor.suiteName}`;
    case 'suiteDetail':
      return `suiteDetail:${descriptor.suiteName}`;
    case 'historyRun':
      return `historyRun:${descriptor.suiteName}:${descriptor.runFile}`;
    case 'history':
      return 'history';
    default:
      throw new Error(`unknown tab type: ${descriptor.type}`);
  }
}

function tabTitle(descriptor) {
  switch (descriptor.type) {
    case 'scenario':
      return descriptor.scenarioId;
    case 'newScenario':
      return 'New scenario';
    case 'suiteDetail':
      return descriptor.suiteName.split('/').pop();
    case 'historyRun':
      return `${descriptor.suiteName.split('/').pop()} run`;
    case 'history':
      return 'History';
    default:
      return '';
  }
}

// The one entry point for "the user clicked something openable" — tree rows, scenario list rows,
// history rows, dependsOn chips, everywhere. `newTab` is `event.metaKey || event.ctrlKey`, computed
// once at the click site (covers Mac Cmd and Windows/Linux Ctrl with a single check).
//
//  - Already open somewhere: newTab=false activates it; newTab=true leaves things as they are (it's
//    already open, nothing more to do — no genuine duplicate tabs for the same content).
//  - Not open, newTab=false: replaces the *active* tab's slot in place (same position in the strip)
//    — "open in current tab," like following a link.
//  - Not open, newTab=true: pushed onto the strip *without* becoming active — matches a real
//    browser's Cmd/Ctrl-click (opens in the background).
async function openItem(descriptor, { newTab = false, fromUrl = false } = {}) {
  const id = tabId(descriptor);
  const existing = openTabs.find((t) => t.id === id);

  if (existing) {
    if (!newTab) await activateTab(id, { fromUrl });
    return;
  }

  const tab = { id, type: descriptor.type, title: tabTitle(descriptor), ...descriptor };

  if (newTab) {
    openTabs.push(tab);
    persistOpenTabs();
    renderTabStrip();
    return;
  }

  const activeIndex = openTabs.findIndex((t) => t.id === activeTabId);
  if (activeIndex >= 0) {
    // Overwriting the active tab's own slot ("open in current tab," not a real tab switch) means
    // activateTab's usual `openTabs.find(t => t.id === activeTabId)` lookup would find nothing once
    // this array write lands (the id it's searching for no longer exists in the array) — snapshot
    // the outgoing tab's state here first, or e.g. a draft-scenario tab replaced this way (the
    // common case — clicking any other scenario without Cmd/Ctrl) would silently lose its state
    // with no snapshot ever taken.
    snapshotActiveTabUiState(openTabs[activeIndex]);
    openTabs[activeIndex] = tab;
  } else {
    openTabs.push(tab);
  }
  persistOpenTabs();
  await activateTab(tab.id, { fromUrl });
}

async function activateTab(id, { fromUrl = false } = {}) {
  const previous = openTabs.find((t) => t.id === activeTabId);
  if (previous) snapshotActiveTabUiState(previous);

  activeTabId = id;
  renderTabStrip();

  const tab = openTabs.find((t) => t.id === id);
  if (tab) await loadTabContent(tab);
  showActiveTabContent();

  if (!fromUrl) syncUrl(true);
}

// Persists whatever's specific to leaving this tab (scenario sub-tab, suite-detail filter) so
// coming back to it later in the session restores it, same idea as the previous session's
// suiteUiState but keyed per-tab instead of per-suite.
function snapshotActiveTabUiState(tab) {
  if (tab.type === 'scenario') {
    saveTabUiState(tab.id, { activeRequestSubTab });
  } else if (tab.type === 'newScenario') {
    saveTabUiState(tab.id, { activeRequestSubTab });
    if (!usingStepsMode) snapshotNewScenarioDraft(tab.id);
  } else if (tab.type === 'suiteDetail') {
    saveTabUiState(tab.id, { filterText: document.getElementById('filter-input').value, activeSettingsPanel });
  }
}

function closeTab(id) {
  const index = openTabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  const wasActive = id === activeTabId;
  openTabs.splice(index, 1);
  delete tabUiState[id];
  delete newScenarioDrafts[id];
  sessionStorage.setItem(TAB_UI_STATE_KEY, JSON.stringify(tabUiState));
  persistOpenTabs();

  if (!wasActive) {
    renderTabStrip();
    return;
  }
  // Prefer the tab to the left; fall back to whatever's now at that index (the one that was to
  // the right); replaceState (not push) — closing a tab isn't a "back"-able navigation.
  const nextIndex = Math.max(0, index - 1);
  const next = openTabs[nextIndex] ?? openTabs[index];
  if (next) activateTab(next.id, { fromUrl: true }).then(() => syncUrl(false));
  else {
    activeTabId = null;
    renderTabStrip();
    showActiveTabContent();
    syncUrl(false);
  }
}

function renderTabStrip() {
  const strip = document.getElementById('tab-strip');
  strip.innerHTML = openTabs
    .map(
      (t) => `
      <div class="tab-strip-item${t.id === activeTabId ? ' active' : ''}" data-tab-id="${escapeHtml(t.id)}">
        <span class="tab-strip-label">${escapeHtml(t.title)}</span>
        <button class="tab-strip-close" data-close-tab="${escapeHtml(t.id)}" title="Close">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>`
    )
    .join('');
  strip.querySelectorAll('[data-tab-id]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-close-tab]')) return;
      activateTab(el.dataset.tabId);
    });
  });
  strip.querySelectorAll('[data-close-tab]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTab(btn.dataset.closeTab);
    });
  });
}

function showActiveTabContent() {
  const tab = openTabs.find((t) => t.id === activeTabId);
  const type = tab?.type ?? null;
  document.getElementById('empty-tab-state').style.display = type ? 'none' : 'flex';
  // 'flex'/'block' (not fighting each view's own internal layout) so each tab's own flex-column
  // sizing (independent scroll regions, see autotest.css) keeps working when it becomes visible.
  document.getElementById('scenario-tab-view').style.display = type === 'scenario' || type === 'newScenario' ? 'flex' : 'none';
  document.getElementById('suite-detail-tab-view').style.display = type === 'suiteDetail' ? 'flex' : 'none';
  // Re-applies now that the tab container itself is actually visible — matters when 'settings' is
  // already the restored active page on load (see renderSettingsPanelVisibility's auto-grow note).
  if (type === 'suiteDetail') renderSettingsPanelVisibility();
  // 'history' and 'historyRun' are two different TAB types sharing the exact same DOM region (the
  // "run detail" level of it, for historyRun) — see loadTabContent below.
  document.getElementById('history-tab-view').style.display = type === 'history' || type === 'historyRun' ? 'flex' : 'none';

  // scenario-history-panel is only ever populated by a *scenario* tab's own renderDetail() — it's
  // never re-rendered (let alone hidden) just because the active tab changed, so without this it
  // stays visibly showing the previously-open scenario's history while looking at an unrelated
  // suite/history tab (see also the right-pane force-collapse below, which was masking this same
  // stale-state bug rather than fixing it).
  if (type !== 'scenario') document.getElementById('scenario-history-panel').style.display = 'none';

  // The right pane only ever has something to show on the scenario tab (live run / scenario
  // history) — on the suite-detail tab neither applies, so it's just dead space. Force it collapsed
  // there for now (full pane-3 rework is a separate, later task), and hide the manual toggle button
  // too — there's nothing behind it to unhide while on this tab.
  const toggleButton = document.getElementById('toggle-right-pane');
  if (type === 'suiteDetail') {
    workbenchGrid.classList.add('right-collapsed');
    toggleButton.style.display = 'none';
  } else {
    workbenchGrid.classList.remove('right-collapsed');
    toggleButton.style.display = '';
  }
}

async function loadTabContent(tab) {
  if (tab.type === 'scenario') {
    await useSuite(tab.suiteName);
    selectedScenarioId = tab.scenarioId;
    isCreatingNew = false;
    activeRequestSubTab = tabUiState[tab.id]?.activeRequestSubTab ?? 'body';
    renderDetail();
    expandTreeToSuite(tab.suiteName);
    renderTree();
  } else if (tab.type === 'newScenario') {
    await useSuite(tab.suiteName);
    selectedScenarioId = null;
    isCreatingNew = true;
    activeRequestSubTab = tabUiState[tab.id]?.activeRequestSubTab ?? 'body';
    pendingNewScenarioDraft = newScenarioDrafts[tab.id] ?? null;
    renderDetail();
  } else if (tab.type === 'suiteDetail') {
    await useSuite(tab.suiteName);
    const restoredFilter = tabUiState[tab.id]?.filterText ?? '';
    document.getElementById('filter-input').value = restoredFilter;
    currentFilter = parseFilter(restoredFilter);
    activeSettingsPanel = tabUiState[tab.id]?.activeSettingsPanel ?? 'scenarios';
    flowSelectedId = null;
    expandedFlowSteps = new Set();
    renderSuiteDetailTab();
  } else if (tab.type === 'history') {
    await loadGlobalHistory();
  } else if (tab.type === 'historyRun') {
    // A standalone deep link to one specific run — reuses the main History tab's own run-detail
    // level (table + filter/only-failures + scenario detail slide-out) rather than a separate,
    // simpler implementation, so both ways of getting to "one run's detail" look and behave
    // identically. This tab has no runs *list* of its own, so "← Back to runs" (see its click
    // handler below) navigates to the main History tab instead of resetting in place.
    await openRunDetail(tab.suiteName, tab.runFile);
  }
}

// ---------- Left pane: suite/folder tree ----------

const EXPANDED_NODES_KEY = 'autotest.expandedTreeNodes';
const expandedTreeNodes = new Set(loadJsonFromSession(EXPANDED_NODES_KEY, []));

function saveExpandedTreeNodes() {
  sessionStorage.setItem(EXPANDED_NODES_KEY, JSON.stringify([...expandedTreeNodes]));
}

// Expands every ancestor folder AND the suite node itself, so a scenario opened from anywhere other
// than the tree (suite-detail's own list, a history row, a URL deep link, …) is actually visible —
// not just correctly classed `.selected` once it is. Caller still needs to call renderTree() after.
function expandTreeToSuite(suiteName) {
  const parts = suiteName.split('/');
  let pathSoFar = '';
  for (const part of parts) {
    pathSoFar = pathSoFar ? `${pathSoFar}/${part}` : part;
    expandedTreeNodes.add(pathSoFar);
  }
  saveExpandedTreeNodes();
}

function buildSuiteTree(suites) {
  const root = { children: new Map() };
  for (const s of suites) {
    const parts = s.name.split('/');
    let cursor = root;
    let pathSoFar = '';
    parts.forEach((part, i) => {
      pathSoFar = pathSoFar ? `${pathSoFar}/${part}` : part;
      const isLast = i === parts.length - 1;
      if (!cursor.children.has(part)) {
        cursor.children.set(
          part,
          isLast
            ? { type: 'suite', name: part, path: pathSoFar, suite: s }
            : { type: 'folder', name: part, path: pathSoFar, children: new Map() }
        );
      }
      cursor = cursor.children.get(part);
    });
  }
  return root;
}

function scenarioStatus(suiteName, id) {
  if (suiteName === inFlightSuiteName && id === inFlightScenarioId) return 'running';
  return resultsBySuite[suiteName]?.[id]?.status ?? 'pending';
}

function scenarioTreeRowHtml(suiteName, scenario, depth) {
  const status = scenarioStatus(suiteName, scenario.id);
  const selected = tabId({ type: 'scenario', suiteName, scenarioId: scenario.id }) === activeTabId ? ' selected' : '';
  return `
    <li>
      <div class="tree-row scenario-row${selected}" style="padding-left:${depth * 16 + 20}px;" data-open-scenario="${escapeHtml(scenario.id)}" data-suite="${escapeHtml(suiteName)}">
        <span class="status-dot ${status}"></span>
        <span class="scenario-id">${escapeHtml(scenario.id)}</span>
        <span class="scenario-desc">${escapeHtml(scenario.description ?? '')}</span>
      </div>
    </li>`;
}

function treeNodeHtml(node, depth) {
  const indent = depth * 16;
  if (node.type === 'folder') {
    const expanded = expandedTreeNodes.has(node.path);
    const children = Array.from(node.children.values()).sort(treeSort);
    return `
      <li>
        <div class="tree-row tree-row-folder" style="padding-left:${indent}px;" data-toggle="${escapeHtml(node.path)}">
          <span class="tree-chevron${expanded ? ' expanded' : ''}">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </span>
          <span class="tree-folder-icon">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>
          </span>
          <span class="tree-label">${escapeHtml(node.name)}</span>
        </div>
        ${expanded ? `<ul>${children.map((c) => treeNodeHtml(c, depth + 1)).join('')}</ul>` : ''}
      </li>`;
  }

  // Suite node — chevron toggles expand (peek at scenarios); the rest of the row opens its details
  // tab. Deliberately separate targets (see local-docs plan): conflating them means every "let me
  // just peek at what's in here" click also opens a tab.
  const expanded = expandedTreeNodes.has(node.path);
  const cached = suiteDataCache[node.path];
  const selected = tabId({ type: 'suiteDetail', suiteName: node.path }) === activeTabId ? ' selected' : '';
  let childrenHtml = '';
  if (expanded) {
    if (cached) {
      childrenHtml = `<ul>${cached.suite.scenarios.map((sc) => scenarioTreeRowHtml(node.path, sc, depth + 1)).join('')}</ul>`;
    } else {
      childrenHtml = `<ul><li class="tree-loading" style="padding-left:${indent + 20}px;">Loading…</li></ul>`;
    }
  }
  return `
    <li>
      <div class="tree-row tree-row-suite${selected}" style="padding-left:${indent}px;" data-open-suite="${escapeHtml(node.path)}">
        <span class="tree-chevron${expanded ? ' expanded' : ''}" data-toggle="${escapeHtml(node.path)}">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
        </span>
        <span class="tree-suite-icon">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16"/></svg>
        </span>
        <span class="tree-label">${escapeHtml(node.suite.displayName ?? node.name)}</span>
        <span class="mini-badge">${node.suite.scenarioCount}</span>
      </div>
      ${childrenHtml}
    </li>`;
}

function treeSort(a, b) {
  // Folders before suites, alphabetical within each group — predictable, and keeps organizational
  // structure visually grouped rather than interleaved with leaf suites.
  if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

function renderTree() {
  const treeEl = document.getElementById('suite-tree');
  const emptyEl = document.getElementById('tree-empty-state');
  if (suiteList.length === 0) {
    treeEl.innerHTML = '';
    emptyEl.style.display = 'flex';
    return;
  }
  emptyEl.style.display = 'none';
  const root = buildSuiteTree(suiteList);
  const children = Array.from(root.children.values()).sort(treeSort);
  treeEl.innerHTML = children.map((c) => treeNodeHtml(c, 0)).join('');

  treeEl.querySelectorAll('[data-toggle]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleTreeNode(el.dataset.toggle);
    });
  });
  treeEl.querySelectorAll('[data-open-suite]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-toggle]')) return;
      openItem({ type: 'suiteDetail', suiteName: row.dataset.openSuite }, { newTab: e.metaKey || e.ctrlKey });
    });
  });
  treeEl.querySelectorAll('[data-open-scenario]').forEach((row) => {
    row.addEventListener('click', (e) => {
      openItem(
        { type: 'scenario', suiteName: row.dataset.suite, scenarioId: row.dataset.openScenario },
        { newTab: e.metaKey || e.ctrlKey }
      );
    });
  });
}

async function toggleTreeNode(path) {
  if (expandedTreeNodes.has(path)) {
    expandedTreeNodes.delete(path);
    saveExpandedTreeNodes();
    renderTree();
    return;
  }
  expandedTreeNodes.add(path);
  saveExpandedTreeNodes();
  renderTree(); // shows "Loading…" for a suite node whose scenarios aren't cached yet
  const isSuite = suiteList.some((s) => s.name === path);
  if (isSuite && !suiteDataCache[path]) await ensureSuiteLoaded(path);
  renderTree();
}

document.getElementById('history-nav-button').addEventListener('click', (e) => {
  openItem({ type: 'history' }, { newTab: e.metaKey || e.ctrlKey });
});

document.getElementById('new-suite-button').addEventListener('click', async () => {
  const name = await promptDialog('Suite path (letters/numbers/dash/underscore, "/" for folders, e.g. team/checkout/my-suite):', {
    validate: (value) => {
      if (!value) return 'Name is required.';
      if (!/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(value)) {
        return 'Only letters, numbers, dashes, underscores, and "/" for folders are allowed.';
      }
      if (suiteList.some((s) => s.name === value)) return `"${value}" already exists.`;
      return null;
    },
  });
  if (!name) return;
  const suite = {
    name: name.split('/').pop(),
    description: '',
    baseUrl: 'http://localhost:5000',
    logFile: '/tmp/console-output.log',
    defaultTimeoutMs: 5000,
    headers: {},
    sharedAssertions: {},
    scenarios: [],
  };
  try {
    await api.saveSuite(name, suite);
    await refreshSuiteList();
    // Auto-expand every ancestor folder so the new suite is immediately visible.
    const parts = name.split('/');
    let pathSoFar = '';
    for (const part of parts.slice(0, -1)) {
      pathSoFar = pathSoFar ? `${pathSoFar}/${part}` : part;
      expandedTreeNodes.add(pathSoFar);
    }
    saveExpandedTreeNodes();
    renderTree();
    await openItem({ type: 'suiteDetail', suiteName: name }, { newTab: false });
    setStatus(`Created suite "${name}".`);
  } catch (err) {
    const detail = err.body?.errors ? err.body.errors.join('; ') : err.message;
    setStatus(`Failed to create suite: ${detail}`, true);
  }
});

// ---------- Suite-detail tab: settings + shared assertions + scenario list/filter/Run ----------

function renderSuiteDetailTab() {
  const title = currentSuite.name || currentSuiteName.split('/').pop();
  document.getElementById('suite-detail-title').textContent = title;
  // The path subtitle only adds information when it actually differs from the title above it (a
  // nested suite's folder path, or a display name that's been edited away from the folder name) —
  // showing the identical string twice was just noise.
  const pathEl = document.getElementById('suite-detail-path');
  pathEl.textContent = currentSuiteName;
  pathEl.style.display = currentSuiteName === title ? 'none' : '';

  document.getElementById('setting-name').value = currentSuite.name ?? '';
  document.getElementById('setting-description').value = currentSuite.description ?? '';
  autoGrowTextarea(document.getElementById('setting-description'));
  document.getElementById('setting-baseurl').value = currentSuite.baseUrl ?? '';
  document.getElementById('setting-logfile').value = currentSuite.logFile ?? '';
  document.getElementById('setting-timeout').value = currentSuite.defaultTimeoutMs ?? '';

  suiteHeaderRows = headersToRows(currentSuite.headers);
  renderKeyValueRows(document.getElementById('setting-headers'), suiteHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
  });

  renderTemplatesList();
  renderSharedAssertions();
  renderScenarioList();
  renderSettingsPanelVisibility();
  renderSuiteRecentHistory();
}

// ---------- Middle-A: recent suite history (pinned to the bottom of the pane) ----------

function recentHistoryRowHtml(suiteName, run) {
  const counts = run.counts ?? {};
  return `
    <li data-suite="${escapeHtml(suiteName)}" data-file="${escapeHtml(run.fileName)}" title="Open this run">
      <span class="recent-history-counts">
        <span class="count-pass">${counts.pass ?? 0}</span>/<span class="count-fail">${counts.fail ?? 0}</span>/<span class="count-error">${counts.error ?? 0}</span>
      </span>
      <span class="recent-history-time">${formatRunTimestamp(run.startedAt)}</span>
    </li>`;
}

async function renderSuiteRecentHistory() {
  const suiteName = currentSuiteName;
  const listEl = document.getElementById('suite-recent-history-list');
  const emptyEl = document.getElementById('suite-recent-history-empty');
  const { entries } = await api.getHistory({ suite: suiteName, limit: 5 });
  if (currentSuiteName !== suiteName) return; // suite changed while this was in flight

  if (entries.length === 0) {
    listEl.innerHTML = '';
    emptyEl.style.display = 'block';
    return;
  }
  emptyEl.style.display = 'none';
  listEl.innerHTML = entries.map((run) => recentHistoryRowHtml(suiteName, run)).join('');
  listEl.querySelectorAll('[data-file]').forEach((row) => {
    row.addEventListener('click', (e) => {
      openItem(
        { type: 'historyRun', suiteName: row.dataset.suite, runFile: row.dataset.file },
        { newTab: e.metaKey || e.ctrlKey }
      );
    });
  });
}

document.getElementById('suite-recent-history-view-all').addEventListener('click', (e) => {
  historySuiteFilter = currentSuiteName;
  openItem({ type: 'history' }, { newTab: e.metaKey || e.ctrlKey });
});

// ---------- Middle-A page nav: which single middle-B panel is visible ----------

function renderSettingsPanelVisibility() {
  document.querySelectorAll('#suite-page-nav .page-nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsPanel === activeSettingsPanel);
  });
  document.querySelectorAll('.suite-detail-settings-col .panel').forEach((panel) => {
    panel.style.display = panel.dataset.settingsPanel === activeSettingsPanel ? 'block' : 'none';
  });
  // A hidden (display:none) element always measures scrollHeight 0, so an auto-grow textarea sized
  // while its panel (or an ancestor, e.g. the whole tab before showActiveTabContent runs) was hidden
  // ends up stuck at 0 — recompute now that the settings panel is actually the one on screen.
  if (activeSettingsPanel === 'settings') autoGrowTextarea(document.getElementById('setting-description'));
}

document.getElementById('suite-page-nav').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-settings-panel]');
  if (!btn) return;
  activeSettingsPanel = btn.dataset.settingsPanel;
  renderSettingsPanelVisibility();
});

// ---------- Templates (suite-scoped, real files under templates/ — not part of currentSuite) ----------

let editingTemplateName = null;

function renderTemplatesList() {
  const container = document.getElementById('templates-list');
  if (templateNames.length === 0) {
    container.innerHTML = '<p class="hint" style="margin:4px 0;">None yet.</p>';
    return;
  }
  container.innerHTML = templateNames
    .map(
      (name) => `
      <div class="row setting-list-row" data-template="${escapeHtml(name)}">
        <span class="tag">${escapeHtml(name)}</span>
        <div class="row">
          <button class="secondary" data-edit-template="${escapeHtml(name)}">Edit</button>
          <button class="danger" data-delete-template="${escapeHtml(name)}">Delete</button>
        </div>
      </div>`
    )
    .join('');
  suppressHoverFlicker(container);
  container.querySelectorAll('[data-edit-template]').forEach((btn) => {
    btn.addEventListener('click', () => openTemplateEditor(btn.dataset.editTemplate));
  });
  container.querySelectorAll('[data-delete-template]').forEach((btn) => {
    btn.addEventListener('click', () => deleteTemplate(btn.dataset.deleteTemplate));
  });
}

async function openTemplateEditor(name) {
  const errorEl = document.getElementById('template-error');
  errorEl.textContent = '';
  let content;
  try {
    content = await api.getTemplate(currentSuiteName, name);
  } catch (err) {
    setStatus(`Failed to load template "${name}": ${err.message}`, true);
    return;
  }
  editingTemplateName = name;
  document.getElementById('template-name-input').value = name.replace(/\.json$/, '');
  templateEditor.setValue(JSON.stringify(content, null, 2));
  templateEditorOverlay.style.display = 'flex';
  templateEditor.refresh();
  templateEditor.focus();
}

function closeTemplateEditor() {
  editingTemplateName = null;
  templateEditorOverlay.style.display = 'none';
}

document.getElementById('template-cancel').addEventListener('click', closeTemplateEditor);

document.getElementById('template-save').addEventListener('click', async () => {
  const errorEl = document.getElementById('template-error');
  let content;
  try {
    content = JSON.parse(templateEditor.getValue());
  } catch (err) {
    errorEl.textContent = `Not valid JSON: ${err.message}`;
    return;
  }
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    errorEl.textContent = 'Template body must be a JSON object.';
    return;
  }

  const rawName = document.getElementById('template-name-input').value.trim();
  if (!rawName) {
    errorEl.textContent = 'Name is required.';
    return;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(rawName)) {
    errorEl.textContent = 'Only letters, numbers, dashes, and underscores are allowed.';
    return;
  }
  const newFileName = `${rawName}.json`;
  const renaming = newFileName !== editingTemplateName;
  if (renaming && templateNames.includes(newFileName)) {
    errorEl.textContent = `"${newFileName}" already exists.`;
    return;
  }

  try {
    if (renaming) {
      await api.renameTemplate(currentSuiteName, editingTemplateName, rawName);
      templateNames = [...templateNames.filter((t) => t !== editingTemplateName), newFileName].sort();
      const cached = suiteDataCache[currentSuiteName];
      if (cached) cached.templateNames = templateNames;
      editingTemplateName = newFileName;
    }
    await api.saveTemplate(currentSuiteName, editingTemplateName, content);
    errorEl.textContent = '';
    setStatus(`Saved template "${editingTemplateName}".`);
    renderTemplatesList();
    closeTemplateEditor();
  } catch (err) {
    errorEl.textContent = err.body?.error ?? err.message;
  }
});

document.getElementById('add-template-button').addEventListener('click', async () => {
  const name = await promptDialog('New template name (saved as templates/<name>.json):', {
    validate: (value) => {
      if (!value) return 'Name is required.';
      if (!/^[a-zA-Z0-9_-]+$/.test(value)) return 'Only letters, numbers, dashes, and underscores are allowed.';
      if (templateNames.includes(`${value}.json`)) return `"${value}.json" already exists.`;
      return null;
    },
  });
  if (!name) return;
  const fileName = `${name}.json`;
  try {
    await api.saveTemplate(currentSuiteName, fileName, {});
  } catch (err) {
    setStatus(`Failed to create template: ${err.message}`, true);
    return;
  }
  templateNames = [...templateNames, fileName].sort();
  const cached = suiteDataCache[currentSuiteName];
  if (cached) cached.templateNames = templateNames;
  renderTemplatesList();
  openTemplateEditor(fileName);
});

async function deleteTemplate(name) {
  const ok = await confirmDialog(
    `Delete template "${name}"? Any scenario/step referencing it will start failing at run time with "template not found".`
  );
  if (!ok) return;
  try {
    await api.deleteTemplate(currentSuiteName, name);
    templateNames = templateNames.filter((t) => t !== name);
    const cached = suiteDataCache[currentSuiteName];
    if (cached) cached.templateNames = templateNames;
    renderTemplatesList();
    if (editingTemplateName === name) closeTemplateEditor();
    setStatus(`Deleted template "${name}".`);
  } catch (err) {
    setStatus(`Failed to delete: ${err.message}`, true);
  }
}

function renderSharedAssertions() {
  const container = document.getElementById('shared-assertions-list');
  const names = Object.keys(currentSuite.sharedAssertions ?? {});
  if (names.length === 0) {
    container.innerHTML = '<p class="hint" style="margin:4px 0;">None yet.</p>';
    return;
  }
  container.innerHTML = names
    .map(
      (name) => `
      <div class="row setting-list-row" data-shared="${escapeHtml(name)}">
        <span class="tag">${escapeHtml(name)}</span>
        <div class="row">
          <button class="secondary" data-edit-shared="${escapeHtml(name)}">Edit code</button>
          <button class="danger" data-delete-shared="${escapeHtml(name)}">Delete</button>
        </div>
      </div>`
    )
    .join('');
  suppressHoverFlicker(container);
  container.querySelectorAll('[data-edit-shared]').forEach((btn) => {
    btn.addEventListener('click', () => openSnippetEditor(btn.dataset.editShared));
  });
  container.querySelectorAll('[data-delete-shared]').forEach((btn) => {
    btn.addEventListener('click', () => deleteSharedAssertion(btn.dataset.deleteShared));
  });
}

async function deleteSharedAssertion(name) {
  const ok = await confirmDialog(`Delete shared assertion "${name}"? Any scenario referencing it will start failing with an error.`);
  if (!ok) return;
  const backup = structuredClone(currentSuite);
  delete currentSuite.sharedAssertions[name];
  try {
    await persist();
    setStatus(`Deleted shared assertion "${name}".`);
    renderSharedAssertions();
  } catch (err) {
    currentSuite = backup;
    setStatus(`Failed to delete: ${err.message}`, true);
  }
}

document.getElementById('add-shared-assertion-button').addEventListener('click', async () => {
  const name = await promptDialog('Shared assertion name (e.g. bothStatusesOnSameLine):', {
    validate: (value) => {
      if (!value) return 'Name is required.';
      if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(value)) return `"${value}" isn't a valid name.`;
      if (currentSuite.sharedAssertions?.[value] !== undefined) return `"${value}" already exists.`;
      return null;
    },
  });
  if (!name) return;
  currentSuite.sharedAssertions = currentSuite.sharedAssertions ?? {};
  currentSuite.sharedAssertions[name] = "assert(response.status).toBe(200);";
  try {
    await persist();
    renderSharedAssertions();
    openSnippetEditor(name);
  } catch (err) {
    delete currentSuite.sharedAssertions[name];
    setStatus(`Failed to create: ${err.message}`, true);
  }
});

document.getElementById('add-header-row').addEventListener('click', () => {
  suiteHeaderRows.push({ key: '', value: '' });
  renderKeyValueRows(document.getElementById('setting-headers'), suiteHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
  });
});

document.getElementById('save-settings-button').addEventListener('click', async () => {
  const name = document.getElementById('setting-name').value.trim();
  if (!name) {
    setStatus('Name is required.', true);
    return;
  }
  const backup = structuredClone(currentSuite);
  currentSuite.name = name;
  currentSuite.description = document.getElementById('setting-description').value;
  currentSuite.baseUrl = document.getElementById('setting-baseurl').value;
  currentSuite.logFile = document.getElementById('setting-logfile').value;
  const timeout = Number(document.getElementById('setting-timeout').value);
  currentSuite.defaultTimeoutMs = timeout > 0 ? timeout : undefined;
  try {
    await persist();
    setStatus('Suite settings saved.');
    renderSuiteDetailTab(); // title/path header may have changed
    renderTree(); // displayName may have changed
  } catch (err) {
    currentSuite = backup;
    setStatus(`Failed to save: ${err.body?.errors ? err.body.errors.join('; ') : err.message}`, true);
  }
});

document.getElementById('save-headers-button').addEventListener('click', async () => {
  const backup = structuredClone(currentSuite);
  currentSuite.headers = rowsToHeaders(suiteHeaderRows);
  try {
    await persist();
    setStatus('Headers saved.');
  } catch (err) {
    currentSuite = backup;
    setStatus(`Failed to save: ${err.message}`, true);
  }
});

// Resets this suite's session-only view state (live run status dots for it, the current filter)
// back to a blank slate — does not touch its scenarios or its persisted Suite history.
document.getElementById('clear-suite-state-button').addEventListener('click', async () => {
  const ok = await confirmDialog(
    `Clear session state for "${currentSuiteName}"? This resets the selected scenario, filter, and live run status dots. Suite history is not affected.`,
    'Clear'
  );
  if (!ok) return;
  delete resultsBySuite[currentSuiteName];
  snapshotResultsCache();
  document.getElementById('filter-input').value = '';
  currentFilter = undefined;
  renderScenarioList();
  renderTree();
  setStatus(`Cleared session state for "${currentSuiteName}" — Suite history is untouched.`);
});

// Permanently deletes every saved run for this suite — unlike Clear session state, this touches
// real persisted data (history/<suite>/*.json), so it gets its own, more explicit confirmation.
document.getElementById('clear-suite-history-button').addEventListener('click', async () => {
  const suiteName = currentSuiteName;
  const ok = await confirmDialog(
    `Permanently delete every saved run for "${suiteName}"? This cannot be undone. Scenarios, templates, and settings are not affected.`,
    'Delete history'
  );
  if (!ok) return;
  try {
    await api.deleteSuiteHistory(suiteName);
    delete scenarioHistoryCache[suiteName];
    if (currentSuiteName === suiteName) {
      renderScenarioList();
      renderSuiteRecentHistory();
    }
    setStatus(`Deleted all history for "${suiteName}".`);
  } catch (err) {
    setStatus(`Failed to delete history: ${err.message}`, true);
  }
});

// A scenario with no assertionCode is valid (lib/schema.js allows it) — it only fires its request,
// e.g. to set up state another scenario depends on.
function getScenarioSteps(scenario) {
  if (Array.isArray(scenario.steps)) return scenario.steps;
  return [{ request: scenario.request, expect: scenario.expect }];
}

function isSetupScenario(scenario) {
  return getScenarioSteps(scenario).every((step) => !step.expect?.assertionCode?.trim());
}

// expect.logContains/logNotContains were retired in favor of assert.logContains()/etc. calls inside
// assertionCode (lib/schema.js rejects a scenario that still sets either) — the only real signal
// left is however many assert(...)/assert.log*(...) call sites the code itself has, same heuristic
// the live Tests-tab badge uses (see countAssertionCalls).
function stepAssertCount(step) {
  return countAssertionCalls(step.expect?.assertionCode);
}

function scenarioAssertCount(scenario) {
  return getScenarioSteps(scenario).reduce((sum, step) => sum + stepAssertCount(step), 0);
}

// Tier 0 = no dependsOn; tier N = 1 + the deepest tier among its own dependencies. Purely a display
// grouping — run order within a tier isn't guaranteed, only that everything in tier N-1 (its
// dependency's dependency's ...) comes before it.
function computeScenarioTiers(scenarios) {
  const byId = new Map(scenarios.map((s) => [s.id, s]));
  const tiers = new Map();
  function tierOf(id, stack) {
    if (tiers.has(id)) return tiers.get(id);
    if (stack.has(id)) return 0; // dependency cycle — rejected at save time, defend anyway
    const deps = byId.get(id)?.dependsOn ?? [];
    if (deps.length === 0) {
      tiers.set(id, 0);
      return 0;
    }
    stack.add(id);
    const tier = 1 + Math.max(...deps.map((depId) => (byId.has(depId) ? tierOf(depId, stack) : 0)));
    stack.delete(id);
    tiers.set(id, tier);
    return tier;
  }
  for (const s of scenarios) tierOf(s.id, new Set());
  return tiers;
}

// Fetches history for any of `scenarios` not yet cached for `suiteName`. Returns whether it fetched
// anything new, so the caller can re-render once (not on every render — most calls hit an already-
// warm cache and no-op here).
async function ensureScenarioHistoryLoaded(suiteName, scenarios) {
  const cache = (scenarioHistoryCache[suiteName] ??= {});
  const missing = scenarios.filter((s) => !cache[s.id]);
  if (missing.length === 0) return false;
  const results = await Promise.all(missing.map((s) => api.getScenarioHistory(suiteName, s.id).catch(() => [])));
  missing.forEach((s, i) => (cache[s.id] = results[i]));
  return true;
}

function historySparklineHtml(suiteName, scenarioId) {
  const history = scenarioHistoryCache[suiteName]?.[scenarioId];
  if (!history) return '<span class="history-sparkline"><span class="status-dot pending"></span></span>';
  if (history.length === 0) return '<span class="history-sparkline hint" title="No past runs yet">–</span>';
  const shown = history.slice(0, 5).reverse(); // oldest→newest, left→right
  return `<span class="history-sparkline">${shown
    .map(
      (h) =>
        `<span class="status-dot ${h.status}" title="${escapeHtml(formatRunTimestamp(h.startedAt))} — ${h.status}"></span>`
    )
    .join('')}</span>`;
}

const FLOW_ARROW_ICON =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

// The first step's method+path, as a compact "what does this actually hit" summary — a multi-step
// scenario's chainBadge (×N) already signals there's more beyond this first request.
function scenarioRequestSummary(scenario) {
  const request = getScenarioSteps(scenario)[0]?.request;
  if (!request) return '';
  return `${request.method ?? ''} ${request.path ?? ''}`.trim();
}

function assertBadgeHtml(count) {
  if (count === 0) return '';
  return `<span class="mini-badge" title="${count} check${count === 1 ? '' : 's'}">✓${count}</span>`;
}

// One step's own sub-row — no flow/history cells (those are scenario-level, not per-step), indented
// label instead of an id, its own request summary and assert count. Rendered only while that
// scenario's step-toggle is expanded (see expandedFlowSteps).
function scenarioStepRowHtml(scenario, step, stepIndex, extraClasses) {
  const request = step.request;
  const summary = request ? `${request.method ?? ''} ${request.path ?? ''}`.trim() : '';
  const label = step.name?.trim() || `Step ${stepIndex + 1}`;
  return `
    <tr class="flow-row flow-step-row${extraClasses}" data-id="${escapeHtml(scenario.id)}">
      <td class="flow-col-flow"></td>
      <td class="flow-col-history"></td>
      <td class="flow-col-id"><span class="flow-step-label">↳ ${escapeHtml(label)}</span></td>
      <td class="flow-col-request"><code>${escapeHtml(summary)}</code></td>
      <td>${assertBadgeHtml(stepAssertCount(step))}</td>
      <td class="flow-col-actions"></td>
    </tr>`;
}

function scenarioFlowRowHtml(suiteName, scenario, index, { relatedUpstream, relatedDownstream, tierStart }) {
  const s = scenario;
  const openClass = tabId({ type: 'scenario', suiteName, scenarioId: s.id }) === activeTabId ? ' flow-open' : '';
  const skippedClass = s.skip ? ' skipped-scenario' : '';
  const tierStartClass = tierStart ? ' flow-tier-start' : '';
  let relationClass = '';
  if (s.id === flowSelectedId) relationClass = ' flow-selected';
  else if (relatedUpstream.has(s.id)) relationClass = ' flow-related-upstream';
  else if (relatedDownstream.has(s.id)) relationClass = ' flow-related-downstream';
  const setupIcon = isSetupScenario(s) ? '<span title="setup scenario — no checks configured">⚙</span>' : '';
  const stepCount = Array.isArray(s.steps) ? s.steps.length : 0;
  const expanded = expandedFlowSteps.has(s.id);
  const chainBadge =
    stepCount > 1
      ? `<button class="mini-badge mini-badge-toggle" data-toggle-steps="${escapeHtml(s.id)}" title="${expanded ? 'Hide' : 'Show'} all ${stepCount} steps">×${stepCount} ${expanded ? '▾' : '▸'}</button>`
      : '';
  const skipBadge = s.skip ? '<span class="mini-badge" title="skipped — will not run">skip</span>' : '';
  const assertBadge = assertBadgeHtml(scenarioAssertCount(s));
  const hasDeps = s.dependsOn?.length > 0;
  // The arrow glyph is the at-a-glance "this runs after something" cue; the text line beneath still
  // spells out exactly what, with each name jumping selection to that scenario when clicked.
  const flowIcon = hasDeps ? `<span class="flow-arrow" title="Depends on ${escapeHtml(s.dependsOn.join(', '))}">${FLOW_ARROW_ICON}</span>` : '';
  const depsLine = hasDeps
    ? `<div class="flow-row-deps">${FLOW_ARROW_ICON} depends on ${s.dependsOn
        .map((depId) => `<a class="tag-jump" data-select-scenario="${escapeHtml(depId)}">${escapeHtml(depId)}</a>`)
        .join(', ')}</div>`
    : '';
  // A multi-step scenario's assert count lives on its steps (visible once expanded, or implied by
  // ×N while collapsed) — repeating a combined total up here too would just be redundant.
  const inlineAssertBadge = stepCount > 1 || !assertBadge ? '' : `<div class="flow-assert-inline">${assertBadge}</div>`;
  const stateClasses = `${openClass}${relationClass}${skippedClass}${tierStartClass}`;
  const mainRow = `
    <tr class="flow-row${stateClasses}" data-id="${escapeHtml(s.id)}">
      <td class="flow-col-flow">${flowIcon}</td>
      <td class="flow-col-history">${historySparklineHtml(suiteName, s.id)}</td>
      <td class="flow-col-id">
        <span class="scenario-id">${escapeHtml(s.id)}</span>
        <div class="flow-id-badges">${setupIcon}${chainBadge}${skipBadge}</div>
      </td>
      <td class="flow-col-request"><code>${escapeHtml(scenarioRequestSummary(s))}</code></td>
      <td>
        ${inlineAssertBadge}
        <div class="scenario-desc">${escapeHtml(s.description ?? '')}</div>
        ${depsLine}
      </td>
      <td class="flow-col-actions">
        <button class="icon-button secondary" data-open-scenario="${escapeHtml(s.id)}" title="Open ${escapeHtml(s.id)}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M8 7h9v9"/></svg>
        </button>
        <button class="icon-button danger" data-delete-scenario-index="${index}" title="Delete ${escapeHtml(s.id)}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7h12Z"/></svg>
        </button>
      </td>
    </tr>`;
  const stepRows =
    stepCount > 1 && expanded
      ? getScenarioSteps(s)
          .map((step, i) => scenarioStepRowHtml(s, step, i, skippedClass))
          .join('')
      : '';
  return `${mainRow}${stepRows}`;
}

// Middle A: a flow viewer, not a plain scenario list — rows are grouped into dependency tiers
// (see computeScenarioTiers) instead of authored order, clicking a row selects it (highlighting its
// direct dependencies/dependents) rather than navigating anywhere, and each row carries its own
// explicit Open/Delete buttons plus a small run-history sparkline. Opening a scenario is exclusively
// the small Open button now — see also the tree's own click-to-open, which is unaffected.
function renderScenarioList() {
  if (!currentSuite || currentSuite.scenarios.length === 0) {
    scenarioList.innerHTML = '';
    emptyState.style.display = 'block';
    emptyState.innerHTML = `${EMPTY_STATE_ICON}No scenarios yet — add one above.`;
    return;
  }

  const visible = currentSuite.scenarios.filter((s) => matchesFilter(s.id, currentFilter));
  if (visible.length === 0) {
    scenarioList.innerHTML = '';
    emptyState.style.display = 'block';
    emptyState.innerHTML = `${EMPTY_STATE_ICON}No scenarios match that filter.`;
    return;
  }
  emptyState.style.display = 'none';

  const suiteName = currentSuiteName;
  const indexById = new Map(currentSuite.scenarios.map((s, i) => [s.id, i]));
  const tiers = computeScenarioTiers(currentSuite.scenarios);

  const relatedUpstream = new Set();
  const relatedDownstream = new Set();
  if (flowSelectedId) {
    const selected = currentSuite.scenarios.find((s) => s.id === flowSelectedId);
    for (const depId of selected?.dependsOn ?? []) relatedUpstream.add(depId);
    for (const s of currentSuite.scenarios) {
      if (s.dependsOn?.includes(flowSelectedId)) relatedDownstream.add(s.id);
    }
  }

  const groups = new Map(); // tier -> scenario[], preserving authored order within a tier
  for (const s of visible) {
    const t = tiers.get(s.id) ?? 0;
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(s);
  }
  const sortedTiers = [...groups.keys()].sort((a, b) => a - b);

  // No text "Tier N" banner rows — a run-order group boundary shows as a divider (see .flow-tier-start
  // in autotest.css) above the first row of each tier after the first, and each dependent scenario's
  // own arrow glyph/deps line (see scenarioFlowRowHtml) carries the actual dependency info.
  scenarioList.innerHTML = sortedTiers
    .map((t, tierIndex) =>
      groups
        .get(t)
        .map((s, i) =>
          scenarioFlowRowHtml(suiteName, s, indexById.get(s.id), {
            relatedUpstream,
            relatedDownstream,
            tierStart: tierIndex > 0 && i === 0,
          })
        )
        .join('')
    )
    .join('');
  suppressHoverFlicker(scenarioList);

  scenarioList.querySelectorAll('[data-open-scenario]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openItem({ type: 'scenario', suiteName, scenarioId: btn.dataset.openScenario }, { newTab: e.metaKey || e.ctrlKey });
    });
  });
  scenarioList.querySelectorAll('[data-delete-scenario-index]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteScenario(Number(btn.dataset.deleteScenarioIndex));
    });
  });
  scenarioList.querySelectorAll('[data-select-scenario]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.stopPropagation();
      flowSelectedId = link.dataset.selectScenario;
      renderScenarioList();
      scenarioList.querySelector(`.flow-row[data-id="${CSS.escape(flowSelectedId)}"]`)?.scrollIntoView({ block: 'nearest' });
    });
  });
  scenarioList.querySelectorAll('[data-toggle-steps]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.toggleSteps;
      if (expandedFlowSteps.has(id)) expandedFlowSteps.delete(id);
      else expandedFlowSteps.add(id);
      renderScenarioList();
    });
  });
  scenarioList.querySelectorAll('.flow-row').forEach((row) => {
    row.addEventListener('click', () => {
      flowSelectedId = flowSelectedId === row.dataset.id ? null : row.dataset.id;
      renderScenarioList();
    });
  });

  if (suiteDataCache[suiteName]) renderTree(); // keep tree status dots for this suite in sync too

  ensureScenarioHistoryLoaded(suiteName, visible).then((loadedNew) => {
    if (loadedNew && currentSuiteName === suiteName) renderScenarioList();
  });
}

document.getElementById('add-scenario-button').addEventListener('click', (e) => {
  openItem({ type: 'newScenario', suiteName: currentSuiteName }, { newTab: e.metaKey || e.ctrlKey });
});

// ============================================================================
// CSV import — full-screen flow: paste (or choose a file) -> parsed into an editable table (every
// cell is a plain <input>, so a typo or a field the source spreadsheet got wrong can be fixed right
// there) -> Import. See public/js/csvImport.js (a hand-synced mirror of lib/csvImport.js, since this
// file loads as a classic script, not an ES module) for parseCsv/csvRowsToRecords/
// csvRecordToScenario, reused directly here rather than going through its importCsv(text)
// convenience wrapper — the table needs the intermediate per-row records, not just the final
// scenarios, so it has something to render/edit before conversion.
// ============================================================================

const CSV_IMPORT_COLUMNS = ['id', 'name', 'description', 'url', 'method', 'asserts'];
let csvImportRecords = []; // [{id, name, description, url, method, asserts}] — the editable table's backing data

document.getElementById('import-csv-button').addEventListener('click', () => {
  document.getElementById('csv-import-paste-area').value = '';
  csvImportRecords = [];
  document.getElementById('csv-import-overwrite').checked = false;
  document.getElementById('csv-import-errors').style.display = 'none';
  document.getElementById('csv-import-table-step').style.display = 'none';
  document.getElementById('csv-import-paste-step').style.display = 'block';
  document.getElementById('csv-import-overlay').style.display = 'flex';
});

function closeCsvImportOverlay() {
  document.getElementById('csv-import-overlay').style.display = 'none';
}
document.getElementById('csv-import-close').addEventListener('click', closeCsvImportOverlay);
document.getElementById('csv-import-cancel').addEventListener('click', closeCsvImportOverlay);

function showCsvImportError(message) {
  const el = document.getElementById('csv-import-errors');
  el.textContent = message;
  el.style.display = 'block';
}

// Parses CSV text into csvImportRecords and switches from the paste step to the table step. Called
// automatically on paste (see the paste-area's 'paste' listener below), on file selection, and via
// the explicit "Load" button (for anyone who typed/edited the raw text instead of pasting).
function parseAndShowCsvTable(text) {
  const records = csvRowsToRecords(parseCsv(text));
  if (records.length === 0) {
    showCsvImportError('No rows found — check the CSV has a header row plus at least one data row.');
    return;
  }
  csvImportRecords = records.map((r) => {
    const record = {};
    CSV_IMPORT_COLUMNS.forEach((col) => (record[col] = r[col] ?? ''));
    return record;
  });
  document.getElementById('csv-import-errors').style.display = 'none';
  renderCsvImportTable();
  document.getElementById('csv-import-paste-step').style.display = 'none';
  document.getElementById('csv-import-table-step').style.display = 'block';
}

function renderCsvImportTable() {
  const tbody = document.getElementById('csv-import-table-body');
  tbody.innerHTML = csvImportRecords
    .map(
      (record, i) => `
      <tr data-row="${i}">
        ${CSV_IMPORT_COLUMNS.map(
          (field) =>
            `<td><input type="text" class="csv-cell" data-field="${field}" value="${escapeHtml(record[field] ?? '').replace(/"/g, '&quot;')}" /></td>`
        ).join('')}
        <td><button class="secondary" data-remove-csv-row="${i}" title="Remove row">✕</button></td>
      </tr>`
    )
    .join('');

  tbody.querySelectorAll('tr[data-row]').forEach((row) => {
    const i = Number(row.dataset.row);
    row.querySelectorAll('.csv-cell').forEach((input) => {
      input.addEventListener('input', (e) => {
        csvImportRecords[i][e.target.dataset.field] = e.target.value;
      });
    });
  });
  tbody.querySelectorAll('[data-remove-csv-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      csvImportRecords.splice(Number(btn.dataset.removeCsvRow), 1);
      renderCsvImportTable();
    });
  });
}

document.getElementById('csv-import-paste-area').addEventListener('paste', () => {
  // Let the paste actually land in the textarea first (this fires before the value updates).
  setTimeout(() => {
    const text = document.getElementById('csv-import-paste-area').value;
    if (text.trim()) parseAndShowCsvTable(text);
  }, 0);
});

document.getElementById('csv-import-load-button').addEventListener('click', () => {
  const text = document.getElementById('csv-import-paste-area').value;
  if (!text.trim()) {
    showCsvImportError('Paste some CSV text first, or choose a file.');
    return;
  }
  parseAndShowCsvTable(text);
});

document.getElementById('csv-import-choose-file').addEventListener('click', () => {
  document.getElementById('csv-import-file-input').click();
});

document.getElementById('csv-import-file-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const text = await file.text();
  document.getElementById('csv-import-paste-area').value = text;
  parseAndShowCsvTable(text);
});

document.getElementById('csv-import-add-row').addEventListener('click', () => {
  csvImportRecords.push({ id: '', name: '', description: '', url: '', method: '', asserts: '' });
  renderCsvImportTable();
});

document.getElementById('csv-import-back').addEventListener('click', () => {
  document.getElementById('csv-import-table-step').style.display = 'none';
  document.getElementById('csv-import-paste-step').style.display = 'block';
});

document.getElementById('csv-import-confirm').addEventListener('click', async () => {
  const errors = [];
  const scenarios = [];
  const seenIds = new Set();
  csvImportRecords.forEach((record, i) => {
    const rowNumber = i + 1; // the table has no header row of its own to offset by
    const scenario = csvRecordToScenario(record, rowNumber, errors);
    if (!scenario) return;
    if (seenIds.has(scenario.id)) {
      errors.push(`row ${rowNumber}: duplicate id "${scenario.id}" within this import`);
      return;
    }
    seenIds.add(scenario.id);
    scenarios.push(scenario);
  });

  if (scenarios.length === 0) {
    showCsvImportError(errors.length > 0 ? errors.join('\n') : 'No valid rows to import.');
    return;
  }

  const overwrite = document.getElementById('csv-import-overwrite').checked;
  const backup = structuredClone(currentSuite);
  const indexById = new Map(currentSuite.scenarios.map((s, i) => [s.id, i]));
  let added = 0;
  let replaced = 0;
  let skipped = 0;
  for (const scenario of scenarios) {
    if (indexById.has(scenario.id)) {
      if (!overwrite) {
        skipped++;
        continue;
      }
      currentSuite.scenarios[indexById.get(scenario.id)] = scenario;
      replaced++;
      continue;
    }
    currentSuite.scenarios.push(scenario);
    indexById.set(scenario.id, currentSuite.scenarios.length - 1);
    added++;
  }

  if (added === 0 && replaced === 0) {
    showCsvImportError(`All ${skipped} row(s) already exist in this suite (check "Overwrite existing IDs" to replace them).`);
    return;
  }

  try {
    await persist();
    renderScenarioList();
    renderTree();
    const parts = [];
    if (added > 0) parts.push(`${added} added`);
    if (replaced > 0) parts.push(`${replaced} replaced`);
    if (skipped > 0) parts.push(`${skipped} skipped (id already exists)`);
    if (errors.length > 0) parts.push(`${errors.length} row(s) had errors (see console)`);
    setStatus(`Import: ${parts.join(', ')}.`, skipped > 0 || errors.length > 0);
    if (errors.length > 0) errors.forEach((err) => console.warn(`CSV import: ${err}`));
    closeCsvImportOverlay();
  } catch (err) {
    currentSuite = backup;
    showCsvImportError(`Failed to save: ${err.body?.errors?.join('; ') ?? err.message}`);
  }
});

document.getElementById('filter-input').addEventListener('input', (e) => {
  currentFilter = parseFilter(e.target.value);
  renderScenarioList();
});

// ---------- Right pane: Live run panel ----------

function liveRunRowHtml(scenario) {
  return `
    <li class="clickable" data-id="${escapeHtml(scenario.id)}">
      <span class="status-dot ${scenarioStatus(currentSuiteName, scenario.id)}"></span>
      <span>${escapeHtml(scenario.id)}</span>
    </li>`;
}

function renderLiveRunPanel(targets) {
  const panel = document.getElementById('live-run-panel');
  panel.style.display = 'block';
  document.getElementById('live-run-list').innerHTML = targets.map(liveRunRowHtml).join('');
  document.getElementById('live-run-list').querySelectorAll('[data-id]').forEach((li) => {
    li.addEventListener('click', (e) => {
      openItem({ type: 'scenario', suiteName: currentSuiteName, scenarioId: li.dataset.id }, { newTab: e.metaKey || e.ctrlKey });
    });
  });
}

function updateLiveRunItem(scenario) {
  const li = document.querySelector(`#live-run-list li[data-id="${scenario.id}"]`);
  if (li) li.querySelector('.status-dot').className = `status-dot ${scenarioStatus(currentSuiteName, scenario.id)}`;
}

document.getElementById('run-button').addEventListener('click', async () => {
  const runButton = document.getElementById('run-button');
  const progressWrap = document.getElementById('progress-wrap');
  const progressFill = document.getElementById('progress-fill');
  const runSuiteName = currentSuiteName;

  const targets = currentSuite.scenarios.filter((s) => matchesFilter(s.id, currentFilter));
  if (targets.length === 0) {
    setStatus('No scenarios match that filter.');
    return;
  }

  runButton.disabled = true;
  progressWrap.style.display = '';
  progressFill.style.width = '0%';
  setStatus(`running (0/${targets.length})`);
  inFlightSuiteName = runSuiteName;
  inFlightScenarioId = null;
  renderLiveRunPanel(targets);
  document.getElementById('live-run-summary').textContent = `0/${targets.length}`;

  const { runId } = await api.startRun(runSuiteName, currentFilter);
  let doneCount = 0;
  resultsBySuite[runSuiteName] = resultsBySuite[runSuiteName] ?? {};

  api.streamRun(runId, (event) => {
    if (event.type === 'scenario:start') {
      inFlightScenarioId = event.id;
      const scenario = targets.find((s) => s.id === event.id);
      if (scenario) updateLiveRunItem(scenario);
      if (currentSuiteName === runSuiteName) renderScenarioList();
    } else if (event.type === 'scenario:done') {
      resultsBySuite[runSuiteName][event.result.id] = event.result;
      snapshotResultsCache();
      inFlightScenarioId = null;
      doneCount += 1;
      progressFill.style.width = `${Math.round((doneCount / targets.length) * 100)}%`;
      setStatus(`running (${doneCount}/${targets.length})`);
      document.getElementById('live-run-summary').textContent = `${doneCount}/${targets.length}`;
      updateLiveRunItem(event.result);
      if (currentSuiteName === runSuiteName) renderScenarioList();
      const activeTab = openTabs.find((t) => t.id === activeTabId);
      if (activeTab?.type === 'scenario' && activeTab.suiteName === runSuiteName && activeTab.scenarioId === event.result.id) {
        renderDetail();
      }
    } else if (event.type === 'run:done') {
      const passed = targets.filter((s) => resultsBySuite[runSuiteName][s.id]?.status === 'pass').length;
      setStatus(`done — ${passed}/${targets.length} passed.`);
      document.getElementById('live-run-summary').textContent = `done — ${passed}/${targets.length} passed`;
      runButton.disabled = false;
      inFlightSuiteName = null;
      // This run just wrote a new history entry for every target scenario — drop the cached
      // sparkline data so the next render re-fetches and picks it up.
      delete scenarioHistoryCache[runSuiteName];
      if (currentSuiteName === runSuiteName) {
        renderScenarioList();
        renderSuiteRecentHistory();
      }
    } else if (event.type === 'run:error') {
      setStatus(`run failed: ${event.error}`, true);
      document.getElementById('live-run-summary').textContent = 'run failed';
      runButton.disabled = false;
      inFlightSuiteName = null;
    }
  });
});

// ============================================================================
// Scenario tab: Postman-style Request/Response editor (unchanged in substance from before — just
// repopulated whenever the active tab points at a different suite/scenario, same mechanism that
// already handled "the user selected a different scenario").
// ============================================================================

function statusBadge(status) {
  return `<span class="badge ${status}">${status}</span>`;
}

function jsonViewerHtml(value) {
  return `<div class="json-viewer"><textarea data-json-viewer>${escapeHtml(JSON.stringify(value ?? null, null, 2))}</textarea></div>`;
}

function mountReadOnlyJsonViewers(container) {
  const editors = Array.from(container.querySelectorAll('textarea[data-json-viewer]')).map(attachReadOnlyJsonViewer);
  editors.forEach((cm) => cm.refresh());
  // These get created in the same synchronous tick as their container's display is switched on
  // (e.g. #config-form going from none to grid in renderDetail()) — occasionally the browser
  // hasn't finished laying that out yet when CodeMirror measures itself here, leaving it blank
  // until some unrelated interaction (a click, a resize) forces a re-measure. One more refresh on
  // the next animation frame, after the browser has definitely painted, catches those stragglers.
  requestAnimationFrame(() => editors.forEach((cm) => cm.refresh()));
  return editors;
}

function disposeReadOnlyEditors(editors) {
  editors.forEach((cm) => cm.toTextArea());
}

function assertIcon(status) {
  return { pass: '✔', fail: '✖', error: '⚠' }[status] ?? '?';
}

// Collapses to one line and caps length for the table cell — the full text is still available via
// the cell's title attribute (see assertsListHtml) so a long auto-captured expression never blows
// up the layout but is never actually lost either.
function truncateLabel(text, max = 60) {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

// Handles both the current itemized shape ({type, matcher, negated, source, description}) and the
// flat legacy shape saved by pre-upgrade runs on disk ({type: 'assertionCode'|'logContains'|
// 'logNotContains', expected: true, actual}) — resultsStore never migrates old files, so Suite
// history must keep rendering them sensibly forever.
//
// `description` is auto-captured from the source text of assert(...)'s argument (see
// lib/assertionEngine.js's injectAssertLabels) whenever the scenario code didn't supply its own
// label — e.g. `assert(response.status).toBe(200)` renders as "response.status — toBe()" instead
// of a generic "assert(...).toBe()" that gave no clue what was actually being checked.
function assertLabel(a) {
  if (a.type === 'assert') {
    const desc = a.description ? truncateLabel(a.description) : '(value)';
    return `${desc} — ${a.negated ? 'not.' : ''}${a.matcher}()`;
  }
  if (a.type === 'logContains') return a.description ?? 'Log contains';
  if (a.type === 'logNotContains') return a.description ?? 'Log not contains';
  if (a.type === 'error') return 'Assertion error';
  if (a.type === 'assertionCode') return 'Assertion code (legacy)';
  return a.type;
}

function assertValueHtml(value) {
  if (value === null || value === undefined) return '<span class="hint">(none)</span>';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `<code>${escapeHtml(text)}</code>`;
}

// A one-line "✔ 3 passed" / "✖ 1 failed · 2 passed" summary — the worst status present decides
// both the icon and which count leads.
function assertsSummary(asserts) {
  const counts = asserts.reduce((acc, a) => {
    acc[a.status] = (acc[a.status] ?? 0) + 1;
    return acc;
  }, {});
  const worst = counts.error ? 'error' : counts.fail ? 'fail' : 'pass';
  const parts = [];
  if (counts.error) parts.push(`${counts.error} error${counts.error > 1 ? 's' : ''}`);
  if (counts.fail) parts.push(`${counts.fail} failed`);
  if (counts.pass) parts.push(`${counts.pass} passed`);
  return { worst, text: `${assertIcon(worst)} ${parts.join(' · ')}` };
}

// Collapsed by default to a one-line pass/fail summary — click to expand the full check/expected/
// actual table. Defaults to already-expanded when anything failed or errored, since that's the
// actionable detail you'd want to see immediately rather than behind an extra click; an all-passing
// run collapses so it doesn't push everything else (Body, matched log lines) down the page.
function assertsTableHtml(asserts) {
  return `
    <table class="asserts-table">
      <thead><tr><th></th><th>Check</th><th>Expected</th><th>Actual</th></tr></thead>
      <tbody>
        ${asserts
          .map(
            (a) => `
          <tr class="assert-row assert-${a.status}">
            <td>${assertIcon(a.status)}</td>
            <td title="${escapeHtml(a.description ?? '')}">${escapeHtml(assertLabel(a))}${a.source && a.source !== 'inline' ? ` <span class="mini-badge">${escapeHtml(a.source)}</span>` : ''}</td>
            <td>${assertValueHtml(a.expected)}</td>
            <td>${assertValueHtml(a.actual)}</td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>`;
}

// Collapsed by default to a one-line pass/fail summary — click to expand the full check/expected/
// actual table. Defaults to already-expanded when anything failed or errored, since that's the
// actionable detail you'd want to see immediately rather than behind an extra click; an all-passing
// run collapses so it doesn't push everything else (Body, matched log lines) down the page. Used by
// the History tab's own step-detail renderer (historyStepDetailHtml) — the scenario tab's Response
// pane uses the tabbed layout in respSubtabsHtml below instead.
function assertsListHtml(asserts) {
  if (!asserts || asserts.length === 0) return '';
  const { worst, text } = assertsSummary(asserts);
  return `
    <h2>Asserts</h2>
    <details class="asserts-collapsible"${worst !== 'pass' ? ' open' : ''}>
      <summary class="asserts-summary-${worst}">${text}</summary>
      ${assertsTableHtml(asserts)}
    </details>`;
}

// Color-coded by HTTP status range (Postman's own convention) — the numeric code is the very first
// thing worth seeing about a response, before anything else on the page.
function httpStatusPillHtml(status) {
  if (status == null) return '';
  let cls = 'status-2xx';
  if (status >= 500) cls = 'status-5xx';
  else if (status >= 400) cls = 'status-4xx';
  else if (status >= 300) cls = 'status-3xx';
  return `<span class="http-status-pill ${cls}">${status}</span>`;
}

// Body / Tests / Logs sub-tabs, mirroring the request side's own Body/Headers/Tests naming — Tests
// defaults open when anything failed/errored (same "show the actionable thing first" logic
// assertsListHtml used), otherwise Body (the common case: check the response looks right).
function respSubtabsHtml(step) {
  const asserts = step.asserts ?? [];
  const logLines = step.matchedLogLines ?? [];
  const { worst } = asserts.length ? assertsSummary(asserts) : { worst: 'pass' };
  const defaultTab = asserts.length > 0 && worst !== 'pass' ? 'tests' : 'body';
  const testsBadge = asserts.length ? `<span class="tab-count">${asserts.length}</span>` : '';
  const logsBadge = logLines.length ? `<span class="tab-count">${logLines.length}</span>` : '';
  return `
    <div class="detail-tabs resp-subtabs">
      <button class="tab-button${defaultTab === 'body' ? ' active' : ''}" data-resp-subtab="body">Body</button>
      <button class="tab-button${defaultTab === 'tests' ? ' active' : ''}" data-resp-subtab="tests">Tests${testsBadge}</button>
      <button class="tab-button" data-resp-subtab="logs">Logs${logsBadge}</button>
    </div>
    <div class="resp-subtab-panel" data-resp-panel="body" style="display:${defaultTab === 'body' ? 'block' : 'none'};">${jsonViewerHtml(step.response)}</div>
    <div class="resp-subtab-panel" data-resp-panel="tests" style="display:${defaultTab === 'tests' ? 'block' : 'none'};">${asserts.length ? assertsTableHtml(asserts) : '<p class="hint">No checks configured for this step.</p>'}</div>
    <div class="resp-subtab-panel" data-resp-panel="logs" style="display:${defaultTab === 'logs' ? 'block' : 'none'};"><pre>${escapeHtml(logLines.join('\n') || '(none)')}</pre></div>`;
}

// Sub-tab clicks are wired once per render, on the freshly-created buttons (same pattern
// renderStepTimeline already uses for its own per-step tabs) — call right after setting whatever
// container's innerHTML included respSubtabsHtml's output.
function wireRespSubtabs(container) {
  container.querySelectorAll('[data-resp-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.respSubtab;
      container.querySelectorAll('[data-resp-subtab]').forEach((b) => b.classList.toggle('active', b.dataset.respSubtab === tab));
      container.querySelectorAll('[data-resp-panel]').forEach((p) => {
        p.style.display = p.dataset.respPanel === tab ? 'block' : 'none';
      });
      const cm = container.querySelector(`[data-resp-panel="${tab}"] .CodeMirror`)?.CodeMirror;
      cm?.refresh();
    });
  });
}

function scenarioHeaderHtml(scenario) {
  const setupBadge = isSetupScenario(scenario) ? '<span class="badge pending">setup</span>' : '';
  const skipBadge = scenario.skip ? '<span class="badge skipped">skip</span>' : '';
  const stepCount = Array.isArray(scenario.steps) ? scenario.steps.length : 0;
  const stepsBadge = stepCount > 1 ? `<span class="badge pending">${stepCount} steps</span>` : '';
  return `
    <div class="detail-header">
      <div>
        <h1>${escapeHtml(scenario.id)}</h1>
        <p class="hint" style="margin:2px 0 0;">${escapeHtml(scenario.description ?? '')} <span class="hint" style="opacity:0.7;">— ${escapeHtml(currentSuiteName)}</span></p>
      </div>
      <div class="row">
        ${setupBadge}${skipBadge}${stepsBadge}
        ${statusBadge(scenarioStatus(currentSuiteName, scenario.id))}
        <button class="danger" data-detail-delete="${escapeHtml(scenario.id)}">Delete</button>
      </div>
    </div>`;
}

function stepResultDetailHtml(step, withHeading) {
  const outcomeBadge = withHeading ? statusBadge(step.status) : '';
  return `
    <div class="response-summary-bar">
      ${httpStatusPillHtml(step.response?.status)}
      ${step.durationMs != null ? `<span class="summary-line">${step.durationMs} ms</span>` : ''}
      ${outcomeBadge}
    </div>
    ${step.reason ? `<p class="hint" style="color:var(--fail);">${escapeHtml(step.reason)}</p>` : ''}
    ${respSubtabsHtml(step)}`;
}

// Renders a multi-step result's per-step tab bar + the active step's detail into `container`,
// instead of stacking every step's full detail in one continuous scroll — a tab click re-renders
// with a new active index (a full rebuild, since the read-only JSON viewers are real CodeMirror
// instances that must be disposed/remounted, not just hidden). Defaults to the LAST step: runEngine
// stops a scenario after its first failing/erroring step, so the last one that ran is the one most
// worth seeing first. `editors` is `{ get, set }` over whichever "currently mounted editors" list
// belongs to this call site (the scenario tab's Response pane vs. either history view each track
// their own). `hint`, if given, is a small line above the tabs (e.g. "2 of 3 steps ran").
function renderStepTimeline(container, steps, stepDetailFn, editors, hint, activeIndex = steps.length - 1) {
  const tabsHtml = steps
    .map(
      (step, i) => `
        <button type="button" class="tab-button${i === activeIndex ? ' active' : ''}" data-step-result-tab="${i}">
          <span class="status-dot ${step.status ?? ''}"></span> ${escapeHtml(step.name || `Step ${i + 1}`)}
        </button>`
    )
    .join('');
  const active = steps[activeIndex];
  // Just the step's name + outcome badge here — duration/HTTP status live in stepDetailFn's own
  // response-summary-bar now, so showing duration in both places would just repeat it.
  const summaryHtml = `
    <p class="row" style="justify-content:space-between; margin:10px 0;">
      <strong>${escapeHtml(active.name || `Step ${activeIndex + 1}`)}</strong>
      ${statusBadge(active.status)}
    </p>`;

  disposeReadOnlyEditors(editors.get());
  container.innerHTML = `
    ${hint ? `<p class="hint" style="margin:0 0 8px;">${escapeHtml(hint)}</p>` : ''}
    <div class="detail-tabs step-result-tabs">${tabsHtml}</div>
    ${summaryHtml}
    ${stepDetailFn(active, false)}`;
  editors.set(mountReadOnlyJsonViewers(container));
  wireRespSubtabs(container);

  container.querySelectorAll('[data-step-result-tab]').forEach((btn) => {
    btn.addEventListener('click', () =>
      renderStepTimeline(container, steps, stepDetailFn, editors, hint, Number(btn.dataset.stepResultTab))
    );
  });
}

// Shared "show one result's detail" entry point — skipped/single-step/multi-step branching lives
// here once, used by the live scenario Response pane, the history run's per-scenario detail panel,
// and (via openRunDetail) a standalone historyRun tab.
//  - totalConfiguredSteps: known only where the live scenario definition is available (the scenario
//    tab); backs the "N of M steps ran" hint for a run that stopped early. History views looking at
//    a past run omit it, since the scenario may have since changed.
//  - singleStepHeading: whether the single-step case shows its own status/duration line. The
//    scenario tab's Response pane has no other status display, so it needs one; the history panel
//    already shows status/duration in its own header just above, so it omits this to avoid repeating it.
function renderResultInto(container, result, stepDetailFn, editors, { totalConfiguredSteps, singleStepHeading = true } = {}) {
  if (result.status === 'skipped') {
    disposeReadOnlyEditors(editors.get());
    container.innerHTML = `<p class="hint">⏭ ${escapeHtml(result.reason ?? 'skipped')}</p>`;
    editors.set([]);
    return;
  }

  const steps = result.steps?.length ? result.steps : [{ ...result, name: null }];
  if (steps.length === 1) {
    disposeReadOnlyEditors(editors.get());
    container.innerHTML = stepDetailFn(steps[0], singleStepHeading);
    editors.set(mountReadOnlyJsonViewers(container));
    wireRespSubtabs(container);
    return;
  }

  const hint = totalConfiguredSteps && totalConfiguredSteps > steps.length ? `${steps.length} of ${totalConfiguredSteps} steps ran.` : null;
  renderStepTimeline(container, steps, stepDetailFn, editors, hint);
}

function renderResponsePane(scenario) {
  const responseEl = document.getElementById('config-response-content');
  const editors = { get: () => activeResponseEditors, set: (e) => (activeResponseEditors = e) };
  const result = scenario ? resultsBySuite[currentSuiteName]?.[scenario.id] : null;
  if (!result) {
    disposeReadOnlyEditors(activeResponseEditors);
    responseEl.innerHTML = '<p class="hint">No run yet for this scenario in this session — click Run on the left, or check Suite history.</p>';
    activeResponseEditors = [];
    return;
  }
  renderResultInto(responseEl, result, stepResultDetailHtml, editors, {
    totalConfiguredSteps: Array.isArray(scenario?.steps) ? scenario.steps.length : undefined,
  });
}

function showRequestSubTab(tab) {
  activeRequestSubTab = tab;
  document.getElementById('subtab-body').classList.toggle('active', tab === 'body');
  document.getElementById('subtab-headers').classList.toggle('active', tab === 'headers');
  document.getElementById('subtab-tests').classList.toggle('active', tab === 'tests');
  // Body/Tests use 'flex' (not 'block') so their CodeMirror editor can flex-grow to fill whatever
  // vertical room the pane has, instead of sitting at a fixed height with dead space below it.
  document.getElementById('subtab-body-panel').style.display = tab === 'body' ? 'flex' : 'none';
  document.getElementById('subtab-headers-panel').style.display = tab === 'headers' ? 'block' : 'none';
  document.getElementById('subtab-tests-panel').style.display = tab === 'tests' ? 'flex' : 'none';
  if (tab === 'body') bodyEditor.refresh();
  if (tab === 'tests') assertionCodeEditor.refresh();
}

document.getElementById('subtab-body').addEventListener('click', () => showRequestSubTab('body'));
document.getElementById('subtab-headers').addEventListener('click', () => showRequestSubTab('headers'));
document.getElementById('subtab-tests').addEventListener('click', () => showRequestSubTab('tests'));

function renderDetail() {
  const scenario = selectedScenarioId ? currentSuite?.scenarios.find((s) => s.id === selectedScenarioId) : null;

  const configHeaderEl = document.getElementById('config-header');
  const configFormEl = document.getElementById('config-form');
  if (!scenario && !isCreatingNew) {
    configHeaderEl.innerHTML = '';
    configFormEl.style.display = 'none';
    renderScenarioHistoryPanel(null);
    return;
  }

  configFormEl.style.display = 'grid';
  configHeaderEl.innerHTML = scenario
    ? scenarioHeaderHtml(scenario)
    : '<div class="detail-header"><div><h1>New scenario</h1><p class="hint" style="margin:2px 0 0;">Not saved yet.</p></div></div>';
  loadConfigForm();
  renderResponsePane(scenario);
  showRequestSubTab(activeRequestSubTab);
  renderScenarioHistoryPanel(isCreatingNew ? null : scenario);
}

// ---------- Right pane: this scenario's own history, at a glance ----------

async function renderScenarioHistoryPanel(scenario) {
  const panel = document.getElementById('scenario-history-panel');
  if (!scenario) {
    panel.style.display = 'none';
    return;
  }
  const suiteName = currentSuiteName;
  panel.style.display = 'block';
  const listEl = document.getElementById('scenario-history-list');
  const emptyEl = document.getElementById('scenario-history-empty');
  listEl.innerHTML = '<li class="hint">Loading…</li>';
  emptyEl.style.display = 'none';

  const history = await api.getScenarioHistory(suiteName, scenario.id);
  if (selectedScenarioId !== scenario.id || currentSuiteName !== suiteName) return;

  if (history.length === 0) {
    listEl.innerHTML = '';
    emptyEl.style.display = 'block';
    return;
  }
  listEl.innerHTML = history.map((entry) => scenarioHistoryRowHtml(entry, scenario.id)).join('');
  listEl.querySelectorAll('li[data-file]').forEach((row) => {
    row.addEventListener('click', () => previewScenarioHistoryEntry(suiteName, row.dataset.file, scenario.id));
  });
  listEl.querySelectorAll('[data-open-history-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openItem(
        { type: 'historyRun', suiteName, runFile: btn.dataset.openHistoryFile },
        { newTab: e.metaKey || e.ctrlKey }
      );
    });
  });
}

function scenarioHistoryRowHtml(entry, scenarioId) {
  return `
    <li class="clickable" data-file="${escapeHtml(entry.fileName)}" data-id="${escapeHtml(scenarioId)}" title="Preview this run's result">
      <span class="status-dot ${entry.status}"></span>
      <span>${formatRunTimestamp(entry.startedAt)}</span>
      <span class="summary-line">${entry.durationMs != null ? `${entry.durationMs} ms` : ''}</span>
      <button
        class="secondary"
        data-open-history-file="${escapeHtml(entry.fileName)}"
        title="Open this run in a tab"
        style="margin-left:auto; padding:2px 6px;"
      ><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;"><path d="M7 17 17 7M8 7h9v9"/></svg></button>
    </li>`;
}

async function previewScenarioHistoryEntry(suiteName, fileName, scenarioId) {
  const run = await api.getResult(suiteName, fileName);
  if (scenarioId !== selectedScenarioId || currentSuiteName !== suiteName) return;
  const result = run.results.find((r) => r.id === scenarioId);
  if (!result) return;

  const scenario = currentSuite.scenarios.find((s) => s.id === scenarioId);
  const responseEl = document.getElementById('config-response-content');
  // The result itself renders into a nested container, not responseEl directly — step-tab clicks
  // (see renderStepTimeline) fully rewrite whatever container they're given, which would otherwise
  // wipe out this banner/button along with it. renderResultInto (below) disposes/remounts the
  // previously-active editors itself — no separate dispose needed here first.
  responseEl.innerHTML = `
    <div class="row" style="justify-content:space-between; margin-bottom:10px;">
      <span class="hint" style="margin:0;">Showing result from ${formatRunTimestamp(run.startedAt)}</span>
      <button class="secondary" id="response-back-to-latest">Back to latest</button>
    </div>
    <div id="response-preview-content"></div>`;
  document.getElementById('response-back-to-latest').addEventListener('click', () => renderResponsePane(scenario));
  renderResultInto(
    document.getElementById('response-preview-content'),
    result,
    stepResultDetailHtml,
    { get: () => activeResponseEditors, set: (e) => (activeResponseEditors = e) },
    { totalConfiguredSteps: Array.isArray(scenario?.steps) ? scenario.steps.length : undefined }
  );
}

document.getElementById('scenario-history-view-all').addEventListener('click', (e) => {
  openItem({ type: 'history' }, { newTab: e.metaKey || e.ctrlKey });
});

document.querySelector('.pane-detail').addEventListener('click', (e) => {
  const deleteId = e.target.closest('[data-detail-delete]')?.dataset.detailDelete;
  if (deleteId) {
    const index = currentSuite.scenarios.findIndex((s) => s.id === deleteId);
    if (index >= 0) deleteScenario(index);
  }
});

async function deleteScenario(index) {
  const scenario = currentSuite.scenarios[index];
  const ok = await confirmDialog(`Delete scenario "${scenario.id}"?`);
  if (!ok) return;
  const backup = structuredClone(currentSuite);
  currentSuite.scenarios.splice(index, 1);
  try {
    await persist();
    setStatus(`Deleted ${scenario.id}`);
    closeTab(tabId({ type: 'scenario', suiteName: currentSuiteName, scenarioId: scenario.id }));
    renderScenarioList();
  } catch (err) {
    currentSuite = backup;
    setStatus(`Failed to delete: ${err.message}`, true);
    renderScenarioList();
  }
}

// ---------- Config form: inline scenario editor ----------

let editingIndex = null;
let activeTemplateName = null;
let baseTemplateContent = null;
let scenarioHeaderRows = [];

const NO_TEMPLATE = '';
const NEW_TEMPLATE_OPTION = '__new_template__';

function templateSelectOptionsHtml() {
  return (
    `<option value="${NO_TEMPLATE}">(no template)</option>` +
    templateNames.map((t) => `<option value="${t}">${t}</option>`).join('') +
    `<option value="${NEW_TEMPLATE_OPTION}">+ New template…</option>`
  );
}

async function loadTemplateIntoBody(templateName, overridesToApply) {
  const errorEl = document.getElementById('modal-error');
  try {
    baseTemplateContent = await api.getTemplate(currentSuiteName, templateName);
  } catch (err) {
    errorEl.textContent = `Failed to load template "${templateName}": ${err.message}`;
    return;
  }
  const resolved = applyOverrides(baseTemplateContent, overridesToApply ?? {});
  bodyEditor.setValue(JSON.stringify(resolved, null, 2));
}

function loadLiteralBody(literalBody) {
  baseTemplateContent = null;
  bodyEditor.setValue(JSON.stringify(literalBody ?? {}, null, 2));
}

function updateBodyModeUi() {
  const usingTemplate = activeTemplateName !== NO_TEMPLATE;
  document.getElementById('reset-body-button').style.display = usingTemplate ? '' : 'none';
  document.getElementById('save-as-template-button').style.display = usingTemplate ? '' : 'none';
  document.getElementById('modal-body-hint').firstChild.textContent = usingTemplate
    ? 'Only fields you change from the template are saved.'
    : 'No template — this is the literal request body.';
}

// Captures the draft new-scenario form's current raw field values (not parsed/validated — a
// mid-edit body that's temporarily invalid JSON is still worth preserving) so switching away from
// the draft tab and back doesn't silently blank it. Single-step only — see the module-level comment
// on newScenarioDrafts.
function snapshotNewScenarioDraft(tabId) {
  newScenarioDrafts[tabId] = {
    id: document.getElementById('modal-id').value,
    description: document.getElementById('modal-description').value,
    dependsOn: [...dependsOnItems],
    skip: skipChecked,
    method: document.getElementById('modal-method').value,
    path: document.getElementById('modal-path').value,
    templateName: activeTemplateName || null,
    bodyText: bodyEditor.getValue(),
    headerRows: scenarioHeaderRows.map((r) => ({ ...r })),
    assertionText: assertionCodeEditor.getValue(),
  };
}

async function restoreNewScenarioDraft(draft) {
  document.getElementById('modal-id').value = draft.id;
  document.getElementById('modal-description').value = draft.description;
  document.getElementById('modal-error').textContent = '';

  dependsOnItems = [...draft.dependsOn];
  skipChecked = draft.skip;
  document.getElementById('config-skip').checked = skipChecked;
  renderDependsOn();

  usingStepsMode = false;
  setStepsModeUi(false);
  document.getElementById('step-error').style.display = 'none';

  document.getElementById('modal-method').value = draft.method;
  updateMethodColor();
  document.getElementById('modal-path').value = draft.path;
  document.getElementById('request-url-base').textContent = currentSuite?.baseUrl ?? '';

  const templateSelect = document.getElementById('modal-template');
  templateSelect.innerHTML = templateSelectOptionsHtml();
  activeTemplateName = draft.templateName ?? NO_TEMPLATE;
  templateSelect.value = activeTemplateName;
  updateBodyModeUi();
  // Re-fetch the template so baseTemplateContent is correct for override-diffing on save, but keep
  // showing the draft's own saved text rather than the freshly-resolved template — those can differ
  // if the user had edited the body before navigating away.
  baseTemplateContent = activeTemplateName ? await api.getTemplate(currentSuiteName, activeTemplateName).catch(() => null) : null;
  bodyEditor.setValue(draft.bodyText);

  assertionCodeEditor.setValue(draft.assertionText);

  const sharedNames = getSharedNames();
  document.getElementById('modal-shared-list').textContent = sharedNames.length
    ? `Available in this suite: ${sharedNames.map((n) => `shared.${n}()`).join(', ')}`
    : 'No shared assertions defined yet for this suite — add one in Suite settings.';

  scenarioHeaderRows = draft.headerRows;
  renderKeyValueRows(document.getElementById('modal-headers'), scenarioHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
    onChange: updateTabCounts,
  });

  updateSetupHint();
  updateTabCounts();
  bodyEditor.refresh();
  assertionCodeEditor.refresh();
}

async function loadConfigForm() {
  const existing = selectedScenarioId ? currentSuite.scenarios.find((s) => s.id === selectedScenarioId) : null;
  editingIndex = existing ? currentSuite.scenarios.indexOf(existing) : null;

  if (templateNames.length === 0) templateNames = await api.getTemplates(currentSuiteName);

  const draft = pendingNewScenarioDraft;
  pendingNewScenarioDraft = null;
  if (!existing && draft) {
    await restoreNewScenarioDraft(draft);
    return;
  }

  document.getElementById('modal-id').value = existing?.id ?? '';
  document.getElementById('modal-description').value = existing?.description ?? '';
  document.getElementById('modal-error').textContent = '';

  dependsOnItems = [...(existing?.dependsOn ?? [])];
  skipChecked = existing?.skip === true;
  document.getElementById('config-skip').checked = skipChecked;
  renderDependsOn();

  formDirty = false;
  updateSaveIndicator();

  usingStepsMode = Array.isArray(existing?.steps);
  setStepsModeUi(usingStepsMode);

  if (usingStepsMode) {
    stepsDraft = existing.steps.map((s) => structuredClone(s));
    activeStepIndex = 0;
    renderStepTabs();
    await loadStepIntoEditor(activeStepIndex);
  } else if (existing) {
    await loadStepFormFields(existing);
  } else {
    // Brand-new single-step scenario — default the template picker to the first available
    // template, same as before this was unified with the per-step editor.
    await loadStepFormFields({ request: { template: templateNames[0] } });
  }
}

// Shows/hides the multi-step-only UI (step tabs, step name, capture, remove-step) around the one
// shared request/response editor. A single-step scenario is just "one implicit step" edited by the
// exact same form — this only toggles the chrome around it.
function setStepsModeUi(stepsMode) {
  document.getElementById('step-tabs-bar').style.display = stepsMode ? '' : 'none';
  document.getElementById('step-name-row').style.display = stepsMode ? '' : 'none';
  document.getElementById('step-capture-row').style.display = stepsMode ? '' : 'none';
  document.getElementById('add-step-button').style.display = stepsMode ? 'none' : '';
  document.getElementById('step-actions-row').style.display = stepsMode ? '' : 'none';
}

// Populates the shared request/response form from one step-shaped object — either a scenario's own
// top-level {request, expect} (single-step/legacy shape) or one entry of stepsDraft (multi-step).
// `name`/`capture` only exist on real steps, so those two fields are only touched in steps mode.
async function loadStepFormFields(step) {
  document.getElementById('step-error').style.display = 'none';

  if (usingStepsMode) {
    document.getElementById('step-name').value = step.name ?? '';
    stepCaptureRows = headersToRows(step.capture);
    renderKeyValueRows(document.getElementById('step-capture'), stepCaptureRows, {
      keyPlaceholder: 'Variable name',
      valuePlaceholder: 'e.g. response.body.token',
    });
  }

  document.getElementById('modal-method').value = step.request?.method ?? 'POST';
  updateMethodColor();
  document.getElementById('modal-path').value = step.request?.path ?? '';
  document.getElementById('request-url-base').textContent = currentSuite?.baseUrl ?? '';

  const templateSelect = document.getElementById('modal-template');
  templateSelect.innerHTML = templateSelectOptionsHtml();
  activeTemplateName = step.request?.template ?? NO_TEMPLATE;
  templateSelect.value = activeTemplateName;
  updateBodyModeUi();

  assertionCodeEditor.setValue(step.expect?.assertionCode ?? '');

  const sharedNames = getSharedNames();
  document.getElementById('modal-shared-list').textContent = sharedNames.length
    ? `Available in this suite: ${sharedNames.map((n) => `shared.${n}()`).join(', ')}`
    : 'No shared assertions defined yet for this suite — add one in Suite settings.';

  if (activeTemplateName) await loadTemplateIntoBody(activeTemplateName, step.request?.overrides);
  else loadLiteralBody(step.request?.body);

  scenarioHeaderRows = headersToRows(step.request?.headers);
  renderKeyValueRows(document.getElementById('modal-headers'), scenarioHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
    onChange: updateTabCounts,
  });

  updateSetupHint();
  updateTabCounts();

  bodyEditor.refresh();
  assertionCodeEditor.refresh();
}

document.getElementById('modal-method').addEventListener('change', updateMethodColor);

function renderDependsOn() {
  const container = document.getElementById('config-dependson');
  container.innerHTML = dependsOnItems
    .map(
      (id, i) =>
        `<span class="tag"><span class="tag-jump" data-jump-dep="${escapeHtml(id)}">${escapeHtml(id)}</span><button data-remove-dep="${i}">x</button></span>`
    )
    .join('');
  container.querySelectorAll('[data-jump-dep]').forEach((el) => {
    el.addEventListener('click', (e) => {
      openItem({ type: 'scenario', suiteName: currentSuiteName, scenarioId: el.dataset.jumpDep }, { newTab: e.metaKey || e.ctrlKey });
    });
  });
  container.querySelectorAll('[data-remove-dep]').forEach((btn) => {
    btn.addEventListener('click', () => {
      dependsOnItems.splice(Number(btn.dataset.removeDep), 1);
      renderDependsOn();
    });
  });

  const select = document.getElementById('config-dependson-add');
  const otherIds = (currentSuite?.scenarios ?? [])
    .map((s) => s.id)
    .filter((id) => id !== selectedScenarioId && !dependsOnItems.includes(id));
  select.innerHTML =
    '<option value="">+ depends on…</option>' +
    otherIds.map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`).join('');
}

document.getElementById('config-dependson-add').addEventListener('change', (e) => {
  if (e.target.value) {
    dependsOnItems.push(e.target.value);
    e.target.value = '';
    renderDependsOn();
  }
});

document.getElementById('config-skip').addEventListener('change', (e) => {
  skipChecked = e.target.checked;
});

// A connected stepper (numbered pills + arrow connectors), not a plain tab strip — the point of
// multi-step is that these run in this exact order, one after another, which a generic tab strip
// (indistinguishable from Body/Headers/Tests just above it) didn't communicate at all.
function renderStepTabs() {
  const container = document.getElementById('step-tabs-bar');
  container.innerHTML =
    stepsDraft
      .map(
        (s, i) => `
          ${i > 0 ? '<span class="step-connector">→</span>' : ''}
          <button type="button" class="step-pill${i === activeStepIndex ? ' active' : ''}" data-step-tab="${i}">
            <span class="step-pill-num">${i + 1}</span>${escapeHtml(s.name || `Step ${i + 1}`)}
          </button>`
      )
      .join('') + `<button type="button" class="step-pill-add" id="add-step-inline-button" title="Add another step">+</button>`;
  container.querySelectorAll('[data-step-tab]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!saveActiveStepFromEditor()) return;
      activeStepIndex = Number(btn.dataset.stepTab);
      renderStepTabs();
      await loadStepIntoEditor(activeStepIndex);
    });
  });
  document.getElementById('add-step-inline-button').addEventListener('click', async () => {
    if (!saveActiveStepFromEditor()) return;
    stepsDraft.push({
      name: `Step ${stepsDraft.length + 1}`,
      request: { method: 'POST', path: '', body: {} },
      expect: {},
    });
    activeStepIndex = stepsDraft.length - 1;
    renderStepTabs();
    await loadStepIntoEditor(activeStepIndex);
  });
}

async function loadStepIntoEditor(index) {
  await loadStepFormFields(stepsDraft[index]);
}

// Reads the shared form's current fields back into stepsDraft[activeStepIndex] — same request/expect
// builder the single-step save path uses, plus the two step-only fields (name, capture). Only a
// malformed request body can fail here (shown inline, same spot switch-tab/remove/save all check).
function saveActiveStepFromEditor() {
  const errorEl = document.getElementById('step-error');
  let editedBody;
  try {
    editedBody = JSON.parse(bodyEditor.getValue());
  } catch (err) {
    errorEl.textContent = `Request body is not valid JSON: ${err.message}`;
    errorEl.style.display = 'block';
    return false;
  }
  const { request, expect } = buildRequestAndExpectFromSingleStepForm(editedBody);
  const step = { request, expect };
  const name = document.getElementById('step-name').value.trim();
  if (name) step.name = name;
  const capture = rowsToHeaders(stepCaptureRows);
  if (Object.keys(capture).length > 0) step.capture = capture;

  stepsDraft[activeStepIndex] = step;
  errorEl.style.display = 'none';
  return true;
}

document.getElementById('step-remove-button').addEventListener('click', async () => {
  if (stepsDraft.length <= 1) {
    setStatus('A scenario needs at least one step. Delete the whole scenario instead if you want to remove it.', true);
    return;
  }
  stepsDraft.splice(activeStepIndex, 1);
  activeStepIndex = Math.max(0, activeStepIndex - 1);
  renderStepTabs();
  await loadStepIntoEditor(activeStepIndex);
});

document.getElementById('add-step-button').addEventListener('click', async () => {
  let editedBody;
  try {
    editedBody = JSON.parse(bodyEditor.getValue());
  } catch {
    editedBody = {};
  }
  const { request, expect } = buildRequestAndExpectFromSingleStepForm(editedBody);

  stepsDraft = [
    { name: 'Step 1', request, expect },
    { name: 'Step 2', request: { method: 'POST', path: '', body: {} }, expect: {} },
  ];
  activeStepIndex = 0;
  usingStepsMode = true;
  setStepsModeUi(true);
  renderStepTabs();
  await loadStepIntoEditor(0);
});

function updateSetupHint() {
  const hasChecks = assertionCodeEditor.getValue().trim().length > 0;
  document.getElementById('setup-scenario-hint').style.display = hasChecks ? 'none' : 'block';
}

// Colors the method select by its current value (Postman's colored-verb convention) — GET/POST/
// PUT/DELETE each get their own accent so the request's method reads at a glance.
function updateMethodColor() {
  const select = document.getElementById('modal-method');
  select.className = `method-select method-${select.value}`;
}

// A rough "how many checks does this have" count — counts assert(...)/assert.log*(...) call sites
// in the (unexecuted) source text. Not a substitute for actually running it, just an at-a-glance
// tab badge like Postman's own test-script count.
function countAssertionCalls(code) {
  const matches = code?.match(/\bassert(\.\w+)?\s*\(/g);
  return matches ? matches.length : 0;
}

function updateTabCounts() {
  const headerCount = scenarioHeaderRows.filter((r) => r.key.trim()).length;
  const headersBadge = document.getElementById('subtab-headers-count');
  headersBadge.textContent = String(headerCount);
  headersBadge.style.display = headerCount > 0 ? '' : 'none';

  const assertCount = countAssertionCalls(assertionCodeEditor.getValue());
  const testsBadge = document.getElementById('subtab-tests-count');
  testsBadge.textContent = String(assertCount);
  testsBadge.style.display = assertCount > 0 ? '' : 'none';
}

document.getElementById('modal-template').addEventListener('change', async (e) => {
  if (e.target.value === NEW_TEMPLATE_OPTION) {
    await createTemplateFromCurrentBody(e.target);
    return;
  }
  activeTemplateName = e.target.value;
  updateBodyModeUi();
  if (activeTemplateName) await loadTemplateIntoBody(activeTemplateName, null);
  else loadLiteralBody(null);
});

// "+ New template…" in the dropdown — creates a real templates/<name>.json file, seeded from
// whatever's currently in the Body editor (so the natural flow is: build up a request body for one
// scenario, then decide to extract it into a suite-wide template), and switches this
// scenario/step to use it. Reverts the <select> back to whatever was active if the user cancels.
async function createTemplateFromCurrentBody(selectEl) {
  const name = await promptDialog('New template name (saved as templates/<name>.json):', {
    validate: (value) => {
      if (!value) return 'Name is required.';
      if (!/^[a-zA-Z0-9_-]+$/.test(value)) return 'Only letters, numbers, dashes, and underscores are allowed.';
      if (templateNames.includes(`${value}.json`)) return `"${value}.json" already exists.`;
      return null;
    },
  });
  if (!name) {
    selectEl.value = activeTemplateName;
    return;
  }

  const fileName = `${name}.json`;
  let seedContent;
  try {
    seedContent = JSON.parse(bodyEditor.getValue());
  } catch {
    seedContent = {};
  }

  try {
    await api.saveTemplate(currentSuiteName, fileName, seedContent);
  } catch (err) {
    document.getElementById('modal-error').textContent = `Failed to create template: ${err.message}`;
    selectEl.value = activeTemplateName;
    return;
  }

  templateNames = [...templateNames, fileName].sort();
  const cached = suiteDataCache[currentSuiteName];
  if (cached) cached.templateNames = templateNames;

  activeTemplateName = fileName;
  baseTemplateContent = seedContent;
  selectEl.innerHTML = templateSelectOptionsHtml();
  selectEl.value = activeTemplateName;
  updateBodyModeUi();
  setStatus(`Created template "${fileName}".`);
}

document.getElementById('reset-body-button').addEventListener('click', () => {
  if (baseTemplateContent) bodyEditor.setValue(JSON.stringify(baseTemplateContent, null, 2));
});

// Overwrites the ACTIVE template's own stored content with whatever's currently in the Body editor
// — the missing half of "Reset to template" (which only ever reads from the template). Affects
// every scenario/step using this template, so confirm first, same as deleting a shared assertion.
document.getElementById('save-as-template-button').addEventListener('click', async () => {
  if (!activeTemplateName) return;
  let content;
  try {
    content = JSON.parse(bodyEditor.getValue());
  } catch (err) {
    document.getElementById('modal-error').textContent = `Body is not valid JSON: ${err.message}`;
    return;
  }
  const ok = await confirmDialog(
    `Overwrite template "${activeTemplateName}" with the current body? Every scenario/step using it will see the new base content (their own overrides still apply on top).`,
    'Overwrite'
  );
  if (!ok) return;
  try {
    await api.saveTemplate(currentSuiteName, activeTemplateName, content);
    baseTemplateContent = content;
    setStatus(`Updated template "${activeTemplateName}".`);
  } catch (err) {
    setStatus(`Failed to update template: ${err.message}`, true);
  }
});

document.getElementById('add-header-row-modal').addEventListener('click', () => {
  scenarioHeaderRows.push({ key: '', value: '' });
  renderKeyValueRows(document.getElementById('modal-headers'), scenarioHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
    onChange: updateTabCounts,
  });
});

document.getElementById('add-capture-row-modal').addEventListener('click', () => {
  stepCaptureRows.push({ key: '', value: '' });
  renderKeyValueRows(document.getElementById('step-capture'), stepCaptureRows, {
    keyPlaceholder: 'Variable name',
    valuePlaceholder: 'e.g. response.body.token',
  });
});

document.getElementById('scenario-cancel').addEventListener('click', () => {
  loadConfigForm();
});

// The floating API reference panel (see .api-reference[open] .api-reference-body in autotest.css)
// closes via this explicit button, in addition to <details>'s native click-the-summary-again
// toggle — deliberately no click-outside-to-close, so it can stay open while editing.
document.querySelector('[data-close-api-reference]').addEventListener('click', () => {
  document.querySelector('.api-reference').open = false;
});

function buildRequestAndExpectFromSingleStepForm(editedBody) {
  const assertionCode = assertionCodeEditor.getValue().trim() || undefined;
  const request = {
    method: document.getElementById('modal-method').value,
    path: document.getElementById('modal-path').value.trim(),
    headers: rowsToHeaders(scenarioHeaderRows),
  };
  if (activeTemplateName) {
    request.template = activeTemplateName;
    request.overrides = diffToOverrides(baseTemplateContent, editedBody);
  } else {
    request.body = editedBody;
  }
  return {
    request,
    expect: { assertionCode },
  };
}

document.getElementById('scenario-save').addEventListener('click', async () => {
  const errorEl = document.getElementById('modal-error');
  errorEl.textContent = '';

  const scenario = {
    id: document.getElementById('modal-id').value.trim(),
    description: document.getElementById('modal-description').value.trim(),
  };
  if (dependsOnItems.length > 0) scenario.dependsOn = [...dependsOnItems];
  if (skipChecked) scenario.skip = true;

  if (usingStepsMode) {
    if (!saveActiveStepFromEditor()) return;
    scenario.steps = stepsDraft;
  } else {
    let editedBody;
    try {
      editedBody = JSON.parse(bodyEditor.getValue());
    } catch (err) {
      errorEl.textContent = `Request body is not valid JSON: ${err.message}`;
      return;
    }
    Object.assign(scenario, buildRequestAndExpectFromSingleStepForm(editedBody));
  }

  const backup = structuredClone(currentSuite);
  const wasNew = editingIndex === null;
  if (editingIndex !== null) currentSuite.scenarios[editingIndex] = scenario;
  else currentSuite.scenarios.push(scenario);

  try {
    await persist();
    setStatus(`Saved ${scenario.id}.`);
    selectedScenarioId = scenario.id;
    isCreatingNew = false;
    renderScenarioList();
    if (wasNew) {
      delete newScenarioDrafts[tabId({ type: 'newScenario', suiteName: currentSuiteName })];
      await openItem({ type: 'scenario', suiteName: currentSuiteName, scenarioId: scenario.id }, { newTab: false });
    } else {
      renderDetail();
    }
  } catch (err) {
    currentSuite = backup;
    errorEl.textContent = err.body?.errors ? err.body.errors.join('\n') : err.message;
  }
});

document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.key !== 'Enter') return;
  if (document.getElementById('config-form').style.display === 'none') return;
  e.preventDefault();
  document.getElementById('scenario-save').click();
});

// ---------- Shared-assertion snippet editor ----------

let editingSnippetName = null;

function openSnippetEditor(name) {
  editingSnippetName = name;
  document.getElementById('snippet-name-input').value = name;
  snippetCodeEditor.setValue(currentSuite.sharedAssertions[name] ?? "assert(response.status).toBe(200);");
  document.getElementById('snippet-error').textContent = '';
  snippetEditorOverlay.style.display = 'flex';
  snippetCodeEditor.refresh();
  snippetCodeEditor.focus();
}

function closeSnippetEditor() {
  snippetEditorOverlay.style.display = 'none';
}

document.getElementById('snippet-cancel').addEventListener('click', closeSnippetEditor);

document.getElementById('snippet-save').addEventListener('click', async () => {
  const errorEl = document.getElementById('snippet-error');

  const newName = document.getElementById('snippet-name-input').value.trim();
  if (!newName) {
    errorEl.textContent = 'Name is required.';
    return;
  }
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(newName)) {
    errorEl.textContent = `"${newName}" isn't a valid name.`;
    return;
  }
  const renaming = newName !== editingSnippetName;
  if (renaming && currentSuite.sharedAssertions?.[newName] !== undefined) {
    errorEl.textContent = `"${newName}" already exists.`;
    return;
  }

  const backup = structuredClone(currentSuite);
  if (renaming) delete currentSuite.sharedAssertions[editingSnippetName];
  currentSuite.sharedAssertions[newName] = snippetCodeEditor.getValue();
  try {
    await persist();
    errorEl.textContent = '';
    editingSnippetName = newName;
    closeSnippetEditor();
    renderSharedAssertions();
  } catch (err) {
    currentSuite = backup;
    errorEl.textContent = err.body?.errors ? err.body.errors.join('\n') : err.message;
  }
});

// ============================================================================
// History tab: global runs list (filterable by suite) -> one run's scenario table -> scenario
// detail popup panel. Also backs the standalone "historyRun" tab (same render target/state — only
// one tab is ever visible, so there's no conflict reusing it; see loadTabContent).
// ============================================================================

function formatRunTimestamp(iso) {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function loadGlobalHistory() {
  const filterSelect = document.getElementById('history-suite-filter');
  const suiteNames = suiteList.map((s) => s.name).sort();
  const previousValue = historySuiteFilter;
  filterSelect.innerHTML =
    '<option value="">All suites</option>' + suiteNames.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  filterSelect.value = suiteNames.includes(previousValue) ? previousValue : '';
  historySuiteFilter = filterSelect.value;

  const { entries, nextCursor } = await api.getHistory({ suite: historySuiteFilter || undefined, limit: 50 });
  historyAllRuns = entries;
  historyNextCursor = nextCursor;

  historySubView = 'runs';
  document.getElementById('history-runs-level').style.display = 'block';
  document.getElementById('history-run-level').style.display = 'none';
  renderHistoryRunsList();
}

document.getElementById('history-suite-filter').addEventListener('change', (e) => {
  historySuiteFilter = e.target.value;
  loadGlobalHistory();
});

document.getElementById('history-load-more').addEventListener('click', async () => {
  const { entries, nextCursor } = await api.getHistory({
    suite: historySuiteFilter || undefined,
    limit: 50,
    before: historyNextCursor,
  });
  historyAllRuns = [...historyAllRuns, ...entries];
  historyNextCursor = nextCursor;
  renderHistoryRunsList();
});

function runRowHtml(run) {
  const counts = run.counts ?? {};
  return `
    <tr class="clickable" data-file="${escapeHtml(run.fileName)}" data-suite="${escapeHtml(run.suite)}">
      <td class="scenario-id-cell">${escapeHtml(run.suite)}</td>
      <td>${formatRunTimestamp(run.startedAt)}</td>
      <td>${run.total}</td>
      <td class="count-pass">${counts.pass ?? 0}</td>
      <td class="count-fail">${counts.fail ?? 0}</td>
      <td class="count-error">${counts.error ?? 0}</td>
    </tr>`;
}

function renderHistoryRunsList() {
  const runsBody = document.getElementById('runs-body');
  const runsEmptyState = document.getElementById('results-empty-state');
  const loadMoreBtn = document.getElementById('history-load-more');
  loadMoreBtn.style.display = historyNextCursor ? 'block' : 'none';
  if (historyAllRuns.length === 0) {
    runsBody.innerHTML = '';
    runsEmptyState.style.display = 'flex';
    return;
  }
  runsEmptyState.style.display = 'none';
  runsBody.innerHTML = historyAllRuns.map(runRowHtml).join('');
  runsBody.querySelectorAll('tr[data-file]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey) {
        openItem({ type: 'historyRun', suiteName: row.dataset.suite, runFile: row.dataset.file }, { newTab: true });
      } else {
        openRunDetail(row.dataset.suite, row.dataset.file);
      }
    });
  });
}

async function openRunDetail(suiteName, fileName) {
  currentRunSuite = suiteName;
  currentRunFile = fileName;
  currentRunData = await api.getResult(suiteName, fileName);
  historyOnlyFailures = false;
  historyRunFilterText = '';
  document.getElementById('history-run-filter').value = '';
  document.getElementById('history-only-failures').checked = false;
  closeHistoryScenarioPanel();
  renderRunSummary();
  renderHistoryScenarioList();
  historySubView = 'run';
  document.getElementById('history-runs-level').style.display = 'none';
  document.getElementById('history-run-level').style.display = 'flex';
}

function renderRunSummary() {
  const run = currentRunData;
  const counts = {};
  run.results.forEach((r) => { counts[r.status] = (counts[r.status] ?? 0) + 1; });
  document.getElementById('history-run-summary').textContent =
    `${escapeHtml(currentRunSuite)} — ${formatRunTimestamp(run.startedAt)} — ${run.results.length} total, ${counts.pass ?? 0} pass, ` +
    `${counts.fail ?? 0} fail, ${counts.error ?? 0} error, ${counts.skipped ?? 0} skipped`;
}

function historyScenarioRowHtml(result) {
  const selected = result.id === selectedHistoryScenarioId ? ' selected' : '';
  return `
    <tr class="clickable${selected}" data-id="${escapeHtml(result.id)}">
      <td class="scenario-id-cell"><span class="status-dot ${result.status}"></span>${escapeHtml(result.id)}</td>
      <td>${escapeHtml(result.description ?? '')}</td>
      <td>${statusBadge(result.status)}</td>
      <td>${result.durationMs != null ? `${result.durationMs} ms` : ''}</td>
    </tr>`;
}

function renderHistoryScenarioList() {
  const listEl = document.getElementById('history-scenario-list');
  const emptyEl = document.getElementById('history-run-empty-state');
  const filter = parseFilter(historyRunFilterText);
  const visible = currentRunData.results.filter((r) => {
    if (!matchesFilter(r.id, filter)) return false;
    if (historyOnlyFailures && r.status !== 'fail' && r.status !== 'error') return false;
    return true;
  });
  if (visible.length === 0) {
    listEl.innerHTML = '';
    emptyEl.style.display = 'flex';
    return;
  }
  emptyEl.style.display = 'none';
  listEl.innerHTML = visible.map(historyScenarioRowHtml).join('');
  listEl.querySelectorAll('[data-id]').forEach((row) => {
    row.addEventListener('click', () => openHistoryScenarioDetail(row.dataset.id));
  });
}

document.getElementById('history-run-filter').addEventListener('input', (e) => {
  historyRunFilterText = e.target.value;
  renderHistoryScenarioList();
});

document.getElementById('history-only-failures').addEventListener('change', (e) => {
  historyOnlyFailures = e.target.checked;
  renderHistoryScenarioList();
});

document.getElementById('history-back-to-runs').addEventListener('click', () => {
  const activeTab = openTabs.find((t) => t.id === activeTabId);
  if (activeTab?.type === 'historyRun') {
    // A standalone run tab has no runs list of its own to reset back to in place — hop to the main
    // History tab instead (opens it if not already open, activates it if it is).
    openItem({ type: 'history' }, { newTab: false });
    return;
  }
  currentRunFile = null;
  currentRunData = null;
  selectedHistoryScenarioId = null;
  disposeReadOnlyEditors(activeHistoryEditors);
  activeHistoryEditors = [];
  historySubView = 'runs';
  document.getElementById('history-runs-level').style.display = 'block';
  document.getElementById('history-run-level').style.display = 'none';
});

function historyStepDetailHtml(step, withHeading) {
  const heading = withHeading
    ? `<p class="row"><span>${statusBadge(step.status)}</span><span class="summary-line">${step.durationMs != null ? `${step.durationMs} ms` : ''}</span></p>`
    : '';
  return `
    ${heading}
    ${step.reason ? `<p class="hint" style="color:var(--fail);">${escapeHtml(step.reason)}</p>` : ''}
    ${assertsListHtml(step.asserts)}
    <h2 style="margin-top:0;">Request</h2>
    ${jsonViewerHtml(step.request)}
    <h2>Response</h2>
    ${jsonViewerHtml(step.response)}
    <h2>Matched log lines</h2>
    <pre>${escapeHtml((step.matchedLogLines ?? []).join('\n') || '(none)')}</pre>`;
}

function openHistoryScenarioDetail(id) {
  selectedHistoryScenarioId = id;
  const result = currentRunData.results.find((r) => r.id === id);
  renderHistoryScenarioList();

  document.getElementById('history-scenario-title').textContent = result.id;
  document.getElementById('history-scenario-desc').textContent = result.description ?? '';
  document.getElementById('history-scenario-badges').innerHTML =
    statusBadge(result.status) + (result.durationMs != null ? `<span class="summary-line">${result.durationMs} ms</span>` : '');

  const detailEl = document.getElementById('history-scenario-detail');
  renderResultInto(
    detailEl,
    result,
    historyStepDetailHtml,
    { get: () => activeHistoryEditors, set: (e) => (activeHistoryEditors = e) },
    { singleStepHeading: false } // status/duration already shown in the panel header above
  );

  document.getElementById('history-run-split').classList.add('has-detail');
  document.getElementById('history-scenario-panel').style.display = 'block';
}

function closeHistoryScenarioPanel() {
  selectedHistoryScenarioId = null;
  disposeReadOnlyEditors(activeHistoryEditors);
  activeHistoryEditors = [];
  document.getElementById('history-run-split').classList.remove('has-detail');
  document.getElementById('history-scenario-panel').style.display = 'none';
}

document.getElementById('history-scenario-close').addEventListener('click', () => {
  closeHistoryScenarioPanel();
  renderHistoryScenarioList();
});

// ---------- HistoryRun standalone tab: one specific run, opened directly ----------

// ---------- Docs: syntax-highlight the static example snippets in the API reference ----------
// Hand-rolled rather than pulling in a library — the snippets are small, fixed, known-JS-only text,
// and reusing CodeMirror here would mean juggling textarea->editor lifecycle (mount/refresh/dispose)
// for content that never changes, purely for display. Token classes (tok-keyword/variable/property/
// number/string/operator/atom/comment) and their colors in autotest.css were lifted directly from
// the live assertion-code editor's own material-darker theme, so these look like the same language.

const JS_KEYWORDS = new Set([
  'await', 'async', 'return', 'new', 'typeof', 'function', 'const', 'let', 'var',
  'if', 'else', 'throw', 'in', 'of', 'instanceof', 'void', 'delete', 'yield',
]);
const JS_ATOMS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
const OPERATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '=>', '+', '-', '*', '/', '%', '<', '>', '=', '!'];

function highlightJsSnippet(code) {
  let html = '';
  let i = 0;
  const n = code.length;

  while (i < n) {
    const ch = code[i];

    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      const stop = nl === -1 ? n : nl;
      html += `<span class="tok-comment">${escapeHtml(code.slice(i, stop))}</span>`;
      i = stop;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < n && code[j] !== ch) j += code[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, n);
      html += `<span class="tok-string">${escapeHtml(code.slice(i, j))}</span>`;
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < n && /[0-9.]/.test(code[j])) j++;
      html += `<span class="tok-number">${escapeHtml(code.slice(i, j))}</span>`;
      i = j;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
      const word = code.slice(i, j);
      const isProperty = code[i - 1] === '.';
      const cls = isProperty ? 'tok-property' : JS_KEYWORDS.has(word) ? 'tok-keyword' : JS_ATOMS.has(word) ? 'tok-atom' : 'tok-variable';
      html += `<span class="${cls}">${escapeHtml(word)}</span>`;
      i = j;
      continue;
    }

    const op = OPERATORS.find((o) => code.startsWith(o, i));
    if (op) {
      html += `<span class="tok-operator">${escapeHtml(op)}</span>`;
      i += op.length;
      continue;
    }

    html += escapeHtml(ch);
    i++;
  }
  return html;
}

function highlightDocSnippets() {
  document.querySelectorAll('.api-reference-body pre code').forEach((el) => {
    el.innerHTML = highlightJsSnippet(el.textContent);
  });
}

// ---------- Init ----------

highlightDocSnippets();
restoreFromUrl();
