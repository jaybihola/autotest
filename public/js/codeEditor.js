// Thin wrapper around CodeMirror 5 (loaded via CDN in workbench.html). Kept in one place so every
// JSON/JS editing surface in the app looks and behaves the same way.

function attachCodeEditor(textarea, { mode }) {
  return CodeMirror.fromTextArea(textarea, {
    mode,
    theme: 'material-darker',
    lineNumbers: true,
    tabSize: 2,
    indentUnit: 2,
    viewportMargin: Infinity,
    lineWrapping: true,
  });
}

function attachJsonEditor(textarea) {
  return attachCodeEditor(textarea, { mode: { name: 'javascript', json: true } });
}

function attachJsEditor(textarea) {
  return attachCodeEditor(textarea, { mode: 'javascript' });
}

// Autocomplete for assertion-code editors: always offers the fixed scope variables, plus
// `shared.<name>` for every currently-defined shared assertion (looked up live via getSharedNames,
// so newly added ones show up without re-attaching anything). Triggers automatically after typing
// "shared." and on Ctrl-Space anywhere else in the editor.
function attachAssertionAutocomplete(cm, getSharedNames) {
  const SCOPE_WORDS = ['request', 'response', 'matchedLogLines', 'shared'];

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
      if (/shared\.$/.test(line)) {
        editor.showHint({ hint, completeSingle: false });
      }
    }
  });
}
