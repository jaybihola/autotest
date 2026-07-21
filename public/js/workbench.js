// ---------- Shared state ----------

const suiteSwitcher = document.getElementById('suite-switcher');
const scenarioList = document.getElementById('scenario-list');
const emptyState = document.getElementById('empty-state');
const snippetEditor = document.getElementById('snippet-editor');
const workbenchGrid = document.getElementById('workbench-grid');

let currentSuiteName = null;
let currentSuite = null;
let templateNames = [];
let suiteHeaderRows = [];
let resultsById = {};
let currentFilter = undefined;
let selectedScenarioId = null;
let isCreatingNew = false; // true while the Request pane is showing a not-yet-saved draft scenario
let activeRequestSubTab = 'body'; // 'body' | 'headers' | 'tests'
let viewMode = 'scenario'; // 'scenario' | 'history' — which center-pane mode is showing
let inFlightScenarioId = null; // the scenario currently being sent/awaited during a run, or null
let dependsOnItems = []; // current scenario's dependsOn draft (array of other scenario ids)
let skipChecked = false; // current scenario's skip draft
let usingStepsMode = false; // true when the selected/draft scenario has a "steps" array
let stepsDraft = []; // step objects being edited, only meaningful when usingStepsMode
let activeStepIndex = 0;

const bodyEditor = attachJsonEditor(document.getElementById('modal-body'));
const assertionCodeEditor = attachJsEditor(document.getElementById('modal-assertion-code'));
const snippetCodeEditor = attachJsEditor(document.getElementById('snippet-code'));
const stepEditor = attachJsonEditor(document.getElementById('step-body'));

const getSharedNames = () => Object.keys(currentSuite?.sharedAssertions ?? {});
attachAssertionAutocomplete(assertionCodeEditor, getSharedNames);
attachAssertionAutocomplete(snippetCodeEditor, getSharedNames);
// Keeps the Tests tab's "setup scenario" hint in sync as assertion code is typed — see
// updateSetupHint() below, which also reacts to logContains/logNotContains tag edits.
assertionCodeEditor.on('change', () => updateSetupHint());

function setStatus(text, isError = false) {
  const runStatus = document.getElementById('run-status');
  runStatus.textContent = text;
  runStatus.style.color = isError ? 'var(--fail)' : 'var(--text-dim)';
}

function escapeHtml(str) {
  return str.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

async function persist() {
  await api.saveSuite(currentSuiteName, currentSuite);
}

// ---------- sessionStorage — restores selected suite + filter text across a real page refresh ----------

const STORAGE_KEY = 'autotest.workbenchState';

function saveUiState(partial) {
  const current = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '{}');
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, ...partial }));
}

function loadUiState() {
  try {
    return JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '{}');
  } catch {
    return {};
  }
}

// ---------- Right-pane collapse ----------

document.getElementById('toggle-right-pane').addEventListener('click', () => {
  workbenchGrid.classList.toggle('right-collapsed');
});

// ---------- Minimal dot-path engine (mirrors lib/templateEngine.js — see PLAN.md §5.3) ----------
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

// Inverse of applyOverrides — lets the scenario editor show/edit the full resolved body while the
// suite file still stores just the diff against the shared template (PLAN.md §5.3/§7).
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

// ---------- glob filter (drives both the visible scenario list and the Run target scope) ----------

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

function renderKeyValueRows(container, rows, { keyPlaceholder, valuePlaceholder }) {
  container.innerHTML = rows
    .map(
      (row, i) => `
      <div class="row" data-row="${i}">
        <input type="text" class="kv-key" placeholder="${keyPlaceholder}" value="${escapeHtml(row.key).replace(/"/g, '&quot;')}" size="20" />
        <input type="text" class="kv-value" placeholder="${valuePlaceholder}" value="${escapeHtml(row.value).replace(/"/g, '&quot;')}" size="24" />
        <button class="secondary" data-remove-row="${i}">x</button>
      </div>`
    )
    .join('');
  container.querySelectorAll('[data-row]').forEach((rowEl, i) => {
    rowEl.querySelector('.kv-key').addEventListener('input', (e) => (rows[i].key = e.target.value));
    rowEl.querySelector('.kv-value').addEventListener('input', (e) => (rows[i].value = e.target.value));
  });
  container.querySelectorAll('[data-remove-row]').forEach((btn) => {
    btn.addEventListener('click', () => {
      rows.splice(Number(btn.dataset.removeRow), 1);
      renderKeyValueRows(container, rows, { keyPlaceholder, valuePlaceholder });
    });
  });
}

function renderTags(container, items, onChange) {
  container.innerHTML =
    items.map((item, i) => `<span class="tag">${escapeHtml(item)}<button data-remove-tag="${i}">x</button></span>`).join('') +
    `<input type="text" class="tag-new-input" placeholder="add + Enter" size="20" />`;
  container.querySelectorAll('[data-remove-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      items.splice(Number(btn.dataset.removeTag), 1);
      renderTags(container, items, onChange);
      onChange?.();
    });
  });
  const input = container.querySelector('.tag-new-input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && input.value.trim()) {
      items.push(input.value.trim());
      renderTags(container, items, onChange);
      container.querySelector('.tag-new-input').focus();
      onChange?.();
    }
  });
}

