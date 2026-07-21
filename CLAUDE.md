# CLAUDE.md

Instructions for Claude Code when working on this codebase.

## Workbench UI pane layout

The Workbench (`public/workbench.html`, `public/js/workbench.js`, `public/css/autotest.css`) is a
three-pane layout — `#workbench-grid`, a 3-column CSS grid:

- **Left pane** (`.pane-tree`) — the suite/folder tree.
- **Middle pane** (`.pane-detail`) — the main content area. Its content swaps based on the active tab
  (scenario editor, suite detail, history). When the active tab's view is itself divided into
  sub-columns (e.g. the suite-detail tab's scenario-list + settings columns, or the scenario tab's
  Request/Response split), refer to those sub-columns left-to-right as **middle A**, **middle B**
  (**middle C**, etc. if there are more than two).
- **Right pane** (`.pane-side`) — live run status / suite history sidebar.

Use this left / middle-A / middle-B / right vocabulary when discussing which part of the UI a change
affects, instead of describing DOM structure from scratch each time.
