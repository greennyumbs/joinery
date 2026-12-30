import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { tr } from '../shared/i18n';
import { csvReader, guessDelimiter } from '../shared/csv';
import type { ICsv, TRow } from '../shared/types';

const SAMPLE = 6;
const NOT_THIS_ENCODING = 'ERR_ENCODING_INVALID_ENCODED_DATA';

export interface ICsvFile {
  path: string;
  /** Changes whenever the file is saved again. */
  version: string;
}

const versionOf = async (path: string) => {
  const { ino, size, mtimeMs } = await stat(path);
  return [ino, size, mtimeMs].join();
};
/** The mapping and the encoding belong to the file as it was shown. */
export async function assertUnchanged({ path, version }: ICsvFile) {
  if ((await versionOf(path)) !== version) throw new Error(tr('ไฟล์ถูกแก้หลังจากเปิดหน้าต่างนี้ กด “อ่านไฟล์ใหม่” ก่อน', 'The file changed after this window opened. Press “Reload file” first'));
}

/** Chosen files, by id: the window never names a path to read. */
export class CsvFiles {
  private readonly files = new Map<string, ICsvFile>();

  async open(path: string, delimiter?: string): Promise<ICsv> {
    const file = { path, version: await versionOf(path) };
    const csv = { id: randomUUID(), ...(await inspectCsv(path, delimiter)) };
    await assertUnchanged(file);
    this.files.set(csv.id, file);
    return csv;
  }
  reopen = (id: string, delimiter: string) => this.open(this.get(id).path, delimiter);
  get(id: string): ICsvFile {
    const file = this.files.get(id);
    if (!file) throw new Error(tr('ไม่พบไฟล์ ให้เลือกใหม่', 'File not found. Choose it again'));
    return file;
  }
}

async function* textOf(path: string, encoding: string): AsyncGenerator<string> {
  const decoder = new TextDecoder(encoding, { fatal: true });
  // Control characters no real file holds: this is UTF-8 with a broken byte, read as Windows-874.
  const check = (text: string) => {
    if (encoding !== 'windows-874' || !/[\x80-\x9f]/.test(text)) return text;
    throw Object.assign(new Error('not Windows-874'), { code: NOT_THIS_ENCODING });
  };
  for await (const chunk of createReadStream(path, { highWaterMark: 256 * 1024 })) yield check(decoder.decode(chunk, { stream: true }));
  yield decoder.decode();
}

/**
 * Every row must be as wide as the first. Blank lines are left out, unless the file has one column;
 * `blanks` collects where they were, so that rows can still be numbered as in the file.
 */
export async function* rowsOf(path: string, encoding: string, delimiter: string, blanks: number[] = []): AsyncGenerator<TRow[]> {
  const reader = csvReader(delimiter);
  let width = 0;
  let count = 0;
  const check = (rows: TRow[]) =>
    rows.filter((row) => {
      count++;
      if (row.length === 1 && row[0] === null && width !== 1) return void blanks.push(count);
      width ||= row.length;
      if (row.length !== width) throw new Error(tr(`แถวที่ ${count} ในไฟล์มี ${row.length} ช่อง แต่แถวแรกมี ${width} ช่อง`, `Row ${count} of the file has ${row.length} fields, but the first row has ${width}`));
      return true;
    });
  for await (const text of textOf(path, encoding)) yield check(reader.push(text));
  yield check(reader.end());
}

/** Reads the whole file, so that a broken row or encoding shows before anything is written. */
export async function inspectCsv(path: string, delimiter?: string): Promise<Omit<ICsv, 'id'>> {
  const file = await open(path);
  const start = Buffer.alloc(64 * 1024);
  const { bytesRead } = await file.read(start, 0, start.length, 0).finally(() => file.close());
  const bom = start.subarray(0, 2).toString('hex');
  const encodings = bom === 'fffe' ? ['utf-16le'] : bom === 'feff' ? ['utf-16be'] : ['utf-8', 'windows-874'];
  for (const encoding of encodings) {
    const separator = delimiter ?? guessDelimiter(new TextDecoder(encoding).decode(start.subarray(0, bytesRead)));
    const csv: Omit<ICsv, 'id'> = { name: basename(path), encoding, delimiter: separator, sample: [], rows: 0, problem: null };
    try {
      for await (const rows of rowsOf(path, encoding, separator)) {
        if (csv.sample.length < SAMPLE) csv.sample.push(...rows.slice(0, SAMPLE - csv.sample.length));
        csv.rows += rows.length;
      }
      if (!csv.rows) csv.problem = tr('ไฟล์นี้ว่าง', 'This file is empty');
      return csv;
    } catch (e) {
      // Not UTF-8: Excel on a Thai Windows saves CSV as Windows-874.
      if ((e as NodeJS.ErrnoException).code === NOT_THIS_ENCODING) continue;
      if ((e as NodeJS.ErrnoException).code) throw e;
      return { ...csv, problem: (e as Error).message };
    }
  }
  throw new Error(tr('อ่านตัวหนังสือในไฟล์นี้ไม่ได้ ให้บันทึกเป็น CSV UTF-8 ก่อน', 'Cannot read the text in this file. Save it as CSV UTF-8 first'));
}