// ---------- Suite loading / settings ----------

function renderSuiteSwitcher(suites, activeName) {
  suiteSwitcher.innerHTML = suites
    .map(
      (s) =>
        `<button class="suite-pill${s.name === activeName ? ' active' : ''}" data-suite="${escapeHtml(s.name)}">${escapeHtml(s.displayName ?? s.name)}</button>`
    )
    .join('');
  suiteSwitcher.querySelectorAll('[data-suite]').forEach((btn) => {
    btn.addEventListener('click', () => loadSuite(btn.dataset.suite));
  });
}

async function loadSuites(selectName) {
  const suites = await api.getSuites();
  const restored = selectName ?? loadUiState().suiteName;
  const activeName = restored && suites.some((s) => s.name === restored) ? restored : suites[0]?.name;
  renderSuiteSwitcher(suites, activeName);
  if (activeName) await loadSuite(activeName);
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
      <div class="row" data-shared="${escapeHtml(name)}">
        <span class="tag">${escapeHtml(name)}</span>
        <button class="secondary" data-edit-shared="${escapeHtml(name)}">Edit code</button>
        <button class="danger" data-delete-shared="${escapeHtml(name)}">Delete</button>
      </div>`
    )
    .join('');
  container.querySelectorAll('[data-edit-shared]').forEach((btn) => {
    btn.addEventListener('click', () => openSnippetEditor(btn.dataset.editShared));
  });
  container.querySelectorAll('[data-delete-shared]').forEach((btn) => {
    btn.addEventListener('click', () => deleteSharedAssertion(btn.dataset.deleteShared));
  });
}

async function deleteSharedAssertion(name) {
  if (!confirm(`Delete shared assertion "${name}"? Any scenario referencing it will start failing with an error.`)) return;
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
  const name = prompt('Shared assertion name (e.g. bothStatusesOnSameLine):');
  if (!name) return;
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) {
    alert(`"${name}" isn't a valid name.`);
    return;
  }
  currentSuite.sharedAssertions = currentSuite.sharedAssertions ?? {};
  if (currentSuite.sharedAssertions[name] !== undefined) {
    alert(`"${name}" already exists.`);
    return;
  }
  currentSuite.sharedAssertions[name] = 'return true;';
  try {
    await persist();
    renderSharedAssertions();
    openSnippetEditor(name);
  } catch (err) {
    delete currentSuite.sharedAssertions[name];
    alert(`Failed to create: ${err.message}`);
  }
});

async function loadSuite(name) {
  currentSuiteName = name;
  currentSuite = await api.getSuite(name);
  templateNames = await api.getTemplates(name);
  resultsById = {};
  selectedScenarioId = null;
  saveUiState({ suiteName: name });
  suiteSwitcher.querySelectorAll('.suite-pill').forEach((btn) => btn.classList.toggle('active', btn.dataset.suite === name));

  const restoredFilter = loadUiState().filterText ?? '';
  document.getElementById('filter-input').value = restoredFilter;
  currentFilter = parseFilter(restoredFilter);

  document.getElementById('setting-description').value = currentSuite.description ?? '';
  document.getElementById('setting-baseurl').value = currentSuite.baseUrl ?? '';
  document.getElementById('setting-logfile').value = currentSuite.logFile ?? '';
  document.getElementById('setting-timeout').value = currentSuite.defaultTimeoutMs ?? '';

  suiteHeaderRows = headersToRows(currentSuite.headers);
  renderKeyValueRows(document.getElementById('setting-headers'), suiteHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
  });

  renderSharedAssertions();
  renderScenarioList();
  viewMode = 'scenario';
  renderCenterPane();
  loadResults();
}

document.getElementById('add-header-row').addEventListener('click', () => {
  suiteHeaderRows.push({ key: '', value: '' });
  renderKeyValueRows(document.getElementById('setting-headers'), suiteHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
  });
});

document.getElementById('save-settings-button').addEventListener('click', async () => {
  const backup = structuredClone(currentSuite);
  currentSuite.description = document.getElementById('setting-description').value;
  currentSuite.baseUrl = document.getElementById('setting-baseurl').value;
  currentSuite.logFile = document.getElementById('setting-logfile').value;
  const timeout = Number(document.getElementById('setting-timeout').value);
  currentSuite.defaultTimeoutMs = timeout > 0 ? timeout : undefined;
  currentSuite.headers = rowsToHeaders(suiteHeaderRows);
  try {
    await persist();
    setStatus('Suite settings saved.');
  } catch (err) {
    currentSuite = backup;
    setStatus(`Failed to save: ${err.message}`, true);
  }
});

document.getElementById('new-suite-button').addEventListener('click', async () => {
  const name = prompt('Suite folder name (letters/numbers/dash/underscore only):');
  if (!name) return;
  const suite = {
    name,
    description: '',
    baseUrl: 'http://localhost:5000',
    logFile: '',
    defaultTimeoutMs: 5000,
    headers: {},
    sharedAssertions: {},
    scenarios: [],
  };
  try {
    await api.saveSuite(name, suite);
    await loadSuites(name);
    setStatus(`Created suite "${name}".`);
  } catch (err) {
    alert(`Failed to create suite: ${err.message}`);
  }
});


