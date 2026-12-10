import { readFileSync } from 'node:fs';

const IMPORT_RE = /^@import\s+['"]([^'"]+)['"]\s*;\s*$/;

function readCssTree(entryUrl: URL, visited: Set<string>): string {
  const key = entryUrl.href;
  if (visited.has(key)) return '';
  visited.add(key);
  const raw = readFileSync(entryUrl, 'utf8');
  return raw
    .split('\n')
    .map(line => {
      const match = IMPORT_RE.exec(line.trim());
      if (!match) return line;
      return readCssTree(new URL(match[1], entryUrl), visited);
    })
    .join('\n');
}

export function readClientStyleCss(): string {
  return readCssTree(new URL('../src/style.css', import.meta.url), new Set());
}
