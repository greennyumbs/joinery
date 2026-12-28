// Drives the built app against the throwaway server from `npm run test:db`.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { TMenuAction } from '../src/shared/types';

const SERVER = 'postgresql://postgres:test@127.0.0.1:55432';
/** Its own database, so this can run beside db.test.ts. */
const URL = `${SERVER}/pgc_e2e`;
const data = mkdtempSync(join(tmpdir(), 'pgc-e2e-'));
const shots = process.env.SHOTS;
let app: ElectronApplication;
let page: Page;
let db: pg.Client;
const problems: string[] = [];

const launch = async () => {
  // APP=path/to/binary tests a packaged build instead of out/.
  const executablePath = process.env.APP;
  const args = [`--user-data-dir=${data}`, '--use-mock-keychain'];
  app = await _electron.launch(executablePath ? { executablePath, args } : { args: ['.', ...args] });
  page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
};
const menu = (action: TMenuAction) =>
  app.evaluate(({ BrowserWindow }, a) => BrowserWindow.getAllWindows()[0].webContents.send('menu', a), action);
/** Answers the next native question: 0 accepts, 1 cancels. */
const answer = (response: number) =>
  app.evaluate(({ dialog }, r) => {
    dialog.showMessageBox = (async () => ({ response: r, checkboxChecked: false })) as never;
  }, response);
const shot = async (name: string) => void (shots && (await page.screenshot({ path: join(shots, `${name}.png`) })));
const button = (name: string | RegExp, exact = true) => page.getByRole('button', { name, exact }).locator('visible=true');
const cell = (text: string) => page.getByRole('gridcell', { name: text, exact: true }).locator('visible=true');
const one = async (sql: string) => (await db.query({ text: sql, rowMode: 'array' })).rows[0]?.[0];

const addConnection = async (name: string, group: string, env: string) => {
  await menu('new-connection');
  await page.getByLabel('Connection URL').fill(URL);
  await page.keyboard.press('Enter');
  expect(await page.getByRole('dialog').getByLabel('Port').inputValue()).toBe('55432');
  await page.getByRole('dialog').getByLabel('ชื่อ', { exact: true }).fill(name);
  await page.getByRole('dialog').getByLabel('Group').selectOption({ label: group });
  await page.getByRole('dialog').getByLabel('Environment').selectOption(env);
  await button('Test').click();
  await page.getByText(/ต่อได้ PostgreSQL 17/).waitFor();
  await shot(`form-${name}`);
  await button('Save').click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
};

beforeAll(async () => {
  const admin = new pg.Client(`${SERVER}/postgres`);
  await admin.connect();
  await admin.query('drop database if exists pgc_e2e with (force)');
  await admin.query('create database pgc_e2e');
  await admin.end();
  db = new pg.Client(URL);
  await db.connect();
  await db.query(`drop schema public; create schema shop;
    create table shop.users (id bigserial primary key, username text not null, status text default 'active',
      balance numeric(14,2) not null default 0, meta jsonb, created_at timestamptz not null default now());
    insert into shop.users (username, balance, meta) select 'demo_' || g, g * 1.25,
      case when g % 3 = 0 then null else jsonb_build_object('lang', 'th', 'n', g) end from generate_series(1, 1000) g;
    create table shop.odd (id int primary key, note text, "constructor" text);
    insert into shop.odd select g * 10, 'n' || g, 'c' from generate_series(1, 9) g;
    update shop.odd set note = E'line1\\nline2' where id = 90;
    create table shop.no_pk (a int); insert into shop.no_pk values (1);
    create view shop.rich as select * from shop.users where balance > 1000; analyze;`);
  await launch();
});
afterAll(async () => {
  await db?.end();
  await app?.close();
});

test('groups connections and opens several at once', async () => {
  for (const name of ['Local', 'Production']) {
    await button('New group').click();
    await page.getByLabel('ชื่อ group').fill(name);
    await button('Save').click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  }
  await addConnection('dev', 'Local', 'local');
  await addConnection('live', 'Production', 'production');
  await button('dev').click();
  await button('users').waitFor();
  await button(/^live/, false).first().click();
  await button('Read-only').waitFor();
  // Dragging moves a connection between groups.
  await button('dev').dragTo(button('Production'));
  await page.waitForFunction(() => document.querySelectorAll('.connections > div')[1].querySelectorAll('.nested').length === 2);
  await button('dev').dragTo(button('Local'));
  await page.waitForFunction(() => document.querySelectorAll('.connections > div')[0].querySelectorAll('.nested').length === 1);
});