// A scenario with none of these is valid (lib/schema.js allows it) — it only fires its request,
// e.g. to set up state another scenario depends on. Not a real test; flagged distinctly in the UI
// rather than silently looking like a passing test that checked something.
// Mirrors lib/runEngine.js's getScenarioSteps() — a scenario is either multi-step ("steps": [...])
// or the legacy single-step shape (top-level "request"/"expect"). Duplicated rather than imported:
// public/js is plain <script> (no bundler), lib/ is server-only.
function getScenarioSteps(scenario) {
  if (Array.isArray(scenario.steps)) return scenario.steps;
  return [{ request: scenario.request, expect: scenario.expect }];
}

function isSetupScenario(scenario) {
  return getScenarioSteps(scenario).every((step) => {
    const expect = step.expect ?? {};
    return (expect.logContains?.length ?? 0) === 0 && (expect.logNotContains?.length ?? 0) === 0 && !expect.assertionCode;
  });
}

// ---------- Left pane: scenario list ----------

function scenarioStatus(id) {
  if (id === inFlightScenarioId) return 'running';
  return resultsById[id]?.status ?? 'pending';
}

function renderScenarioList() {
  if (!currentSuite || currentSuite.scenarios.length === 0) {
    scenarioList.innerHTML = '';
    emptyState.style.display = 'block';
    return;
  }

  const visible = currentSuite.scenarios.filter((s) => matchesFilter(s.id, currentFilter));
  if (visible.length === 0) {
    scenarioList.innerHTML = '';
    emptyState.style.display = 'block';
    emptyState.textContent = 'No scenarios match that filter.';
    return;
  }
  emptyState.style.display = 'none';

  scenarioList.innerHTML = visible
    .map((s) => {
      const status = scenarioStatus(s.id);
      const selected = s.id === selectedScenarioId ? ' selected' : '';
      const skippedClass = s.skip ? ' skipped-scenario' : '';
      const setupIcon = isSetupScenario(s) ? '<span title="setup scenario — no checks configured">⚙</span>' : '';
      const stepCount = Array.isArray(s.steps) ? s.steps.length : 0;
      const chainBadge = stepCount > 1 ? `<span class="mini-badge" title="${stepCount} steps">×${stepCount}</span>` : '';
      const depCount = s.dependsOn?.length ?? 0;
      const depBadge =
        depCount > 0 ? `<span class="mini-badge" title="depends on ${escapeHtml(s.dependsOn.join(', '))}">⤷${depCount}</span>` : '';
      return `
      <li class="scenario-row${selected}${skippedClass}" data-id="${escapeHtml(s.id)}">
        <span class="status-dot ${status}"></span>
        <span class="scenario-id">${escapeHtml(s.id)}</span>
        ${setupIcon}${chainBadge}${depBadge}
        <span class="scenario-desc">${escapeHtml(s.description ?? '')}</span>
      </li>`;
    })
    .join('');

  scenarioList.querySelectorAll('[data-id]').forEach((row) => {
    row.addEventListener('click', () => selectScenario(row.dataset.id));
  });
}

function selectScenario(id) {
  selectedScenarioId = id;
  isCreatingNew = false;
  activeRequestSubTab = 'body';
  viewMode = 'scenario';
  renderScenarioList();
  renderCenterPane();
}

// ---------- Center pane: two modes — scenario detail (Postman-style Request/Response split), or suite history ----------

function renderCenterPane() {
  document.getElementById('scenario-detail-view').style.display = viewMode === 'scenario' ? 'block' : 'none';
  document.getElementById('history-view').style.display = viewMode === 'history' ? 'block' : 'none';
  if (viewMode === 'scenario') renderDetail();
  else loadResults();
}

document.getElementById('history-nav-button').addEventListener('click', () => {
  viewMode = 'history';
  renderCenterPane();
});

function statusBadge(status) {
  return `<span class="badge ${status}">${status}</span>`;
}

// Regenerated on every render (the scenario can change or its result can update), so its Delete
// button is wired via event delegation on .pane-detail rather than re-bound each time.
function scenarioHeaderHtml(scenario) {
  const setupBadge = isSetupScenario(scenario) ? '<span class="badge pending">setup</span>' : '';
  const skipBadge = scenario.skip ? '<span class="badge skipped">skip</span>' : '';
  const stepCount = Array.isArray(scenario.steps) ? scenario.steps.length : 0;
  const stepsBadge = stepCount > 1 ? `<span class="badge pending">${stepCount} steps</span>` : '';
  return `
    <div class="detail-header">
      <div>
        <h1>${escapeHtml(scenario.id)}</h1>
        <p class="hint" style="margin:2px 0 0;">${escapeHtml(scenario.description ?? '')}</p>
      </div>
      <div class="row">
        ${setupBadge}${skipBadge}${stepsBadge}
        ${statusBadge(scenarioStatus(scenario.id))}
        <button class="danger" data-detail-delete="${escapeHtml(scenario.id)}">Delete</button>
      </div>
    </div>`;
}

