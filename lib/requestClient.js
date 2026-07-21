import { loadTemplate } from './suiteStore.js';
import { applyOverrides } from './templateEngine.js';

// Scenario-level headers win over suite-level defaults (e.g. a shared Authorization header at the
// suite level, overridden per-scenario only when a test specifically needs to).
function buildRequest(suite, scenario, templatesDir) {
  const body = scenario.request.template
    ? applyOverrides(loadTemplate(templatesDir, scenario.request.template), scenario.request.overrides ?? {})
    : structuredClone(scenario.request.body ?? {});
  const url = new URL(scenario.request.path, suite.baseUrl).toString();
  const headers = { ...(suite.headers ?? {}), ...(scenario.request.headers ?? {}) };
  return { method: scenario.request.method, url, body, headers };
}

async function sendRequest(built) {
  const method = built.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const headers = { ...built.headers };
  if (hasBody && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(built.url, {
      method,
      headers,
      body: hasBody ? JSON.stringify(built.body) : undefined,
    });
  } catch (err) {
    if (err instanceof TypeError && /ByteString/.test(err.message)) {
      throw new Error(
        `a header value contains a non-ASCII character (${err.message}) — check suite/scenario headers ` +
          `for smart quotes, em dashes, or other punctuation left over from a placeholder value`
      );
    }
    throw err;
  }
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

export { buildRequest, sendRequest };
