import type { IField, TCell, TExportFormat, TRow } from './types';

const csvCell = (v: TCell) => {
  if (v === null) return '';
  // An empty string is quoted, so it stays distinct from NULL.
  return v === '' || /[",\t\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
};

export const BOOL = 16;
/** An edited cell holds what was typed, so it may be `true`; undefined when it is no clear true or false. */
export function readBool(v: TCell, oid: number): boolean | undefined {
  if (oid !== BOOL || v === null) return undefined;
  return /^(t|true)$/i.test(v) ? true : /^(f|false)$/i.test(v) ? false : undefined;
}

const JSON_TYPES = new Set([114, 3802]);
const NUMBERS = new Set([21, 23, 700, 701]);
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?(e[+-]?\d+)?$/i;

/**
 * int8 and numeric stay strings: a JSON number would lose digits in most readers.
 * An edited cell may hold no number at all.
 */
function jsonCell(v: TCell, oid: number): string {
  if (v === null) return 'null';
  const bool = readBool(v, oid);
  if (bool !== undefined) return String(bool);
  if (JSON_TYPES.has(oid)) return v;
  if (NUMBERS.has(oid) && JSON_NUMBER.test(v)) return v;
  return JSON.stringify(v);
}

/** What Cmd+C puts on the clipboard for whole rows; spreadsheets paste it into cells. */
export const toTsv = (rows: TRow[]) => rows.map((row) => row.map((v) => (v === '' ? '' : csvCell(v))).join('\t')).join('\n');

/** Chunk writer, so a large table never has to fit in memory. */
export function exporter(fields: IField[], format: TExportFormat) {
  if (format === 'csv') {
    const line = (row: TRow) => `${row.map(csvCell).join(',')}\r\n`;
    return { head: line(fields.map((f) => f.name)), chunk: (rows: TRow[]) => rows.map(line).join(''), tail: '' };
  }
  let first = true;
  // Repeated names (a.id, b.id) would overwrite each other in an object.
  const used = new Set<string>();
  const keys = fields.map(({ name }) => {
    let key = name;
    for (let n = 2; used.has(key); n++) key = `${name}_${n}`;
    used.add(key);
    return JSON.stringify(key);
  });
  const object = (row: TRow) => {
    const prefix = first ? '\n' : ',\n';
    first = false;
    return `${prefix}  {${row.map((v, i) => `${keys[i]}: ${jsonCell(v, fields[i].oid)}`).join(', ')}}`;
  };
  return { head: '[', chunk: (rows: TRow[]) => rows.map(object).join(''), tail: '\n]\n' };
}