// The Response half of the split — status/duration/response body/matched log lines for the most
// recent run of the scenario currently open in the Request half. No header of its own (the one
// header above the split covers both halves).
// Request/response/matched-log-lines detail for one step. `withHeading` controls whether it draws
// its own status/duration line — omitted when the caller (the step-timeline wrapper) already did.
function stepResultDetailHtml(step, withHeading) {
  const heading = withHeading
    ? `<p class="row"><span>${statusBadge(step.status)}</span><span class="summary-line">${step.durationMs != null ? `${step.durationMs} ms` : ''}</span></p>`
    : '';
  return `
    ${heading}
    ${step.reason ? `<p class="hint" style="color:var(--fail);">${escapeHtml(step.reason)}</p>` : ''}
    <h2 style="margin-top:0;">Body</h2>
    <pre>${escapeHtml(JSON.stringify(step.response ?? null, null, 2))}</pre>
    <h2>Matched log lines</h2>
    <pre>${escapeHtml((step.matchedLogLines ?? []).join('\n') || '(none)')}</pre>`;
}

// Single-step scenarios (the common case) render flat, same as before. Multi-step scenarios render
// a timeline — one entry per step that actually ran (a failing step stops the rest, so the
// timeline can be shorter than the scenario's full step list; that's expected, not a bug).
function responsePanelHtml(scenario) {
  const result = scenario ? resultsById[scenario.id] : null;
  if (!result) {
    return '<p class="hint">No run yet for this scenario in this session — click Run on the left, or check Suite history.</p>';
  }
  if (result.status === 'skipped') {
    return `<p class="hint">⏭ ${escapeHtml(result.reason ?? 'skipped')}</p>`;
  }

  const steps = result.steps?.length ? result.steps : [{ ...result, name: null }];
  if (steps.length === 1) return stepResultDetailHtml(steps[0], true);

  return `
    <p class="hint" style="margin:0 0 8px;">${steps.length} of ${
      Array.isArray(scenario.steps) ? scenario.steps.length : steps.length
    } steps ran.</p>
    ${steps
      .map(
        (step, i) => `
      <div class="step-timeline-item">
        <p class="row" style="justify-content:space-between;">
          <strong>${escapeHtml(step.name || `Step ${i + 1}`)}</strong>
          <span class="row">${statusBadge(step.status)}<span class="summary-line">${step.durationMs != null ? `${step.durationMs} ms` : ''}</span></span>
        </p>
        ${stepResultDetailHtml(step, false)}
      </div>`
      )
      .join('')}`;
}

function showRequestSubTab(tab) {
  activeRequestSubTab = tab;
  document.getElementById('subtab-body').classList.toggle('active', tab === 'body');
  document.getElementById('subtab-headers').classList.toggle('active', tab === 'headers');
  document.getElementById('subtab-tests').classList.toggle('active', tab === 'tests');
  document.getElementById('subtab-body-panel').style.display = tab === 'body' ? 'block' : 'none';
  document.getElementById('subtab-headers-panel').style.display = tab === 'headers' ? 'block' : 'none';
  document.getElementById('subtab-tests-panel').style.display = tab === 'tests' ? 'block' : 'none';
}

document.getElementById('subtab-body').addEventListener('click', () => showRequestSubTab('body'));
document.getElementById('subtab-headers').addEventListener('click', () => showRequestSubTab('headers'));
document.getElementById('subtab-tests').addEventListener('click', () => showRequestSubTab('tests'));

function renderDetail() {
  const scenario = selectedScenarioId ? currentSuite?.scenarios.find((s) => s.id === selectedScenarioId) : null;

  const configHeaderEl = document.getElementById('config-header');
  const configEmptyEl = document.getElementById('config-empty');
  const configFormEl = document.getElementById('config-form');
  if (!scenario && !isCreatingNew) {
    configHeaderEl.innerHTML = '';
    configEmptyEl.style.display = 'block';
    configFormEl.style.display = 'none';
    return;
  }

  configEmptyEl.style.display = 'none';
  configFormEl.style.display = 'grid';
  configHeaderEl.innerHTML = scenario
    ? scenarioHeaderHtml(scenario)
    : '<div class="detail-header"><div><h1>New scenario</h1><p class="hint" style="margin:2px 0 0;">Not saved yet.</p></div></div>';
  loadConfigForm(); // async — populates fields + CodeMirror content once templates/current values resolve
  document.getElementById('config-response-content').innerHTML = responsePanelHtml(scenario);
  showRequestSubTab(activeRequestSubTab);
}

// Event delegation: the header (and its Delete button) is regenerated on every renderDetail(), so
// bind once on the pane rather than re-binding after each innerHTML replace.
document.querySelector('.pane-detail').addEventListener('click', (e) => {
  const deleteId = e.target.closest('[data-detail-delete]')?.dataset.detailDelete;
  if (deleteId) {
    const index = currentSuite.scenarios.findIndex((s) => s.id === deleteId);
    if (index >= 0) deleteScenario(index);
  }
});

