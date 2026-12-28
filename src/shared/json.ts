/** Re-indents JSON by token. Unlike JSON.parse, it cannot change a long number. */
export function formatJson(text: string): string {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
  let depth = 0;
  let out = '';
  const newline = () => `\n${'  '.repeat(depth)}`;
  tokens.forEach((t, i) => {
    if (t === '{' || t === '[') {
      depth++;
      out += t;
      if (!'}]'.includes(tokens[i + 1] ?? '}')) out += newline();
    } else if (t === '}' || t === ']') {
      depth = Math.max(0, depth - 1);
      if (!'{['.includes(tokens[i - 1] ?? '{')) out += newline();
      out += t;
    } else if (t === ',') out += t + newline();
    else out += t === ':' ? ': ' : t;
  });
  return out;
}
