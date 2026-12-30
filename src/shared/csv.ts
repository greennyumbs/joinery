import { tr } from './i18n';
import type { TCell, TRow } from './types';

export const DELIMITERS = [',', ';', '\t', '|'] as const;

/** The candidate that occurs most in the first line, outside quotes. */
export function guessDelimiter(text: string): string {
  const line = text.replace(/"(?:[^"]|"")*("|$)/g, '').match(/[^\r\n]*/)![0];
  const count = (d: string) => line.split(d).length;
  return [...DELIMITERS].sort((a, b) => count(b) - count(a))[0];
}

/**
 * Reads CSV in pieces of any size. As in Postgres, an empty cell is NULL and a quoted one ("") is an
 * empty string. A blank line comes out as one NULL cell.
 */
export function csvReader(delimiter: string) {
  const stop = new RegExp(`[\\r\\n${delimiter === '|' ? '\\|' : delimiter}]`, 'g');
  let row: TRow = [];
  let cell = '';
  let quoted = false;
  let inside = false;
  /** A quote ended the last piece: the next character tells whether it was the closing one. */
  let pending = false;
  let afterCr = false;
  return {
    push(text: string): TRow[] {
      const rows: TRow[] = [];
      const endCell = () => {
        row.push(cell === '' && !quoted ? null : cell);
        cell = '';
        quoted = false;
      };
      let i = 0;
      while (i < text.length) {
        if (pending) {
          pending = false;
          if (text[i] === '"') {
            cell += '"';
            i++;
          } else inside = false;
          continue;
        }
        if (inside) {
          const at = text.indexOf('"', i);
          cell += text.slice(i, at < 0 ? undefined : at);
          i = at < 0 ? text.length : at + 1;
          pending = at >= 0;
          continue;
        }
        if (afterCr) {
          afterCr = false;
          if (text[i] === '\n') {
            i++;
            continue;
          }
        }
        // Elsewhere in a cell a quote is just a character, as in 5" pipe.
        if (text[i] === '"' && cell === '' && !quoted) {
          quoted = inside = true;
          i++;
          continue;
        }
        stop.lastIndex = i;
        const at = stop.exec(text)?.index ?? text.length;
        cell += text.slice(i, at);
        i = at + 1;
        if (at === text.length) break;
        endCell();
        if (text[at] === delimiter) continue;
        afterCr = text[at] === '\r';
        rows.push(row);
        row = [];
      }
      return rows;
    },
    end(): TRow[] {
      if (inside && !pending) throw new Error(tr('ไฟล์จบโดยที่เครื่องหมาย " ยังไม่ปิด', 'The file ends inside a quoted field'));
      if (!row.length && cell === '' && !quoted) return [];
      row.push(cell === '' && !quoted ? null : cell);
      return [row];
    },
  };
}

const ESCAPES: Record<string, string> = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' };
/** One line of COPY's text format. */
export const copyLine = (row: TCell[]) =>
  `${row.map((v) => (v === null ? '\\N' : v.replace(/[\\\t\n\r]/g, (c) => ESCAPES[c]))).join('\t')}\n`;