async function deleteScenario(index) {
  const scenario = currentSuite.scenarios[index];
  if (!confirm(`Delete scenario "${scenario.id}"?`)) return;
  const backup = structuredClone(currentSuite);
  currentSuite.scenarios.splice(index, 1);
  try {
    await persist();
    setStatus(`Deleted ${scenario.id}`);
    if (selectedScenarioId === scenario.id) selectedScenarioId = null;
    renderScenarioList();
    renderDetail();
  } catch (err) {
    currentSuite = backup;
    setStatus(`Failed to delete: ${err.message}`, true);
    renderScenarioList();
  }
}

document.getElementById('add-scenario-button').addEventListener('click', () => {
  selectedScenarioId = null;
  isCreatingNew = true;
  activeRequestSubTab = 'body';
  viewMode = 'scenario';
  renderScenarioList();
  renderCenterPane();
});

// ---------- Run ----------

document.getElementById('filter-input').addEventListener('input', (e) => {
  currentFilter = parseFilter(e.target.value);
  saveUiState({ filterText: e.target.value });
  renderScenarioList();
});

// ---------- Right pane: Live run panel (per-scenario ticks as a run executes) ----------

function liveRunRowHtml(scenario) {
  return `
    <li class="clickable" data-id="${escapeHtml(scenario.id)}">
      <span class="status-dot ${scenarioStatus(scenario.id)}"></span>
      <span>${escapeHtml(scenario.id)}</span>
    </li>`;
}

function renderLiveRunPanel(targets) {
  const panel = document.getElementById('live-run-panel');
  panel.style.display = 'block';
  document.getElementById('live-run-list').innerHTML = targets.map(liveRunRowHtml).join('');
  document.getElementById('live-run-list').querySelectorAll('[data-id]').forEach((li) => {
    li.addEventListener('click', () => selectScenario(li.dataset.id));
  });
}

function updateLiveRunItem(scenario) {
  const li = document.querySelector(`#live-run-list li[data-id="${scenario.id}"]`);
  if (li) li.querySelector('.status-dot').className = `status-dot ${scenarioStatus(scenario.id)}`;
}

document.getElementById('run-button').addEventListener('click', async () => {
  const runButton = document.getElementById('run-button');
  const progressWrap = document.getElementById('progress-wrap');
  const progressFill = document.getElementById('progress-fill');

  const targets = currentSuite.scenarios.filter((s) => matchesFilter(s.id, currentFilter));
  if (targets.length === 0) {
    setStatus('No scenarios match that filter.');
    return;
  }

  runButton.disabled = true;
  progressWrap.style.display = '';
  progressFill.style.width = '0%';
  setStatus(`running (0/${targets.length})`);
  inFlightScenarioId = null;
  renderLiveRunPanel(targets);
  document.getElementById('live-run-summary').textContent = `0/${targets.length}`;

  const { runId } = await api.startRun(currentSuiteName, currentFilter);
  let doneCount = 0;

  api.streamRun(runId, (event) => {
    if (event.type === 'scenario:start') {
      inFlightScenarioId = event.id;
      const scenario = targets.find((s) => s.id === event.id);
      if (scenario) updateLiveRunItem(scenario);
      renderScenarioList();
    } else if (event.type === 'scenario:done') {
      resultsById[event.result.id] = event.result;
      inFlightScenarioId = null;
      doneCount += 1;
      progressFill.style.width = `${Math.round((doneCount / targets.length) * 100)}%`;
      setStatus(`running (${doneCount}/${targets.length})`);
      document.getElementById('live-run-summary').textContent = `${doneCount}/${targets.length}`;
      updateLiveRunItem(event.result);
      renderScenarioList();
      if (event.result.id === selectedScenarioId) renderDetail();
    } else if (event.type === 'run:done') {
      const passed = targets.filter((s) => resultsById[s.id]?.status === 'pass').length;
      setStatus(`done — ${passed}/${targets.length} passed.`);
      document.getElementById('live-run-summary').textContent = `done — ${passed}/${targets.length} passed`;
      runButton.disabled = false;
      loadResults();
    } else if (event.type === 'run:error') {
      setStatus(`run failed: ${event.error}`, true);
      document.getElementById('live-run-summary').textContent = 'run failed';
      runButton.disabled = false;
      loadResults();
    }
  });
});

// ---------- Config tab: inline scenario editor (was a full-screen modal; now lives in the pane) ----------

let editingIndex = null; // array index of the scenario being edited, or null when creating new
let activeTemplateName = null;
let baseTemplateContent = null;
let scenarioHeaderRows = [];
let logContainsItems = [];
let logNotContainsItems = [];

const NO_TEMPLATE = ''; // sentinel <option value=""> — scenario ships a literal body, no shared template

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

// No template selected: the body editor holds the literal request body directly (no diffing).
function loadLiteralBody(literalBody) {
  baseTemplateContent = null;
  bodyEditor.setValue(JSON.stringify(literalBody ?? {}, null, 2));
}

function updateBodyModeUi() {
  const usingTemplate = activeTemplateName !== NO_TEMPLATE;
  document.getElementById('reset-body-button').style.display = usingTemplate ? '' : 'none';
  document.getElementById('modal-body-hint').firstChild.textContent = usingTemplate
    ? 'Only fields you change from the template are saved.'
    : 'No template — this is the literal request body.';
}

