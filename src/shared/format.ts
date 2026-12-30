import { tr } from './i18n';
import { formatDialect, postgresql } from 'sql-formatter';

const squeeze = (sql: string) => sql.replace(/\s+/g, '');

/** Lays out SQL again. Throws rather than return text that differs in more than white space. */
export function formatSql(sql: string): string {
  const out = formatDialect(sql, { dialect: postgresql, tabWidth: 2, linesBetweenQueries: 1 });
  if (squeeze(out) !== squeeze(sql)) throw new Error(tr('ผลลัพธ์ไม่ตรงกับ SQL เดิม', 'The result does not match the original SQL'));
  return out;
}
