import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeCodeLines, evaluateTodoContract } from '../shared/todoContract.js';

test('Rust: //!, ///, //, nested /* */ and blank lines never count; trailing comments keep the code line', () => {
  const source = [
    '//! Module docs',
    '//! more docs',
    '',
    '/// Item doc',
    '/* block',
    '   /* nested */ still comment',
    '*/',
    'pub struct A; // trailing comment',
    '',
    'fn f<\'a>(s: &\'a str) -> char {',
    '    let url = "http://not-a-comment"; ',
    '    let c = \'/\';',
    '    let raw = r#"',
    '// inside raw string = code',
    '"#;',
    '    \'x\'',
    '}',
  ].join('\n');
  assert.deepEqual(analyzeCodeLines(source, 'src/a.rs'), {
    codeLines: 9,
    commentLines: 6,
    blankLines: 2,
    totalLines: 17,
    language: 'rust',
  });
});

test('TypeScript: JSDoc and line comments excluded, comment markers inside strings are code', () => {
  const source = [
    '/**',
    ' * JSDoc',
    ' */',
    'export const a = "/* not comment */";',
    "const b = '// not comment';",
    'const t = `',
    '// template body is code',
    '`;',
    '// done',
    '',
  ].join('\r\n');
  const stats = analyzeCodeLines(source, 'x.ts');
  assert.equal(stats.codeLines, 5);
  assert.equal(stats.commentLines, 4);
  assert.equal(stats.blankLines, 0);
  assert.equal(stats.totalLines, 9);
});

test('Python: docstrings and # comments excluded, assigned triple-quoted strings are code', () => {
  const source = [
    '"""Module docstring',
    'spanning lines."""',
    '# comment',
    'def f():',
    "    '''Function docstring.'''",
    '    x = """',
    '    data',
    '    """',
    '    return x  # trailing',
    '',
  ].join('\n');
  const stats = analyzeCodeLines(source, 'mod.py');
  assert.equal(stats.codeLines, 5);
  assert.equal(stats.commentLines, 4);
  assert.equal(stats.blankLines, 0);
});

test('Lua block vs line comments, SQL, HTML, and plain text are all explicit about their syntax family', () => {
  assert.equal(analyzeCodeLines('--[[\nblock\n]]\n-- line\nlocal x = 1\n', 'a.lua').codeLines, 1);
  assert.equal(analyzeCodeLines('-- c\nSELECT 1; /* c */\n', 'q.sql').codeLines, 1);
  assert.equal(analyzeCodeLines('<!-- c\n-->\n<div>x</div>\n', 'i.html').codeLines, 1);
  const plain = analyzeCodeLines('hello\n\n// world\n', 'notes.unknownext');
  assert.equal(plain.language, 'plain');
  assert.equal(plain.codeLines, 2);
  assert.equal(plain.blankLines, 1);
});

test('Empty and comment-only files count zero code lines and fail a minimum', () => {
  assert.equal(analyzeCodeLines('', 'a.rs').codeLines, 0);
  const onlyDocs = analyzeCodeLines('//! a\n//! b\n\n/// c\n', 'a.rs');
  assert.equal(onlyDocs.codeLines, 0);
  assert.equal(onlyDocs.commentLines, 3);
  const checks = evaluateTodoContract({ expectedFile: 'a.rs', minLines: 1, maxLines: null }, 'a.rs', onlyDocs.codeLines);
  assert.equal(checks.minLinesOk, false);
});