// Populates the Config tab's form fields (and CodeMirror content) from either the scenario
// currently selected in the left pane, or a blank draft when isCreatingNew. Re-run on every
// selection change and by the Revert button to discard in-progress edits.
async function loadConfigForm() {
  const existing = selectedScenarioId ? currentSuite.scenarios.find((s) => s.id === selectedScenarioId) : null;
  editingIndex = existing ? currentSuite.scenarios.indexOf(existing) : null;

  document.getElementById('modal-id').value = existing?.id ?? '';
  document.getElementById('modal-description').value = existing?.description ?? '';
  document.getElementById('modal-error').textContent = '';

  dependsOnItems = [...(existing?.dependsOn ?? [])];
  skipChecked = existing?.skip === true;
  document.getElementById('config-skip').checked = skipChecked;
  renderDependsOn();

  // A scenario is in Steps mode purely because it has a "steps" array — decided once when the
  // form loads, not toggled mid-edit. "+ Add step" (below) is what converts a legacy scenario
  // into one with a "steps" array in the first place.
  usingStepsMode = Array.isArray(existing?.steps);
  document.getElementById('single-step-editor').style.display = usingStepsMode ? 'none' : 'block';
  document.getElementById('steps-editor').style.display = usingStepsMode ? 'block' : 'none';
  document.getElementById('add-step-button').style.display = usingStepsMode ? 'none' : '';

  if (usingStepsMode) {
    stepsDraft = existing.steps.map((s) => structuredClone(s));
    activeStepIndex = 0;
    renderStepTabs();
    loadStepIntoEditor(activeStepIndex);
  } else {
    await loadSingleStepForm(existing);
  }
}

// Populates the single-step (Body/Headers/Tests) editor — the common case, unchanged in shape
// from before Steps mode existed. Extracted out of loadConfigForm() so Steps mode can bypass it.
async function loadSingleStepForm(existing) {
  if (templateNames.length === 0) templateNames = await api.getTemplates(currentSuiteName);

  document.getElementById('modal-method').value = existing?.request?.method ?? 'POST';
  document.getElementById('modal-path').value = existing?.request?.path ?? '';
  document.getElementById('modal-timeout').value = existing?.expect?.timeoutMs ?? '';

  const templateSelect = document.getElementById('modal-template');
  templateSelect.innerHTML =
    `<option value="${NO_TEMPLATE}">(no template)</option>` +
    templateNames.map((t) => `<option value="${t}">${t}</option>`).join('');
  // New drafts default to the first template (existing behavior); an existing scenario with no
  // "template" field is a literal-body scenario, so its select must default to NO_TEMPLATE rather
  // than silently falling back to templateNames[0].
  activeTemplateName = existing ? existing.request?.template ?? NO_TEMPLATE : templateNames[0] ?? NO_TEMPLATE;
  templateSelect.value = activeTemplateName;
  updateBodyModeUi();

  assertionCodeEditor.setValue(existing?.expect?.assertionCode ?? '');

  const sharedNames = getSharedNames();
  document.getElementById('modal-shared-list').textContent = sharedNames.length
    ? `Available in this suite: ${sharedNames.map((n) => `shared.${n}()`).join(', ')}`
    : 'No shared assertions defined yet for this suite — add one in Suite settings.';

  if (activeTemplateName) await loadTemplateIntoBody(activeTemplateName, existing?.request?.overrides);
  else loadLiteralBody(existing?.request?.body);

  scenarioHeaderRows = headersToRows(existing?.request?.headers);
  renderKeyValueRows(document.getElementById('modal-headers'), scenarioHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
  });

  logContainsItems = [...(existing?.expect?.logContains ?? [])];
  logNotContainsItems = [...(existing?.expect?.logNotContains ?? [])];
  renderTags(document.getElementById('modal-logcontains'), logContainsItems, updateSetupHint);
  renderTags(document.getElementById('modal-lognotcontains'), logNotContainsItems, updateSetupHint);
  updateSetupHint();

  bodyEditor.refresh();
  assertionCodeEditor.refresh();
}

// ---------- Dependencies + skip (apply regardless of single-step vs Steps mode) ----------

function renderDependsOn() {
  const container = document.getElementById('config-dependson');
  container.innerHTML = dependsOnItems
    .map(
      (id, i) =>
        `<span class="tag"><span class="tag-jump" data-jump-dep="${escapeHtml(id)}">${escapeHtml(id)}</span><button data-remove-dep="${i}">x</button></span>`
    )
    .join('');
  container.querySelectorAll('[data-jump-dep]').forEach((el) => {
    el.addEventListener('click', () => selectScenario(el.dataset.jumpDep));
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

// ---------- Steps mode: one JSON editor reused per step, switched via step tabs ----------

function renderStepTabs() {
  const container = document.getElementById('step-tabs');
  container.innerHTML =
    stepsDraft
      .map(
        (s, i) =>
          `<button type="button" class="tab-button${i === activeStepIndex ? ' active' : ''}" data-step-tab="${i}">${escapeHtml(s.name || `Step ${i + 1}`)}</button>`
      )
      .join('') + `<button type="button" class="secondary" id="add-step-inline-button">+ step</button>`;
  container.querySelectorAll('[data-step-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!saveActiveStepFromEditor()) return;
      activeStepIndex = Number(btn.dataset.stepTab);
      renderStepTabs();
      loadStepIntoEditor(activeStepIndex);
    });
  });
  document.getElementById('add-step-inline-button').addEventListener('click', () => {
    if (!saveActiveStepFromEditor()) return;
    stepsDraft.push({
      name: `Step ${stepsDraft.length + 1}`,
      request: { method: 'POST', path: '', overrides: {} },
      expect: {},
    });
    activeStepIndex = stepsDraft.length - 1;
    renderStepTabs();
    loadStepIntoEditor(activeStepIndex);
  });
}