test('fills the form from a pasted TablePlus SSH URL', async () => {
  await menu('new-connection');
  const form = page.getByRole('dialog');
  const paste = (text: string) =>
    page.getByLabel('Connection URL').evaluate((el, t) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', t);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, text);
  await paste('postgresql+ssh://oops');
  await form.getByText('อ่าน URL นี้ไม่ได้').waitFor();
  await paste(
    'postgresql+ssh://ec2-user@203.0.113.7/app_dev:s3cret@db.example.com/base_dev?statusColor=007F3D&env=development&name=Base%20Dev&tLSMode=0&usePrivateKey=true',
  );
  await form.getByText('เหลือเลือกไฟล์ private key').waitFor();
  const value = (label: string) => form.getByLabel(new RegExp(`^${label}`)).inputValue();
  expect(await Promise.all(['ชื่อ', 'Environment', 'Host', 'User', 'Password', 'Database', 'SSL', 'SSH host', 'SSH user', 'Login ด้วย'].map(value))).toEqual([
    'Base Dev', 'development', 'db.example.com', 'app_dev', 's3cret', 'base_dev', 'require', '203.0.113.7', 'ec2-user', 'key',
  ]);
  expect(await value('Connection URL')).toBe('');
  // Without a key file, Test must point at the empty field instead of trying.
  await button('Test').click();
  expect(await form.locator('input:invalid').count()).toBe(1);
  await shot('ssh-url');
  await page.keyboard.press('Escape');
  await form.waitFor({ state: 'detached' });
});

test('browses, sorts, filters and counts', async () => {
  await button('dev').click();
  await button('users').click();
  await cell('demo_1').waitFor();
  await shot('table-light');
  await button('หน้าถัดไป').click();
  await cell('demo_301').waitFor();
  await page.getByRole('columnheader', { name: 'balance' }).getByRole('button').click();
  await page.getByRole('columnheader', { name: 'balance' }).getByRole('button').click();
  await cell('demo_1000').waitFor();
  await button('Filter').click();
  await page.getByLabel('Column', { exact: true }).locator('visible=true').selectOption('username');
  await page.getByLabel('Operator').locator('visible=true').selectOption('contains');
  await page.getByLabel('Value', { exact: true }).locator('visible=true').fill('_99');
  await button('Apply').click();
  await button('?').click();
  await button('11').waitFor();
  await button('ลบ filter').click();
  await button(/^~1,000/).waitFor();
  await page.getByRole('columnheader', { name: 'balance' }).getByRole('button').click();
  await cell('demo_1').waitFor();
  await button('Structure').click();
  await page.getByText('bigint', { exact: true }).waitFor();
  await shot('structure');
  await button('Data').click();
});

test('stages edits, previews them and commits together', async () => {
  await cell('demo_1').dblclick();
  await page.getByLabel('แก้ค่า').fill("o'neil");
  await page.keyboard.press('Enter');
  await cell('demo_2').click();
  await page.keyboard.press('Delete');
  await button('Row').click();
  await page.locator('.tr.new [role=gridcell]').nth(1).dblclick();
  await page.getByLabel('แก้ค่า').fill('added');
  await page.keyboard.press('Tab');
  await button('Preview SQL').waitFor();
  expect(await page.locator('.pending').textContent()).toContain('3');
  expect(await one('select count(*) from shop.users')).toBe('1000');
  await button('Preview SQL').click();
  await shot('preview');
  const sql = await page.locator('.sql-preview').textContent();
  expect(sql).toContain(`DELETE FROM "shop"."users" WHERE "id" = '2';`);
  expect(sql).toContain(`SET "username" = 'o''neil' WHERE "id" = '1';`);
  expect(sql).toContain(`("username") VALUES ('added');`);
  await page.getByRole('dialog').getByRole('button', { name: 'Commit' }).click();
  await page.getByText('Commit แล้ว 3 รายการ').waitFor();
  expect(await one('select username from shop.users where id = 1')).toBe("o'neil");
  expect(await one('select status from shop.users where username = $$added$$')).toBe('active');
  expect(await one('select count(*) from shop.users where id = 2')).toBe('0');
});

test('edits JSON in the inspector, and a conflict keeps the pending edits', async () => {
  await page.locator('.grid:visible').evaluate((el) => el.scrollTo(0, 0));
  await cell('demo_4').click();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  const value = page.getByLabel('ค่า meta');
  expect(await value.inputValue()).toBe('{\n  "n": 4,\n  "lang": "th"\n}');
  await value.fill('{"n": 5}');
  await shot('edit-light');
  await db.query(`update shop.users set meta = '{"n": 99}' where id = 4`);
  await menu('commit');
  await page.getByText(/ถูกแก้จากที่อื่น \(meta\)/).waitFor();
  expect(await one('select meta from shop.users where id = 4')).toEqual({ n: 99 });
  await button('แก้ค้าง 1', false).waitFor({ state: 'detached' }).catch(() => {});
  expect(await page.locator('.pending').isVisible()).toBe(true);
  // Declining to discard keeps the edit through a refresh and a closed tab.
  await answer(1);
  await menu('refresh');
  await menu('close-tab');
  expect(await page.locator('.pending').isVisible()).toBe(true);
  await button('Discard').click();
  expect(await value.inputValue()).toContain('"n": 4');
  await menu('refresh');
  await cell('{"n": 99}').waitFor();
});

test('an open cell editor never writes to another row or loses text', async () => {
  await button('odd').click();
  await cell('n2').click();
  await page.keyboard.press('Delete');
  await cell('n5').dblclick();
  await page.getByLabel('แก้ค่า').fill('typed');
  // Two events before React re-renders, as a held key would send.
  await Promise.all([menu('commit'), menu('commit')]);
  await page.getByText('Commit แล้ว 2 รายการ').locator('visible=true').waitFor();
  expect(await page.getByLabel('แก้ค่า').count()).toBe(0);
  expect((await db.query(`select string_agg(id || note, ',' order by id) s from shop.odd where id < 80`)).rows[0].s).toBe(
    '10n1,30n3,40n4,50typed,60n6,70n7',
  );
  await cell('n6').dblclick();
  await page.getByLabel('แก้ค่า').fill('dropped');
  await page.keyboard.press('Escape');
  expect(await page.locator('.pending:visible').count()).toBe(0);
  await button('Row').click();
  await page.locator('.tr.new:visible [role=gridcell]').first().dblclick();
  await page.getByLabel('แก้ค่า').fill('1');
  await Promise.all([menu('commit'), menu('commit')]);
  await page.getByText('Commit แล้ว 1 รายการ').locator('visible=true').waitFor();
  expect(await one('select count(*) from shop.odd where id = 1')).toBe('1');
  // Saving from the inspector may move the row, so the selection must not stay on its position.
  await cell('n1').click();
  const note = page.getByLabel('ค่า note').locator('visible=true');
  await note.fill('kept');
  await menu('commit');
  await note.waitFor({ state: 'detached' });
  await page.keyboard.insertText('MORE');
  expect(await page.locator('.pending:visible').count()).toBe(0);
  expect(await one('select note from shop.odd where id = 10')).toBe('kept');
  // Typing and erasing leaves NULL alone.
  await page.locator('.td.null:visible').first().dblclick();
  await page.getByLabel('แก้ค่า').fill('a');
  await page.keyboard.press('Enter');
  await page.locator('.pending:visible').waitFor();
  await page.keyboard.press('Enter');
  await page.getByLabel('แก้ค่า').fill('');
  await page.keyboard.press('Enter');
  expect(await page.locator('.pending:visible').count()).toBe(0);
});

test('multi-line values keep their line breaks', async () => {
  await cell('line1 line2').dblclick();
  const value = page.getByLabel('ค่า note').locator('visible=true');
  expect(await value.evaluate((el) => el === document.activeElement)).toBe(true);
  await value.press('Meta+ArrowDown');
  await page.keyboard.insertText('!');
  await menu('commit');
  await page.waitForFunction(() => !document.querySelector('section:not([hidden]) .pending'));
  expect(await one('select note from shop.odd where id = 90')).toBe('line1\nline2!');
});

test('closing a tab with an open transaction asks first', async () => {
  await menu('new-query');
  await page.locator('.cm-content:visible').click();
  await page.keyboard.insertText('begin;');
  await page.keyboard.press('Meta+Enter');
  await page.getByText('transaction เปิดค้าง').waitFor();
  await answer(1);
  await menu('close-tab');
  expect(await page.getByText('transaction เปิดค้าง').isVisible()).toBe(true);
  await answer(0);
  await menu('close-tab');
  await page.getByText('transaction เปิดค้าง').waitFor({ state: 'detached' });
});

test('tables without a primary key and views are not editable', async () => {
  for (const [name, why] of [['no_pk', 'ไม่มี primary key'], ['rich', 'แก้ได้เฉพาะ table']]) {
    await menu('quick-open');
    await page.getByLabel('ชื่อ table').fill(name);
    await page.keyboard.press('Enter');
    await page.getByText(why).locator('visible=true').waitFor();
    expect(await button('Row').count()).toBe(0);
  }
});

test('runs SQL, shows errors, exports and remembers history', async () => {
  await menu('new-query');
  const editor = page.locator('.cm-content:visible');
  await editor.click();
  await page.keyboard.insertText('select 1 as one;\nselect id, username from shop.users order by id;');
  await page.keyboard.press('Meta+Enter');
  await page.getByText(/แสดง 1,000 row แรก|1,000 row/).locator('visible=true').first().waitFor();
  expect(await page.getByRole('columnheader', { name: 'one' }).locator('visible=true').count()).toBe(0);
  await page.keyboard.press('Meta+Shift+Enter');
  await button('1. SELECT').click();
  await cell('1').waitFor();
  const csv = join(data, 'out.csv');
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as never;
  }, csv);
  await button('Export CSV').click();
  await page.getByText('บันทึก 1 row แล้ว').waitFor();
  expect(readFileSync(csv, 'utf8')).toBe('one\r\n1\r\n');
  await shot('sql');
  await editor.click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText('select nope');
  await page.keyboard.press('Meta+Enter');
  await page.getByText('column "nope" does not exist').waitFor();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText('select pg_sleep(30)');
  await page.keyboard.press('Meta+Enter');
  await button('Cancel').click();
  await page.getByText(/canceling statement/).waitFor();
  await button('History').click();
  await page.getByRole('dialog').getByText('select nope').waitFor();
  await page.keyboard.press('Escape');
});

