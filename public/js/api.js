// Thin fetch() wrapper shared by workbench.js.
// Every suite is a self-contained folder — templates and results are always addressed under
// /api/suites/:suite/... , never as a separate global collection.

async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(data?.error ?? `${method} ${url} failed (${res.status})`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

const api = {
  getSuites: () => request('GET', '/api/suites'),
  getSuite: (name) => request('GET', `/api/suites/${encodeURIComponent(name)}`),
  saveSuite: (name, suite) => request('PUT', `/api/suites/${encodeURIComponent(name)}`, suite),
  getTemplates: (suiteName) => request('GET', `/api/suites/${encodeURIComponent(suiteName)}/templates`),
  getTemplate: (suiteName, templateName) =>
    request('GET', `/api/suites/${encodeURIComponent(suiteName)}/templates/${encodeURIComponent(templateName)}`),
  saveTemplate: (suiteName, templateName, body) =>
    request('PUT', `/api/suites/${encodeURIComponent(suiteName)}/templates/${encodeURIComponent(templateName)}`, body),
  deleteTemplate: (suiteName, templateName) =>
    request('DELETE', `/api/suites/${encodeURIComponent(suiteName)}/templates/${encodeURIComponent(templateName)}`),
  renameTemplate: (suiteName, templateName, newName) =>
    request('POST', `/api/suites/${encodeURIComponent(suiteName)}/templates/${encodeURIComponent(templateName)}/rename`, {
      newName,
    }),
  startRun: (suite, filter) => request('POST', '/api/runs', { suite, filter }),
  streamRun: (runId, onEvent) => {
    const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
    source.onmessage = (msg) => {
      const event = JSON.parse(msg.data);
      onEvent(event);
      if (event.type === 'stream:end') source.close();
    };
    return source;
  },
  getHistory: ({ suite, limit, before } = {}) => {
    const params = new URLSearchParams();
    if (suite) params.set('suite', suite);
    if (limit) params.set('limit', String(limit));
    if (before) params.set('before', before);
    const qs = params.toString();
    return request('GET', `/api/history${qs ? `?${qs}` : ''}`);
  },
  getResult: (suiteName, fileName) =>
    request('GET', `/api/suites/${encodeURIComponent(suiteName)}/results/${encodeURIComponent(fileName)}`),
  getScenarioHistory: (suiteName, scenarioId) =>
    request('GET', `/api/suites/${encodeURIComponent(suiteName)}/scenarios/${encodeURIComponent(scenarioId)}/history`),
  deleteSuiteHistory: (suiteName) => request('DELETE', `/api/suites/${encodeURIComponent(suiteName)}/history`),
};