function loadStepIntoEditor(index) {
  document.getElementById('step-error').textContent = '';
  stepEditor.setValue(JSON.stringify(stepsDraft[index], null, 2));
  stepEditor.refresh();
}

// Writes the editor's current JSON back into stepsDraft[activeStepIndex]. Returns false (and shows
// an inline error) instead of switching steps/saving if the JSON doesn't parse — never silently
// discards an edit you were mid-typing.
function saveActiveStepFromEditor() {
  try {
    stepsDraft[activeStepIndex] = JSON.parse(stepEditor.getValue());
    document.getElementById('step-error').textContent = '';
    return true;
  } catch (err) {
    document.getElementById('step-error').textContent = `Step JSON is invalid: ${err.message}`;
    return false;
  }
}

document.getElementById('step-remove-button').addEventListener('click', () => {
  if (stepsDraft.length <= 1) {
    alert('A scenario needs at least one step. Delete the whole scenario instead if you want to remove it.');
    return;
  }
  stepsDraft.splice(activeStepIndex, 1);
  activeStepIndex = Math.max(0, activeStepIndex - 1);
  renderStepTabs();
  loadStepIntoEditor(activeStepIndex);
});

// Converts the current legacy (single-step) draft into Steps mode: the existing form fields become
// steps[0], and a blank steps[1] is added so there's immediately something to fill in. One-way —
// there's no UI path back to single-step (hand-edit suite.json if you truly need to undo this).
document.getElementById('add-step-button').addEventListener('click', () => {
  let editedBody;
  try {
    editedBody = JSON.parse(bodyEditor.getValue());
  } catch {
    editedBody = {};
  }
  const { request, expect } = buildRequestAndExpectFromSingleStepForm(editedBody);

  stepsDraft = [
    { name: 'Step 1', request, expect },
    { name: 'Step 2', request: { method: 'POST', path: '', overrides: {} }, expect: {} },
  ];
  activeStepIndex = 0;
  usingStepsMode = true;
  document.getElementById('single-step-editor').style.display = 'none';
  document.getElementById('steps-editor').style.display = 'block';
  document.getElementById('add-step-button').style.display = 'none';
  renderStepTabs();
  loadStepIntoEditor(0);
});

// Live version of isSetupScenario() over the form's current (possibly unsaved) field values,
// rather than the last-saved scenario — so the hint reacts immediately as you add/remove checks.
function updateSetupHint() {
  const hasChecks =
    logContainsItems.length > 0 || logNotContainsItems.length > 0 || assertionCodeEditor.getValue().trim().length > 0;
  document.getElementById('setup-scenario-hint').style.display = hasChecks ? 'none' : 'block';
}

document.getElementById('modal-template').addEventListener('change', async (e) => {
  activeTemplateName = e.target.value;
  updateBodyModeUi();
  // Switching templates (or to/from "no template") starts the body fresh rather than trying to
  // carry over edits that were shaped for a different template.
  if (activeTemplateName) await loadTemplateIntoBody(activeTemplateName, null);
  else loadLiteralBody(null);
});

document.getElementById('reset-body-button').addEventListener('click', () => {
  if (baseTemplateContent) bodyEditor.setValue(JSON.stringify(baseTemplateContent, null, 2));
});

document.getElementById('add-header-row-modal').addEventListener('click', () => {
  scenarioHeaderRows.push({ key: '', value: '' });
  renderKeyValueRows(document.getElementById('modal-headers'), scenarioHeaderRows, {
    keyPlaceholder: 'Header name',
    valuePlaceholder: 'Value',
  });
});

// "Revert" — discard in-progress edits, reload the form from what's actually saved (or blank, if
// still creating a new scenario that was never saved).
document.getElementById('scenario-cancel').addEventListener('click', () => {
  loadConfigForm();
});

