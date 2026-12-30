import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAst } from 'vite';
import { expect, test } from 'vitest';

const THAI = /[\u0e00-\u0e7f]/;
const src = join(import.meta.dirname, '../src');

test('every Thai text is the first argument of tr(), next to an English one', () => {
  const wrong: string[] = [];
  let translated = 0;
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || file.endsWith('i18n.ts')) continue;
    // Comments are not in the tree. A Thai text is found wherever it stands: a string, a template, JSX or a key.
    const visit = (node: unknown) => {
      if (typeof node === 'string') return void (THAI.test(node) && wrong.push(`${file}: ${node.trim()}`));
      if (!node || typeof node !== 'object') return;
      const call = node as { type?: string; callee?: { name?: string }; arguments?: unknown[] };
      if (call.type !== 'CallExpression' || call.callee?.name !== 'tr') return Object.values(node).forEach(visit);
      translated++;
      expect(call.arguments).toHaveLength(2);
      visit(call.arguments![1]);
    };
    visit(parseAst(readFileSync(join(src, file), 'utf8'), { lang: file.endsWith('x') ? 'tsx' : 'ts' }));
  }
  expect(wrong).toEqual([]);
  expect(translated).toBeGreaterThan(200);
});
