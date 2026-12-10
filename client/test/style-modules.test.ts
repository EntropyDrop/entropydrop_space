import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readClientStyleCss } from './style-css.ts';

test('client/src/style.css imports every stylesheet in client/src/styles without orphans', () => {
  const entryUrl = new URL('../src/style.css', import.meta.url);
  const stylesDirUrl = new URL('../src/styles/', import.meta.url);
  const manifest = readFileSync(entryUrl, 'utf8');
  const imported = [...manifest.matchAll(/^@import\s+['"]\.\/styles\/([^'"]+)['"]\s*;\s*$/gm)]
    .map(match => match[1]);
  const actual = readdirSync(stylesDirUrl)
    .filter(name => name.endsWith('.css'))
    .sort();

  assert.equal(new Set(imported).size, imported.length, 'style.css must not import the same module twice');
  assert.deepEqual([...imported].sort(), actual, 'every file in client/src/styles/ must be imported by style.css');

  for (const name of imported) {
    const fileUrl = new URL(name, stylesDirUrl);
    const content = readFileSync(fileUrl, 'utf8');
    // Check relative url(...) assets resolve on disk
    for (const match of content.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
      const target = match[1].trim();
      if (/^(https?:|data:|\/)/.test(target)) continue;
      assert.equal(existsSync(new URL(target, fileUrl)), true, `missing CSS asset ${target} referenced by ${name}`);
    }
    // Check balanced braces (outside block comments)
    const uncommented = content.replace(/\/\*[\s\S]*?\*\//g, '');
    let depth = 0;
    for (const ch of uncommented) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      assert.ok(depth >= 0, `unexpected closing brace in ${name}`);
    }
    assert.equal(depth, 0, `unclosed CSS block in ${name}`);
  }

  const combined = readClientStyleCss();
  assert.ok(combined.length > 100_000, 'resolved stylesheet should include all modular styles');
});