// Builds {request, expect} from the single-step editor's current field values. Shared by the Save
// handler (legacy scenarios) and "+ Add step" (which seeds steps[0] from these same fields).
function buildRequestAndExpectFromSingleStepForm(editedBody) {
  const assertionCode = assertionCodeEditor.getValue().trim() || undefined;
  const timeoutRaw = document.getElementById('modal-timeout').value;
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
    expect: {
      logContains: [...logContainsItems],
      logNotContains: [...logNotContainsItems],
      timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
      assertionCode,
    },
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
    if (!saveActiveStepFromEditor()) return; // inline step-error already shown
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
  if (editingIndex !== null) currentSuite.scenarios[editingIndex] = scenario;
  else currentSuite.scenarios.push(scenario);

  try {
    await persist();
    setStatus(`Saved ${scenario.id}.`);
    selectedScenarioId = scenario.id;
    isCreatingNew = false;
    renderScenarioList();
    renderCenterPane();
  } catch (err) {
    currentSuite = backup;
    errorEl.textContent = err.body?.errors ? err.body.errors.join('\n') : err.message;
  }
});

// ---------- Shared-assertion snippet editor (inline in the right pane, was a full-screen overlay) ----------

let editingSnippetName = null;

function openSnippetEditor(name) {
  editingSnippetName = name;
  document.getElementById('snippet-editor-title').textContent = `Shared assertion: ${name}`;
  snippetCodeEditor.setValue(currentSuite.sharedAssertions[name] ?? 'return true;');
  document.getElementById('snippet-error').textContent = '';
  snippetEditor.style.display = 'block';
  // The right pane is only 320px by default — too narrow to read a function body comfortably.
  // Widen it while editing (and make sure it isn't collapsed, or you'd be editing something
  // invisible); revert on cancel/save below.
  workbenchGrid.classList.remove('right-collapsed');
  workbenchGrid.classList.add('snippet-expanded');
  snippetCodeEditor.refresh();
  snippetCodeEditor.focus();
}

function closeSnippetEditor() {
  snippetEditor.style.display = 'none';
  workbenchGrid.classList.remove('snippet-expanded');
}

document.getElementById('snippet-cancel').addEventListener('click', closeSnippetEditor);

document.getElementById('snippet-save').addEventListener('click', async () => {
  const errorEl = document.getElementById('snippet-error');
  const backup = structuredClone(currentSuite);
  currentSuite.sharedAssertions[editingSnippetName] = snippetCodeEditor.getValue();
  try {
    await persist();
    errorEl.textContent = '';
    closeSnippetEditor();
    renderSharedAssertions();
  } catch (err) {
    currentSuite = backup;
    errorEl.textContent = err.body?.errors ? err.body.errors.join('\n') : err.message;
  }
});

// ---------- Right pane: History ----------

function scenarioResultDetailHtml(result) {
  return `
    <div class="panel" style="margin-bottom:10px;">
      <div class="row" style="justify-content: space-between;">
        <strong>${result.id}</strong> ${statusBadge(result.status)}
        <span class="summary-line">${result.durationMs != null ? `${result.durationMs} ms` : ''}</span>
      </div>
      <p class="hint" style="margin:6px 0;">${result.description ?? ''}</p>
      ${result.reason ? `<p class="hint" style="color:var(--fail);">${escapeHtml(result.reason)}</p>` : ''}
      <h2>Request</h2>
      <pre>${escapeHtml(JSON.stringify(result.request ?? null, null, 2))}</pre>
      <h2>Response</h2>
      <pre>${escapeHtml(JSON.stringify(result.response ?? null, null, 2))}</pre>
      <h2>Matched log lines</h2>
      <pre>${escapeHtml((result.matchedLogLines ?? []).join('\n') || '(none)')}</pre>
    </div>`;
}

async function toggleRunDetail(fileName) {
  const detailRowId = `run-detail-${fileName}`;
  const existing = document.getElementById(detailRowId);
  if (existing) {
    existing.remove();
    return;
  }
  document.querySelectorAll('#runs-body .detail-row').forEach((el) => el.remove());

  const run = await api.getResult(currentSuiteName, fileName);
  const row = document.createElement('tr');
  row.id = detailRowId;
  row.className = 'detail-row';
  const cell = document.createElement('td');
  cell.colSpan = 5;
  cell.innerHTML = run.results.map(scenarioResultDetailHtml).join('');
  row.appendChild(cell);

  document.querySelector(`#runs-body tr[data-file="${fileName}"]`).after(row);
}

function formatRunTimestamp(iso) {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function runRowHtml(run) {
  const counts = run.counts ?? {};
  return `
    <tr class="clickable" data-file="${run.fileName}">
      <td>${formatRunTimestamp(run.startedAt)}</td>
      <td>${run.total}</td>
      <td class="count-pass">${counts.pass ?? 0}</td>
      <td class="count-fail">${counts.fail ?? 0}</td>
      <td class="count-error">${counts.error ?? 0}</td>
    </tr>`;
}

async function loadResults() {
  const runsBody = document.getElementById('runs-body');
  const runsEmptyState = document.getElementById('results-empty-state');
  if (!currentSuiteName) return;
  const runs = await api.getResults(currentSuiteName);
  if (runs.length === 0) {
    runsBody.innerHTML = '';
    runsEmptyState.style.display = 'block';
    return;
  }
  runsEmptyState.style.display = 'none';
  runsBody.innerHTML = runs.map(runRowHtml).join('');
  runsBody.querySelectorAll('tr[data-file]').forEach((row) => {
    row.addEventListener('click', () => toggleRunDetail(row.dataset.file));
  });
}

// ---------- Init ----------

loadSuites();
