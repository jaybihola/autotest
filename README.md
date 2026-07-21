# autotest

A generic scenario runner: fire an HTTP request, then check whether a log file gets (or doesn't get) an
expected line. Built so you can describe a big batch of test scenarios as data (JSON), run them all with
one command (or from a browser), and get a pass/fail report — instead of firing off 70+ requests by hand.

Not specific to any one project or backend — it just fires HTTP requests and watches a log file. Three
demo suites under `suites/` (against public HTTP test APIs — no local service to set up) show the shape.

## How it works, in one paragraph

You define a **suite**: a target `baseUrl`, a `logFile` to watch, optional default `headers` (e.g.
`Authorization`), optional reusable **shared assertions**, and a list of **scenarios**. Each scenario says
which endpoint to hit (a request body built from a shared template plus a few field overrides) and what
should happen afterwards — a log string that must appear (`logContains`), one that must *not* appear
(`logNotContains`), and/or an assertion (inline code written just for that scenario, or a reference to one
of the suite's shared ones — see "Assertions" below). The runner sends each scenario's request one at a
time, watches the log file for new lines, and reports pass/fail/error per scenario.

Every suite is a self-contained folder — its config, templates, and run history all live together:

```
suites/
  httpbin-basics/            # demo suite — see "Demo suites" below
    suite.json                 # baseUrl, logFile, headers, scenarios
    templates/                  # request-body templates scenarios build from
    results/                     # every past run, saved permanently
  postman-echo-headers/
  jsonplaceholder-crud/
```

## GUI — the primary way to use this

```bash
cd tools/autotest
npm run dev      # nodemon — auto-restarts on any change under bin/, lib/, server/, public/
# or: npm run serve   /   node bin/serve.js   (no auto-restart)
```

Open `http://localhost:4600` — it redirects to the **Workbench**, a three-pane layout (all state —
selected suite, filter text, which scenario is open — persists across a real page refresh via
`sessionStorage`):

- **Left pane** — the scenario list for the current suite: status dot, id, description. A filter box
  (`AV-*`, or `AV-01,AV-02`) narrows the visible list live and doubles as the scope for the **Run**
  button next to it. A **🕘 Suite history** button above the list switches the center pane to history
  mode (below); selecting any scenario switches back automatically.
- **Center pane** — the selected scenario, Postman-style: a **Request** half (ID/description, method +
  path + template picker, then **Body** / **Headers** / **Tests** sub-tabs — Tests holds
  `logContains`/`logNotContains`, timeout, and the assertion code editor) and a **Response** half
  (status, duration, response body, matched log lines from the most recent run). Editing is inline —
  there's no separate modal. Save persists immediately (diffed against the template, if one's in use);
  Revert discards in-progress edits. **+ Add scenario** opens a blank draft in the same view.
- **Right pane** — suite settings (base URL, log file, default headers, shared assertions), collapsible
  via the header's ⋮ toggle when you want the center pane wider.

**History mode** (left-pane button) lists every past run for the current suite (from the GUI or the
CLI) — permanent history, not just the current session. Click a run to see every scenario's full
request/response/log detail for that run.

The CLI (`bin/run.js`) and the GUI read/write the exact same suite folders — a suite built in the
Workbench runs identically via `node bin/run.js --suite <name>`, and that run shows up in Results too.

## Demo suites — run them right now, no setup

Three suites ship under `suites/`, each against a public HTTP test API — no local service, no mock
server, nothing to configure. Since none of these APIs write to a log file autotest can tail, every
scenario in them checks the response itself via `expect.assertionCode` rather than
`logContains`/`logNotContains` — each suite's `logFile` is a harmless unused scratch path. Real suites
against your own service will typically use the log-based checks instead (see "Writing a suite by
hand" below); these demos exist to show the tool working end-to-end with zero setup.

```bash
cd tools/autotest
node bin/run.js --suite httpbin-basics          # https://httpbin.org — status codes, echo, capture/vars
node bin/run.js --suite postman-echo-headers    # https://postman-echo.com — suite/scenario header merging
node bin/run.js --suite jsonplaceholder-crud    # https://jsonplaceholder.typicode.com — GET/POST/PUT, dependsOn
```

Or `npm run dev` and open `http://localhost:4600` — same three suites, same results, in the Workbench.

- **`httpbin-basics`** — a positive and a negative status-code check, a POST-body echo check, and a
  two-step scenario demonstrating `capture`/`${vars.name}` (step 1 captures a value from its response,
  step 2 sends it back and the assertion confirms it round-tripped).
- **`postman-echo-headers`** — demonstrates suite-level default `headers` arriving on every request,
  and a scenario-level header overriding that default for one specific scenario.
- **`jsonplaceholder-crud`** — a GET, a "setup" scenario (fires a request, asserts nothing — see
  "setup scenarios" below), a POST, and a PUT gated on the POST via `dependsOn` (skipped, not run, if
  the POST didn't pass first).

## Writing a suite by hand (instead of the GUI)

1. **Create the folder + suite file** at `suites/<name>/suite.json`:

   ```jsonc
   {
     "name": "my-suite",
     "baseUrl": "http://localhost:5000",
     "logFile": "/path/to/the/service's/console-output.log",
     "headers": { "Authorization": "Bearer ..." },
     "defaultTimeoutMs": 5000,
     "scenarios": [ /* see below */ ]
   }
   ```

2. **Write one or more request templates** at `suites/<name>/templates/<name>.json` — a plain JSON body,
   exactly what you'd otherwise hand-write in an `.http` file.

3. **Add scenarios** that reference a template and override just the fields that vary:

   ```jsonc
   {
     "id": "ORD-03",
     "description": "Status mismatch example",
     "request": {
       "method": "POST",
       "path": "/orders",
       "template": "my-order-base.json",
       "overrides": { "order.status": "mismatch" },
       "headers": {}
     },
     "expect": {
       "logContains": ["validation failed", "quantity"],
       "timeoutMs": 5000
     }
   }
   ```

   - `overrides` uses simple dot-paths: `"customer.lastName"`, `"items[0].sku"`. No wildcards —
     this is exactly what the Workbench's JSON body editor computes for you automatically, so you rarely
     need to write these by hand.
   - Don't need a shared template for this one scenario? Set `request.body` (a literal full JSON body)
     instead of `template`/`overrides`. A scenario needs exactly one of the two — the Workbench's
     template dropdown has a "(no template)" option that switches to this mode.
   - Don't have a template file yet? The Workbench's template dropdown has a **"+ New
     template…"** option — it creates `templates/<name>.json`, seeded from whatever's currently in
     the Body editor, and switches the scenario/step to use it. **Save as template** (next to Reset
     to template) pushes the Body editor's current content back into the template's own stored file
     — the other direction, for updating a template's base content later (affects every
     scenario/step using it).
   - The suite's own detail page also has a **Templates** section (next to Shared assertions):
     lists every template in the suite, with **+ add template** (name it, then edit its JSON) and
     per-template **Edit**/**Delete** — for managing templates directly, not just from inside one
     scenario's editor.
   - `expect` can be empty — that's a **setup scenario** (fires the request, checks nothing; e.g. to
     establish state another scenario depends on), not a real test. The Workbench flags these with a
     "setup" badge so they're not mistaken for tests that quietly checked nothing.
   - `logNotContains` scenarios (asserting nothing bad happens) wait out the full `timeoutMs` before
     passing — give them a sane timeout, not an instant one.

4. **Run it:**

   ```bash
   node bin/run.js --suite my-suite
   node bin/run.js --suite my-suite --filter "AV-*"
   node bin/run.js --suite my-suite --filter AV-03 --filter AV-04   # repeatable, exact ids too
   ```

   Exit code is `0` if every scenario passed, `1` otherwise — safe to use in a CI step.

Every run is saved to `suites/<name>/results/<timestamp>.json`, pass or fail — permanent history, not
just a session log.

## Assertions

Postman-style: every scenario has its own **inline assertion code** field (`expect.assertionCode`) — a
JS function body run with `(request, response, matchedLogLines)` in scope, returning `true`/`false`.
Written directly in the scenario editor; not a separate mode or file.

```js
return response.status === 200 && response.body.status === 'baseline';
```

For logic worth reusing across scenarios, a suite can define **shared assertions** (in Suite settings) —
named functions callable from any scenario's inline code as `shared.<name>(request, response,
matchedLogLines)`. One system, not two: shared assertions are just callables available inside the same
inline-code path, not a separate exclusive mechanism.

```js
// Suite settings → shared assertion "bothStatusesOnSameLine":
return matchedLogLines.some((line) => line.includes('Created') && line.includes('Shipped'));

// A scenario's inline assertion code, using it:
return shared.bothStatusesOnSameLine(request, response, matchedLogLines);
```

The scenario editor's assertion field has autocomplete (Ctrl-Space, or auto-triggered after typing
`shared.`) for the in-scope variables and every shared assertion currently defined in that suite.

Don't reach for assertions by default — most scenarios should just be `logContains`/`logNotContains`.

## Setup scenarios

A scenario can set none of `logContains`/`logNotContains`/`assertionCode` — it fires its request and
checks nothing. That's a **setup scenario**: useful for establishing state (a session, an order) a
later scenario needs, or just a warm-up call. It's not a real test, so the Workbench flags it with a
"setup" badge — don't write one by accident when you meant to actually assert something.

## Multi-step scenarios, dependencies, and skipping

A scenario is usually one request/response (`request`/`expect` directly on the scenario). For a flow
that needs more than one request in sequence, set `steps` instead — an ordered array, each with its
own `request`/`expect`, run one at a time; a failing/erroring step stops the rest of that scenario.

```jsonc
{
  "id": "LOGIN-FLOW",
  "description": "log in, then use the session it returns",
  "steps": [
    {
      "name": "log in",
      "request": { "method": "POST", "path": "/login", "template": "login-base.json" },
      "expect": {},
      "capture": { "sessionToken": "response.body.token" }
    },
    {
      "name": "use the session",
      "request": {
        "method": "GET",
        "path": "/me",
        "body": { "Authorization": "${vars.sessionToken}" }
      },
      "expect": { "assertionCode": "return response.status === 200;" }
    }
  ]
}
```

- **`capture`** (per step) pulls a value out of that step's `{request, response, matchedLogLines}` via
  a dot-path, into a named var scoped to the rest of that scenario's steps.
- **`${vars.name}`** (in a later step's `overrides`) is replaced with that var's actual value — whole-
  value substitution only, no in-string interpolation. Deliberately minimal, like the `overrides`
  dot-path syntax itself.
- A step's `assertionCode` also gets a `steps` variable in scope — every earlier step in the same
  scenario (`{name, status, request, response, matchedLogLines}` each), for assertions that need to
  compare across steps.

**`dependsOn`** and **`skip`** work at the scenario level (not per-step):

```jsonc
{ "id": "BOOK", "dependsOn": ["SEARCH", "PRICE"], "steps": [ /* ... */ ] }
```

`BOOK` only runs if `SEARCH` and `PRICE` both passed in the same run — otherwise it's recorded as
`skipped` (a status distinct from `pass`/`fail`/`error`), with a reason naming which dependency didn't
pass. `"skip": true` skips a scenario unconditionally, without sending its request at all. Filtering by
id/glob (`--filter`) auto-includes any scenario a filtered-in scenario transitively depends on, so a
narrow filter can't accidentally skip a dependency the target scenario actually needs.

Dependency cycles are rejected at validation time, before any request fires.

## CSV import (scaffolding only)

For bulk-adding scenarios from a spreadsheet export (Jira, TestRail, Excel, ...), both the CLI and the
Workbench can turn a CSV into scaffold scenarios — enough to run against, not a finished scenario.
**Only `id`/`description`/`request.method`/`request.path`/`expect.assertionCode` are set.** The request
body is always `{}` and everything else a scenario can have (headers, template, overrides, `dependsOn`,
`skip`) is left unset for you to fill in by hand afterward.

Columns (any order; only `id`/`url` are required):

| column        | maps to                              | notes                                                             |
|---------------|---------------------------------------|--------------------------------------------------------------------|
| `id`          | `id`                                   | must be letters/digits/dash/underscore (it becomes a filename)     |
| `name`        | `description`                          | combined as `"name — description"` if both are given               |
| `description` | `description`                          | falls back to whichever of name/description is present, then `id`  |
| `url`         | `request.path`                         | required                                                            |
| `method`      | `request.method`                       | defaults to `POST` if blank/missing                                 |
| `asserts`     | `expect.assertionCode`                 | `field=value;field2=value2` → one `assert(response.<field>).toBe(<value>);` line per pair. Numbers/`true`/`false` are emitted as literals; anything else is quoted as a string. Blank/missing → no assertion code (a valid "setup" scenario). |

```csv
id,name,description,url,method,asserts
TC-01,Get post,fetches the seeded post,/posts/1,GET,status=200;body.id=1
TC-02,Create post,,/posts,POST,status=201
```

CLI:

```bash
node bin/import-csv.js --suite jsonplaceholder-crud --file cases.csv           # skips ids that already exist
node bin/import-csv.js --suite jsonplaceholder-crud --file cases.csv --overwrite  # replaces them instead
```

Workbench: the suite detail pane's **Import CSV…** button opens a full-screen flow. Paste CSV text (or
click **Choose file…**) and it's parsed into an editable table immediately — every cell is a plain input,
so a typo or a field the source spreadsheet got wrong can be fixed right there before anything is
imported. **+ add row** appends a blank row by hand; **✕** removes one. **Overwrite existing IDs** lives
in the flow's footer next to **Import** — unchecked (the default), a row whose id already exists in the
suite is skipped rather than overwritten.

Either path (CLI or Workbench) reports every row it couldn't convert (missing `id`/`url`, an id with an
unsafe character, a malformed `asserts` pair) without failing the rows it could.

## Project layout

```
bin/run.js           CLI entry point (headless — works without the GUI running)
bin/serve.js         GUI server entry point
lib/                  The engine: schema validation, suite/template loading, HTTP client,
                      log tailing/matching, the sequential run loop, results persistence
server/               REST routes + SSE for the GUI
public/               The Workbench single-page app (plain HTML/JS, CodeMirror via CDN, no build step)
suites/<name>/        One self-contained folder per suite: suite.json, templates/, results/
test/                 The tool's own unit + end-to-end tests (`npm test`)
test/fixtures/        Fixtures used only by the tool's own tests (a mock HTTP server, fixture suites) —
                      isolated from suites/, which is real/demo content free to edit or delete
```

## Running the tool's own tests

```bash
cd tools/autotest
npm test
```
