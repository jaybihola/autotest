// Thin wrapper around CodeMirror 5 (loaded via CDN in workbench.html). Kept in one place so every
// JSON/JS editing surface in the app looks and behaves the same way.

function attachCodeEditor(textarea, { mode, readOnly = false, foldGutter = false }) {
  return CodeMirror.fromTextArea(textarea, {
    mode,
    theme: 'material-darker',
    lineNumbers: true,
    tabSize: 2,
    indentUnit: 2,
    // Read-only viewers (Response pane, history) are meant to be compact — grow to exactly fit
    // their usually-short content, never scroll internally. Editable editors instead fill a fixed
    // CSS height (see .CodeMirror in autotest.css) and scroll normally like any other code editor
    // once content exceeds it. Giving an editable box a fixed/min height in CSS while leaving it in
    // "grow to fit content" mode is what caused the earlier bug: CodeMirror computed its internal
    // layout purely from content height, never stretching to actually fill the taller CSS box, so a
    // short scenario left a dead, non-editor gap below the real content.
    viewportMargin: readOnly ? Infinity : 10,
    lineWrapping: true,
    readOnly,
    foldGutter,
    gutters: foldGutter ? ['CodeMirror-linenumbers', 'CodeMirror-foldgutter'] : ['CodeMirror-linenumbers'],
  });
}

// JSON always gets fold support (brace/bracket folding matters most for JSON) — `readOnly` covers
// both the editable Body/step editors (false) and display-only viewers like Response bodies and
// history detail (true), one code path either way.
function attachJsonEditor(textarea, { readOnly = false } = {}) {
  return attachCodeEditor(textarea, { mode: { name: 'javascript', json: true }, readOnly, foldGutter: true });
}

function attachJsEditor(textarea) {
  return attachCodeEditor(textarea, { mode: 'javascript' });
}

// Display-only JSON (Response bodies, historical request/response) — same highlighting/folding as
// the editable JSON editor, just not editable.
function attachReadOnlyJsonViewer(textarea) {
  return attachJsonEditor(textarea, { readOnly: true });
}

// Autocomplete for assertion-code editors: always offers the fixed scope variables, `assert.<...>`
// matcher/log-check names, plus `shared.<name>` for every currently-defined shared assertion
// (looked up live via getSharedNames, so newly added ones show up without re-attaching anything).
// Triggers automatically after typing "shared."/"assert." and on Ctrl-Space anywhere else.
function attachAssertionAutocomplete(cm, getSharedNames) {
  const SCOPE_WORDS = ['request', 'response', 'matchedLogLines', 'steps', 'assert', 'shared'];
  const ASSERT_MEMBERS = [
    'logContains',
    'logContainsAny',
    'logNotContains',
    'toBe',
    'toEqual',
    'toContain',
    'toHaveLength',
    'toBeDefined',
    'toBeUndefined',
    'toBeNull',
    'toBeTruthy',
    'toBeFalsy',
    'toBeGreaterThan',
    'toBeGreaterThanOrEqual',
    'toBeLessThan',
    'toBeLessThanOrEqual',
    'toMatch',
    'toBeOneOf',
    'not',
  ];

  function hint(editor) {
    const cursor = editor.getCursor();
    const line = editor.getLine(cursor.line).slice(0, cursor.ch);

    const sharedMatch = line.match(/shared\.(\w*)$/);
    if (sharedMatch) {
      const partial = sharedMatch[1];
      const list = getSharedNames().filter((name) => name.startsWith(partial));
      return {
        list,
        from: CodeMirror.Pos(cursor.line, cursor.ch - partial.length),
        to: cursor,
      };
    }

    // Matches both `assert.<...>` (the log-check methods) and `assert(x).<...>`/`.not.<...>` (the
    // fluent chain) — any `.` preceded by "assert" or "not" text is close enough for a flat list of
    // member names; CodeMirror's hint UI doesn't need real parsing to be useful here.
    const assertMatch = line.match(/(?:assert|not)\.(\w*)$/);
    if (assertMatch) {
      const partial = assertMatch[1];
      const list = ASSERT_MEMBERS.filter((name) => name.startsWith(partial));
      return {
        list,
        from: CodeMirror.Pos(cursor.line, cursor.ch - partial.length),
        to: cursor,
      };
    }

    const wordMatch = line.match(/[\w$]+$/);
    const partial = wordMatch ? wordMatch[0] : '';
    const list = SCOPE_WORDS.filter((word) => word.startsWith(partial));
    return {
      list,
      from: CodeMirror.Pos(cursor.line, cursor.ch - partial.length),
      to: cursor,
    };
  }

  cm.setOption('extraKeys', { 'Ctrl-Space': (editor) => editor.showHint({ hint, completeSingle: false }) });
  cm.on('inputRead', (editor, change) => {
    if (change.text[0] === '.') {
      const cursor = editor.getCursor();
      const line = editor.getLine(cursor.line).slice(0, cursor.ch);
      if (/(?:shared|assert|not)\.$/.test(line)) {
        editor.showHint({ hint, completeSingle: false });
      }
    }
  });
}