test('production refuses writes until unlocked', async () => {
  await button(/^live/, false).first().click();
  await menu('new-query');
  await page.locator('.cm-content:visible').click();
  await page.keyboard.insertText('commit; delete from shop.no_pk');
  await page.keyboard.press('Meta+Shift+Enter');
  await page.getByText(/read-only transaction/).waitFor();
  await answer(1);
  await button('Read-only').click();
  await button('Read-only').waitFor();
  await answer(0);
  await button('Read-only').click();
  await button('เขียนได้').waitFor();
  expect(await one('select count(*) from shop.no_pk')).toBe('1');
  await page.locator('.cm-content:visible').click();
  await page.keyboard.press('Meta+Shift+Enter');
  await page.getByText('DELETE · 1 row').waitFor();
  await button('เขียนได้').click();
  await button('Read-only').waitFor();
});

test('themes apply, custom ones are saved, and everything survives a restart', async () => {
  await button('Theme').click();
  await button('ดำ/แดง').click();
  await shot('themes');
  const font = () => page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(await font()).toContain('Anuphan');
  expect(await page.evaluate(() => document.fonts.check("13px 'Anuphan Variable'", 'กa'))).toBe(true);
  const gleam = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--gleam').trim());
  expect(await gleam()).not.toBe('transparent');
  await page.getByLabel('แสงเงาพาดเฉียง').click();
  await page.waitForFunction(() => document.documentElement.dataset.reflection === 'off');
  expect(await gleam()).toBe('transparent');
  await shot('themes-no-reflection');
  await button('Classic').click();
  await page.waitForFunction(() => document.documentElement.dataset.ui === 'classic');
  expect(await font()).toBe('system-ui, sans-serif');
  await page.getByLabel('ชื่อ theme ใหม่').fill('ชมพู');
  await button('บันทึกและใช้').click();
  await button('ชมพู').waitFor();
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--ac'))).toBe('#e0457b');
  await button('ดำ/แดง').click();
  await page.keyboard.press('Escape');
  await shot('sql-dark-classic');
  await app.close();
  expect(readFileSync(join(data, 'state.json'), 'utf8')).not.toContain('"test"');
  await launch();
  await button('dev').click();
  await button('users').click();
  expect(await page.evaluate(() => document.documentElement.dataset.mode)).toBe('dark');
  expect(await page.evaluate(() => document.documentElement.dataset.ui)).toBe('classic');
  await button('Theme').click();
  await button('Glass').click();
  expect(await page.getByLabel('แสงเงาพาดเฉียง').isChecked()).toBe(false);
  await page.keyboard.press('Escape');
  await cell('demo_3').click();
  await shot('table-dark');
  expect(problems).toEqual([]);
});

test('the renamed app still opens the data folder of PG Client', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pgc-home-'));
  const executablePath = process.env.APP;
  const other = await _electron.launch({
    ...(executablePath && { executablePath }),
    args: [...(executablePath ? [] : ['.']), '--use-mock-keychain'],
    env: { ...process.env, CFFIXED_USER_HOME: home } as Record<string, string>,
  });
  await other.firstWindow();
  const found = await other.evaluate(({ app: a }) => ({ name: a.name, folder: a.getPath('userData') }));
  await other.close();
  expect(found.name).toBe('GamblePlus');
  expect(found.folder).toContain(join(home, 'Library/Application Support/PG Client'));
});
