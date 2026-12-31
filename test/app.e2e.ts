// Drives the built app against the throwaway server from `npm run test:db`.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
const shot = async (name: string) => {
  // "disabled" finishes the opening animations, which would leave a half-faded picture.
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`), animations: 'disabled' });
};
const button = (name: string | RegExp, exact = true) => page.getByRole('button', { name, exact }).locator('visible=true');
const cell = (text: string) => page.getByRole('gridcell', { name: text, exact: true }).locator('visible=true');
const one = async (sql: string) => (await db.query({ text: sql, rowMode: 'array' })).rows[0]?.[0];

const relation = (name: string) => page.locator('.relations').getByRole('button', { name, exact: true });
/** Picks an entry whenever a native menu opens, and records every entry offered. One in a submenu is "Menu > Entry". */
const choose = (label: string) =>
  app.evaluate(({ Menu, clipboard }, l) => {
    const seen = globalThis as unknown as { offered: string[]; copied: string };
    // The developer's own clipboard stays untouched.
    clipboard.writeText = (text: string) => void (seen.copied = text);
    Menu.prototype.popup = function (options) {
      const all = this.items.flatMap((i) => (i.submenu ? i.submenu.items.map((s) => ({ path: `${i.label} > ${s.label}`, item: s })) : { path: i.label, item: i }));
      seen.offered = all.filter(({ item }) => item.enabled && item.type !== 'separator').map(({ path }) => path);
      options?.callback?.();
      all.find(({ path }) => path === l)?.item.click();
    };
  }, label);
const copied = () => app.evaluate(() => (globalThis as unknown as { copied: string }).copied);
const offered = () => app.evaluate(() => (globalThis as unknown as { offered: string[] }).offered);

const addConnection = async (name: string, group: string, env: string) => {
  await menu('new-connection');
  await page.getByLabel('Connection URL').fill(URL);
  await page.keyboard.press('Enter');
  expect(await page.getByRole('dialog').getByLabel('Port').inputValue()).toBe('55432');
  await page.getByRole('dialog').getByLabel('ชื่อ', { exact: true }).fill(name);
  // The list is the app's own, so it takes real clicks. Escape closes it and leaves the dialog open.
  const form = page.getByRole('dialog');
  await form.getByLabel('Group').click();
  await page.getByRole('option', { name: group, exact: true }).waitFor();
  await shot(`select-${name}`);
  await page.keyboard.press('Escape');
  await page.getByRole('option', { name: group, exact: true }).waitFor({ state: 'hidden' });
  await form.getByLabel('Group').click();
  await page.getByRole('option', { name: group, exact: true }).click();
  expect(await form.getByLabel('Group').locator('option:checked').textContent()).toBe(group);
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
      balance numeric(14,2) not null default 0, meta jsonb, created_at timestamptz not null default now(),
      enabled bool default true);
    insert into shop.users (username, balance, meta, enabled) select 'demo_' || g, g * 1.25,
      case when g % 3 = 0 then null else jsonb_build_object('lang', 'th', 'n', g) end, g % 4 <> 0 from generate_series(1, 1000) g;
    create table shop.odd (id int primary key, note text, "constructor" text);
    insert into shop.odd select g * 10, 'n' || g, 'c' from generate_series(1, 9) g;
    update shop.odd set note = E'line1\\nline2' where id = 90;
    create table shop.no_pk (a int); insert into shop.no_pk values (1);
    create table shop.notes (id int primary key, user_id bigint references shop.users, body text,
      size int generated always as (length(body)) stored);
    insert into shop.notes (id, user_id, body) values (1, 5, 'first'), (2, 6, 'it''s'), (3, null, 'third'), (4, 5, 'fourth');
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

test('creates a group from the connection form', async () => {
  const groups = () => page.locator('.connections [aria-expanded]').allTextContents();
  const form = page.getByRole('dialog');
  const pickNew = async () => {
    await form.getByLabel('Group').click();
    await page.getByRole('option', { name: 'สร้าง group ใหม่' }).click();
  };
  const save = async (group: string, name: string) => {
    await menu('new-connection');
    await form.getByLabel('ชื่อ', { exact: true }).fill(name);
    await pickNew();
    // The field takes the focus, so the name can be typed at once.
    await page.waitForFunction(() => document.activeElement?.closest('label')?.textContent?.includes('Group ใหม่'));
    await page.keyboard.insertText(group);
    if (name === 'one') await shot('group-new');
    await button('Save').click();
    await form.waitFor({ state: 'detached' });
  };
  // Backing out, or leaving the name blank, creates nothing.
  await menu('new-connection');
  await pickNew();
  await form.getByLabel('Group ใหม่').fill('  ');
  await button('Save').click();
  expect(await form.locator('input:invalid').count()).toBe(1);
  await button('กลับไปเลือก group เดิม').click();
  await page.keyboard.press('Escape');
  await form.waitFor({ state: 'detached' });
  expect(await groups()).toEqual(['Local', 'Production']);
  await save(' Team A ', 'one');
  // One without a group must not look like a member of the group above it.
  await menu('new-connection');
  await form.getByLabel('ชื่อ', { exact: true }).fill('loose');
  await form.getByLabel('Group').selectOption('');
  await button('Save').click();
  await form.waitFor({ state: 'detached' });
  const left = (name: string) => button(name).locator('.dot').evaluate((el) => el.getBoundingClientRect().left);
  expect(await left('one')).toBeGreaterThan((await left('loose')) + 10);
  await shot('groups');
  // The same name again means the same group.
  await save('Team A', 'two');
  expect(await groups()).toEqual(['Local', 'Production', 'Team A']);
  expect(await page.locator('.connections > div').nth(2).locator('.nested').allTextContents()).toEqual(['one', 'two']);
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
  // The colour in the URL is not in the tray, so it gets a place of its own and keeps it.
  const color = (name: string) => form.getByRole('radio', { name, exact: true });
  expect(await color('สีเดิม').isChecked()).toBe(true);
  await color('ม่วง').click();
  expect(await color('ม่วง').isChecked()).toBe(true);
  await shot('colors');
  await color('สีเดิม').click();
  expect(await color('สีเดิม').isChecked()).toBe(true);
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
  // A boolean is a mark, and every other row is shaded.
  const marks = page.locator('.tr:visible [role=gridcell]:last-child').getByRole('img');
  expect(await marks.evaluateAll((all) => all.slice(0, 4).map((m) => m.getAttribute('aria-label')))).toEqual(['true', 'true', 'true', 'false']);
  const shades = await page.locator('.tr:visible .gutter + .td').evaluateAll((all) => all.slice(0, 3).map((td) => getComputedStyle(td).backgroundColor));
  expect(shades[0]).toBe(shades[2]);
  expect(shades[0]).not.toBe(shades[1]);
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
  // Nothing in the bottom bar is cut off, down to the smallest window.
  const resize = (width: number, height: number) =>
    app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height] as [number, number]);
  const barFits = () =>
    page.locator('footer.bar:visible').evaluate((bar) => {
      const edge = bar.getBoundingClientRect().right;
      return bar.scrollWidth <= bar.clientWidth && [...bar.querySelectorAll('button')].every((b) => b.getBoundingClientRect().right <= edge);
    });
  expect(await barFits()).toBe(true);
  await resize(820, 520);
  await page.waitForFunction(() => innerWidth <= 820);
  expect(await barFits()).toBe(true);
  await shot('edit-narrow');
  await resize(1280, 820);
  await page.waitForFunction(() => innerWidth >= 1200);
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

test('shows and edits every column of the selected row, and the pane can be closed', async () => {
  const pane = page.getByRole('complementary', { name: 'รายละเอียดแถว' }).locator('visible=true');
  const field = (name: string) => pane.getByLabel(`ค่า ${name}`, { exact: true });
  // Without a selected row there is nothing to show.
  await menu('refresh');
  await pane.waitFor({ state: 'detached' });
  await cell('demo_5').click();
  await pane.waitFor();
  expect(await pane.locator('header b').allTextContents()).toEqual(['id', 'username', 'status', 'balance', 'meta', 'created_at', 'enabled']);
  expect(await Promise.all(['id', 'username', 'balance', 'enabled'].map((n) => field(n).inputValue()))).toEqual(['5', 'demo_5', '6.25', 't']);
  // Typing in a field of another column edits that column of the same row, not the selected cell.
  await field('status').fill('paused');
  await field('enabled').selectOption('f');
  await shot('details');
  const shade = (n: number) => page.locator('.tr.current:visible .td').nth(n).evaluate((td) => getComputedStyle(td).backgroundColor);
  expect(await shade(2)).not.toBe(await shade(1));
  expect(await page.locator('.pending').textContent()).toContain('1');
  await menu('commit');
  await page.getByText('Commit แล้ว 1 รายการ').waitFor();
  expect(await one(`select concat_ws('|', username, status, enabled) from shop.users where id = 5`)).toBe('demo_5|paused|f');
  // An open cell editor closes instead of following the focus to another column.
  await cell('demo_6').dblclick();
  await field('status').click();
  expect(await page.getByLabel('แก้ค่า').count()).toBe(0);
  await page.keyboard.insertText('X');
  expect(await field('status').inputValue()).toContain('X');
  await field('status').fill('active');
  expect(await page.locator('.pending').count()).toBe(0);
  // Also when the focus goes to the field of the same column.
  await cell('demo_6').dblclick();
  await field('username').click();
  expect(await page.getByLabel('แก้ค่า').count()).toBe(0);
  // Typing and erasing leaves NULL alone; an empty string has to be asked for.
  await field('meta').fill('{}');
  await field('meta').fill('');
  expect(await page.locator('.pending').count()).toBe(0);
  await pane.getByRole('button', { name: 'Set empty meta' }).click();
  expect(await page.locator('.pending').count()).toBe(1);
  await pane.getByRole('button', { name: 'Set NULL meta' }).click();
  expect(await page.locator('.pending').count()).toBe(0);
  // A new row can go back to its defaults, which is not the same as NULL.
  await button('Row').click();
  await page.locator('.tr.new [role=gridcell]').nth(1).click();
  await field('username').fill('fresh');
  await field('status').fill('x');
  await field('status').fill('');
  await field('enabled').selectOption('f');
  await field('enabled').selectOption('default');
  await menu('commit');
  await page.waitForFunction(() => !document.querySelector('.pending'));
  expect(await one(`select concat_ws('|', status, enabled) from shop.users where username = 'fresh'`)).toBe('active|t');
  await db.query(`delete from shop.users where username = 'fresh'`);
  await page.locator('.grid:visible').evaluate((el) => el.scrollTo(0, 0));
  await cell('demo_5').click();
  await pane.waitFor();
  await button('รายละเอียดแถว').click();
  await pane.waitFor({ state: 'detached' });
  await menu('details');
  await pane.waitFor();
  await menu('details');
  await pane.waitFor({ state: 'detached' });
  expect(JSON.parse(readFileSync(join(data, 'state.json'), 'utf8')).details).toBe(false);
});

test('Cmd+Z takes back what was not committed, step by step', async () => {
  await menu('details');
  const pending = async () => ((await page.locator('.pending:visible').count()) ? (await page.locator('.pending:visible').textContent())!.replace(/\D/g, '') : '0');
  const [undo, redo] = [() => page.keyboard.press('Meta+z'), () => page.keyboard.press('Meta+Shift+z')];
  const input = page.getByLabel('แก้ค่า');
  // The End key scrolls on a Mac.
  const caretToEnd = () => input.evaluate((el: HTMLInputElement) => el.setSelectionRange(99, 99));
  await cell('demo_7').dblclick();
  await caretToEnd();
  await page.keyboard.type('xy');
  await page.keyboard.press('Enter');
  await cell('demo_8').click();
  await page.keyboard.press('Delete');
  await button('Row').click();
  await expect.poll(pending).toBe('3');
  // The new row, the delete, then the whole typed text.
  await undo();
  await expect.poll(pending).toBe('2');
  await undo();
  await expect.poll(pending).toBe('1');
  expect(await page.locator('.tr.deleted:visible').count()).toBe(0);
  await undo();
  await expect.poll(pending).toBe('0');
  // Adding the row had scrolled to it.
  await page.locator('.grid:visible').evaluate((el) => el.scrollTo(0, 0));
  await cell('demo_7').waitFor();
  await undo();
  await redo();
  await cell('demo_7xy').waitFor();
  await redo();
  await expect.poll(pending).toBe('2');
  // Discard can be taken back too, although its button is gone and nothing has the focus.
  await button('Discard').click();
  await expect.poll(pending).toBe('0');
  await undo();
  await expect.poll(pending).toBe('2');
  await undo();
  await undo();
  await expect.poll(pending).toBe('0');

  // While typing, only the last letters go and the editor stays open.
  await cell('demo_7').dblclick();
  await caretToEnd();
  await page.keyboard.type('one');
  await page.waitForTimeout(1100);
  await page.keyboard.type('two');
  await undo();
  await expect.poll(() => input.inputValue()).toBe('demo_7one');
  await undo();
  await expect.poll(() => input.inputValue()).toBe('demo_7');
  await undo();
  expect(await input.count()).toBe(1);
  await page.keyboard.press('Escape');
  // Typed and erased in one row, undo takes back all of the edit before it, not its last letters.
  await cell('demo_7').dblclick();
  await caretToEnd();
  await page.keyboard.type('one');
  await page.waitForTimeout(1100);
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');
  await cell('demo_8').dblclick();
  await caretToEnd();
  await page.keyboard.type('x');
  await page.keyboard.press('Backspace');
  await undo();
  await expect.poll(pending).toBe('0');
  expect(await input.count()).toBe(0);
  // From a field where nothing was typed it takes back the last edit, wherever that was.
  await cell('demo_8').click();
  await page.keyboard.press('Delete');
  await page.getByLabel('ค่า status', { exact: true }).locator('visible=true').click();
  await undo();
  await expect.poll(pending).toBe('0');
  expect(await page.locator('.grid:visible').evaluate((el) => el === document.activeElement)).toBe(true);
  // A filter keeps its own undo, and a reload starts over.
  await cell('demo_8').click();
  await page.keyboard.press('Delete');
  await button('Filter').click();
  await undo();
  expect(await pending()).toBe('1');
  await answer(0);
  await button('ลบ filter').click();
  await expect.poll(pending).toBe('0');
  await button('ลบ filter').waitFor({ state: 'detached' });
  await undo();
  await page.waitForTimeout(100);
  expect(await pending()).toBe('0');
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
  // The pane they are edited in opens by itself.
  await menu('details');
  await page.getByLabel('ค่า note').locator('visible=true').waitFor({ state: 'detached' });
  await cell('line1 line2').dblclick();
  const value = page.getByLabel('ค่า note').locator('visible=true');
  await value.waitFor();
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
    // The field has the focus, so the name can be typed at once.
    await page.waitForFunction(() => document.activeElement?.ariaLabel === 'ชื่อ table');
    await page.keyboard.insertText(name);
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

test('shows the running queries and kills one', async () => {
  await button(/^live/, false).first().click();
  const victim = new pg.Client({ connectionString: URL, application_name: 'victim' });
  victim.on('error', () => {});
  await victim.connect();
  // A later row, which Tab must not wander to.
  const other = new pg.Client({ connectionString: URL });
  await other.connect();
  const ended = victim.query("select pg_sleep(60), 'marker_e2e'").catch((e: Error) => e.message);
  await other.query("begin; select 'marker_later'");
  // The menu item itself, so that its shortcut stays wired.
  await app.evaluate(({ Menu }) => {
    const items = Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? []);
    items.find((i) => i.accelerator === 'CmdOrCtrl+.')!.click();
  });
  const dialog = page.getByRole('dialog', { name: 'Running Queries' });
  const row = dialog.getByRole('row', { name: /marker_e2e/ });
  await row.click();
  await dialog.locator('.sql-preview').getByText('marker_e2e').waitFor();
  await shot('activity');
  await answer(1);
  await button('Kill').click();
  await dialog.getByRole('button', { name: 'Refresh' }).and(page.locator(':enabled')).waitFor();
  expect(await row.count()).toBe(1);
  // By keyboard: arrows choose, and Tab leaves the table without changing the choice.
  await dialog.getByRole('row').nth(1).click();
  for (let i = 0; i < 10 && (await row.getAttribute('aria-selected')) !== 'true'; i++) await page.keyboard.press('ArrowDown');
  for (let i = 0; i < 10 && !(await button('Kill').evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press('Tab');
  expect(await row.getAttribute('aria-selected')).toBe('true');
  await answer(0);
  await page.keyboard.press('Enter');
  await row.waitFor({ state: 'detached' });
  expect(await ended).toContain('terminating connection');
  expect(await dialog.getByRole('alert').count()).toBe(0);
  expect(await button('Kill').isDisabled()).toBe(true);
  await button('Dismiss').click();
  await dialog.waitFor({ state: 'detached' });
  await other.end();
  await victim.end().catch(() => {});
});

test('picks several rows to copy or delete', async () => {
  await button('dev').click();
  await relation('notes').click();
  const gutter = (n: number) => page.locator('.tr:visible .gutter').nth(n - 1);
  await gutter(1).click();
  await gutter(3).click({ modifiers: ['Shift'] });
  expect(await page.locator('.tr.picked:visible').count()).toBe(3);
  await gutter(2).click({ modifiers: ['Meta'] });
  const tsv = await page.locator('.grid:visible').evaluate((el) => {
    const clipboardData = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
    return clipboardData.getData('text/plain');
  });
  expect(tsv).toBe('1\t5\tfirst\t5\n3\t\tthird\t5');
  await choose('Copy Selected Rows (2) As > JSON');
  await cell('third').click({ button: 'right' });
  await expect.poll(copied).toContain('"body": "third"');
  expect(JSON.parse(await copied())[0]).toEqual({ id: 1, user_id: '5', body: 'first', size: 5 });
  // Outside the picked rows a right click means that row, and generated columns cannot be inserted.
  await choose('Copy Row As > INSERT');
  await cell("it's").click({ button: 'right' });
  await expect.poll(copied).toBe(`INSERT INTO "shop"."notes" ("id", "user_id", "body") VALUES ('2', '6', 'it''s');`);
  await page.keyboard.press('Meta+a');
  expect(await page.locator('.tr.picked:visible').count()).toBe(4);
  // After a reload Shift extends from the top, not from a row clicked before it.
  await gutter(4).click();
  await menu('refresh');
  await page.waitForFunction(() => !document.querySelector('section:not([hidden]) .tr.picked'));
  await page.locator('.grid:visible').focus();
  await page.keyboard.press('Shift+ArrowDown');
  expect(await page.locator('.tr.picked:visible').count()).toBe(2);
  await page.keyboard.press('Meta+a');
  await shot('picked');
  await page.keyboard.press('Escape');
  await cell('third').click();
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Delete');
  expect(await page.locator('.tr.deleted:visible').count()).toBe(2);
  await button('Preview SQL').click();
  expect((await page.locator('.sql-preview').textContent())!.split('\n')).toHaveLength(2);
  await page.keyboard.press('Escape');
  await button('Discard').click();
  expect(await page.locator('.tr.deleted:visible').count()).toBe(0);
});

test('drags over cells to copy only those rows and columns', async () => {
  const grid = page.locator('.grid:visible');
  const box = async (text: string) => (await cell(text).boundingBox())!;
  const blocks = () => page.locator('.td.in-block:visible').count();
  const copy = () =>
    grid.evaluate((el) => {
      const clipboardData = new DataTransfer();
      el.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
      return clipboardData.getData('text/plain');
    });
  // Up and to the left, from body to user_id: the start may be any corner.
  const [from, to] = [await box('third'), await box("it's")];
  await page.mouse.move(from.x + 20, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(to.x - 20, to.y + 10, { steps: 4 });
  await page.mouse.up();
  await expect.poll(blocks).toBe(4);
  expect(await page.locator('.tr.picked:visible').count()).toBe(0);
  expect(await copy()).toBe("6\tit's\n\tthird");
  await shot('block');
  // The same block offers its cells alone, or its rows with every column.
  await choose('Copy Selected Rows (2) As > JSON');
  await cell("it's").click({ button: 'right' });
  await expect.poll(copied).toContain('third');
  expect(JSON.parse(await copied())).toEqual([{ id: 2, user_id: '6', body: "it's", size: 4 }, { id: 3, user_id: null, body: 'third', size: 5 }]);
  expect(await blocks()).toBe(4);
  await choose('Copy Selected Cells (2 × 2) As > JSON');
  await cell("it's").click({ button: 'right' });
  await expect.poll(copied).not.toContain('size');
  expect(JSON.parse(await copied())).toEqual([{ user_id: '6', body: "it's" }, { user_id: null, body: 'third' }]);
  await choose('Copy Selected Cells (2 × 2) As > INSERT');
  await cell("it's").click({ button: 'right' });
  await expect.poll(copied).toContain('INSERT');
  expect((await copied()).split('\n')[0]).toBe(`INSERT INTO "shop"."notes" ("user_id", "body") VALUES ('6', 'it''s');`);
  // Shift extends a block from where it began, by mouse and by keyboard.
  await cell('third').click();
  expect(await blocks()).toBe(0);
  await page.mouse.move(from.x + 20, from.y + 10);
  await page.mouse.down();
  // Back on its first cell nothing is picked.
  await page.mouse.move(from.x + 20, from.y + 40, { steps: 3 });
  await expect.poll(blocks).toBe(2);
  await page.mouse.move(from.x + 20, from.y + 10, { steps: 3 });
  await expect.poll(blocks).toBe(0);
  await page.mouse.move(from.x + 20, from.y + 40, { steps: 3 });
  await page.mouse.up();
  await expect.poll(blocks).toBe(2);
  await cell('first').click({ modifiers: ['Shift'] });
  expect(await copy()).toBe("first\nit's\nthird");
  await grid.focus();
  await page.keyboard.press('Shift+ArrowDown');
  expect(await copy()).toBe("it's\nthird");
  await page.keyboard.press('Escape');
  expect(await blocks()).toBe(0);
  // A drag that begins while a cell is being edited ends the edit.
  await cell('first').dblclick();
  await grid.locator('input').waitFor();
  await page.mouse.move(from.x + 20, from.y - 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 20, from.y + 10, { steps: 3 });
  await page.mouse.up();
  await expect.poll(blocks).toBe(2);
  expect(await grid.locator('input').count()).toBe(0);
  expect(await grid.evaluate((el) => el === document.activeElement)).toBe(true);
  expect(await copy()).toBe("it's\nthird");
  // A generated column alone has nothing to insert.
  const size = (await page.locator('.th:visible', { hasText: 'size' }).boundingBox())!;
  await page.mouse.move(size.x + 20, from.y - 20);
  await page.mouse.down();
  await page.mouse.move(size.x + 20, from.y + 10, { steps: 3 });
  await page.mouse.up();
  await expect.poll(copy).toBe('4\n5');
  await choose('');
  await page.mouse.click(size.x + 20, from.y + 10, { button: 'right' });
  const [cells, rows] = ['Copy Selected Cells (2 × 1) As', 'Copy Selected Rows (2) As'];
  expect((await offered()).filter((l) => l.startsWith('Copy'))).toEqual([
    ...['TSV', 'CSV', 'JSON'].map((f) => `${cells} > ${f}`),
    ...['TSV', 'CSV', 'JSON', 'INSERT'].map((f) => `${rows} > ${f}`),
  ]);

  // Held below the grid it scrolls on, and the row numbers pick whole rows.
  await relation('users').click();
  await page.locator('.tr:visible .gutter').first().waitFor();
  const area = (await grid.boundingBox())!;
  const drag = async (x: number) => {
    await grid.evaluate((el) => el.scrollTo(0, 0));
    await page.mouse.move(x, area.y + 45);
    await page.mouse.down();
    await page.mouse.move(x, area.y + area.height + 30, { steps: 4 });
    await page.waitForFunction(() => document.querySelector('section:not([hidden]) .grid')!.scrollTop > 600);
    await page.mouse.up();
    const top = await grid.evaluate((el) => el.scrollTop);
    await page.waitForTimeout(200);
    expect(await grid.evaluate((el) => el.scrollTop)).toBe(top);
    return (await copy()).split('\n');
  };
  const names = await drag(area.x + 52 + 100);
  expect(names.length).toBeGreaterThan(30);
  expect(names.every((name) => !name.includes('\t'))).toBe(true);
  const whole = await drag(area.x + 20);
  expect(whole.length).toBeGreaterThan(30);
  expect(whole[0].split('\t')).toHaveLength(7);
  await grid.evaluate((el) => el.scrollTo(0, 0));
  await page.keyboard.press('Escape');
  // Rows picked by number or Cmd+A leave the columns where they are.
  await menu('refresh');
  await page.locator('.inspector:visible').waitFor({ state: 'detached' });
  const resize = (w: number, h: number) =>
    app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [w, h] as [number, number]);
  await resize(820, 700);
  await page.waitForFunction(() => innerWidth <= 820);
  await grid.evaluate((el) => el.scrollTo(200, 0));
  const across = await grid.evaluate((el) => el.scrollLeft);
  expect(across).toBeGreaterThan(20);
  await page.locator('.tr:visible .gutter').nth(2).click();
  await page.locator('.inspector:visible').waitFor();
  await page.waitForTimeout(100);
  expect(await grid.evaluate((el) => el.scrollLeft)).toBe(across);
  // A slow double click near the right edge still edits the cell.
  await menu('refresh');
  await page.locator('.inspector:visible').waitFor({ state: 'detached' });
  await resize(1280, 820);
  await page.waitForFunction(() => innerWidth >= 1200);
  await grid.evaluate((el) => el.scrollTo(0, 0));
  const far = (await page.locator('.tr:visible').first().locator('.td').nth(5).boundingBox())!;
  await page.mouse.click(far.x + 20, far.y + 10);
  await page.waitForTimeout(350);
  await page.mouse.dblclick(far.x + 20, far.y + 10);
  await grid.locator('input').waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await grid.evaluate((el) => el.scrollTo(0, 0));
  await relation('notes').click();
});

test('follows a foreign key and filters by a value', async () => {
  await choose('');
  await cell('third').click({ button: 'right' });
  await expect.poll(offered).toContain('Filter ด้วยค่านี้');
  await page.locator('.tr:visible').nth(2).locator('[role=gridcell]').nth(1).click({ button: 'right' });
  // NULL refers to nothing.
  await expect.poll(async () => (await offered()).some((l) => l.startsWith('เปิด row'))).toBe(false);
  await page.locator('.tr:visible').nth(1).locator('.follow').click();
  await cell('demo_6').waitFor();
  expect(await page.locator('.tr:visible').count()).toBe(1);
  expect(await page.getByLabel('Value', { exact: true }).locator('visible=true').inputValue()).toBe('6');
  await shot('followed');
  // The sidebar still opens the whole table.
  await relation('users').click();
  await cell('demo_8').waitFor();
  await relation('notes').click();
  await choose('Filter ด้วยค่านี้');
  await cell('fourth').click({ button: 'right' });
  await page.waitForFunction(() => document.querySelectorAll('section:not([hidden]) .tr').length === 1);
  await button('ลบ filter').click();
  await cell('first').waitFor();
});

test('imports a CSV file from the sidebar and from the tab', async () => {
  await db.query('create table shop.guests (id serial primary key, full_name text not null, visits int, note text)');
  const offer = async (name: string, content: string) => {
    const path = join(data, name);
    writeFileSync(path, content);
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as never;
    }, path);
  };
  await menu('refresh');
  await relation('guests').waitFor();
  await offer('guests.csv', 'Full Name,visits,extra\nสมชาย,3,x\n"Ann, B",,y\n');
  await choose('Import CSV…');
  await relation('guests').click({ button: 'right' });
  const form = page.getByRole('dialog');
  await form.getByText('มี 2 rows').waitFor();
  const target = (name: string) => form.getByLabel(`Column ของ ${name}`);
  expect(await Promise.all(['Full Name', 'visits', 'extra'].map((n) => target(n).inputValue()))).toEqual(['full_name', 'visits', '']);
  // The same column twice is refused before anything runs.
  await target('extra').selectOption('visits');
  await form.getByText('Column visits ถูกเลือกซ้ำ').waitFor();
  expect(await button('Import 2 rows').isDisabled()).toBe(true);
  await target('extra').selectOption('note');
  await shot('import');
  await button('Import 2 rows').click();
  await page.getByText('Import แล้ว 2 rows').waitFor();
  await cell('Ann, B').waitFor();
  expect((await db.query('select id, full_name, visits, note from shop.guests order by id')).rows).toEqual([
    { id: 1, full_name: 'สมชาย', visits: 3, note: 'x' }, { id: 2, full_name: 'Ann, B', visits: null, note: 'y' },
  ]);
  // A bad value keeps the dialog open with the reason, and nothing is saved.
  await offer('bad.csv', 'id;full_name;visits\n7;ok;1\n8;bad;many\n');
  await button('Import CSV').click();
  await form.getByText(/^id จะใช้เลขจากไฟล์/).waitFor();
  await button('Import 2 rows').click();
  await form.getByText(/แถวที่ 3 ในไฟล์, column visits: "many"/).waitFor();
  await shot('import-error');
  // Fixing the file is not enough: it must be read again, as the mapping may no longer fit.
  writeFileSync(join(data, 'bad.csv'), 'id;visits;full_name\n7;1;ok\n8;2;fixed\n');
  await button('Import 2 rows').click();
  await form.getByText('ไฟล์ถูกแก้หลังจากเปิดหน้าต่างนี้').waitFor();
  expect(await one('select count(*) from shop.guests')).toBe('2');
  await button('อ่านไฟล์ใหม่').click();
  await target('visits').waitFor();
  await expect.poll(() => form.getByRole('row').nth(2).textContent()).toContain('1 · 2');
  await button('Import 2 rows').click();
  await cell('fixed').waitFor();
  await form.waitFor({ state: 'detached' });
  // Closing the dialog stops the import and says so.
  await db.query(`create function shop.wait() returns trigger language plpgsql as 'begin perform pg_sleep(20); return new; end';
    create trigger t before insert on shop.guests for each row execute function shop.wait()`);
  await offer('slow.csv', 'full_name\nlate\n');
  await button('Import CSV').click();
  await button('Import 1 rows').click();
  await button('Cancel').waitFor();
  await page.keyboard.press('Escape');
  await page.getByText('Import CSV เข้า guests: ยกเลิกแล้ว').waitFor();
  expect(await one('select count(*) from shop.guests')).toBe('4');
});

test('backs up from the menu and restores from the sidebar', async () => {
  const path = join(data, 'shop.dump');
  await app.evaluate(({ dialog }, p) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: p })) as never;
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as never;
  }, path);
  const form = page.getByRole('dialog');
  await db.query("create table shop.fruit (id int primary key, note text); insert into shop.fruit values (1, 'mango')");
  await menu('refresh');
  await menu('backup');
  await form.getByText(`บันทึกแล้ว: ${path}`).waitFor();
  await shot('backup');
  await button('Close').click();

  await relation('fruit').click();
  await cell('mango').waitFor();
  await db.query("update shop.fruit set note = 'oops'; create table shop.later (id int)");
  await choose('Restore database…');
  await button('dev').click({ button: 'right' });
  await form.getByText(/^Database pgc_e2e มี \d+ tables/).waitFor();
  expect(await form.getByLabel('ชื่อ database ใหม่').inputValue()).toBe('pgc_e2e_restore');
  await shot('restore');
  await form.getByLabel(/^เขียนทับ/).check();
  await shot('restore-replace');
  // Refusing the warning leaves everything as it was.
  await answer(1);
  await button('เขียนทับ…').click();
  await button('เขียนทับ…').and(page.locator(':enabled')).waitFor();
  expect(await one('select count(*) from shop.fruit where note = $$oops$$')).toBe('1');
  await answer(0);
  await button('เขียนทับ…').click();
  await form.waitFor({ state: 'detached' });
  await cell('mango').waitFor();
  await relation('later').waitFor();
  expect(await one('select count(*) from shop.fruit where note = $$oops$$')).toBe('0');

  await db.query('drop database if exists pgc_e2e_new with (force)');
  await choose('Restore database…');
  await button('dev').click({ button: 'right' });
  await form.getByLabel('ชื่อ database ใหม่').fill('pgc_e2e_new');
  await button('Restore').click();
  await form.waitFor({ state: 'detached' });
  await button('dev (pgc_e2e_new)').waitFor();
  await relation('fruit').click();
  await cell('mango').waitFor();
  await button('dev').click();
});

test('formats and explains SQL', async () => {
  await choose('SELECT ใน SQL tab');
  await relation('notes').click({ button: 'right' });
  const editor = page.locator('.cm-content:visible');
  await page.waitForFunction(() => [...document.querySelectorAll('.cm-content')].some((e) => e.textContent!.includes('"shop"."notes"')));
  await editor.click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText("select id,body from shop.notes where id>1");
  await button('Format').click();
  expect(await editor.locator('.cm-line').allTextContents()).toEqual(['select', '  id,', '  body', 'from', '  shop.notes', 'where', '  id > 1']);
  await choose('ดูแผน (ไม่รันคำสั่ง)');
  await button('Explain').click();
  await page.getByLabel('Query plan').waitFor();
  expect(await page.getByLabel('Query plan').textContent()).toMatch(/Seq Scan on notes.*\n {2}Filter/);
  await choose('รันจริงและจับเวลา (ANALYZE)');
  await answer(0);
  await button('Explain').click();
  await page.getByLabel('Query plan').getByText('Execution Time').waitFor();
  await shot('explain');
  // A write asks before ANALYZE runs it.
  await editor.click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText('delete from shop.notes');
  await answer(1);
  await button('Explain').click();
  await page.waitForTimeout(400);
  expect(await one('select count(*) from shop.notes')).toBe('4');
  await editor.click();
  await page.keyboard.press('Meta+a');
  // Nor does the plain plan run a statement whose selected part starts with ANALYZE.
  await answer(0);
  await choose('ดูแผน (ไม่รันคำสั่ง)');
  await page.keyboard.insertText('analyze delete from shop.notes');
  await button('Explain').click();
  await page.getByText('syntax error at or near "analyze"').locator('visible=true').waitFor();
  expect(await one('select count(*) from shop.notes')).toBe('4');
  await editor.click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText('select nope -- draft kept');
  await button('Explain').click();
  await page.getByText('column "nope" does not exist').locator('visible=true').waitFor();
});

test('themes apply, custom ones are saved, and everything survives a restart', async () => {
  await button('ตั้งค่า').click();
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
  const tray = page.getByRole('group', { name: 'สีหลัก' });
  const own = tray.getByLabel('เลือกสีเอง');
  expect(await tray.getByRole('radio').count()).toBe(12);
  expect(await tray.getByRole('radio', { name: 'ชมพู' }).isChecked()).toBe(true);
  await shot('theme-tray');
  await own.fill('#e0457b');
  expect(await tray.getByRole('radio', { checked: true }).count()).toBe(0);
  await shot('theme-tray-own');
  // The picked colour survives trying another one; the click is kept from opening the system picker.
  await tray.getByRole('radio', { name: 'คราม' }).click();
  expect(await own.inputValue()).toBe('#e0457b');
  await own.evaluate((el) => el.addEventListener('click', (e) => e.preventDefault()));
  await own.click();
  expect(await tray.getByRole('radio', { checked: true }).count()).toBe(0);
  await button('บันทึกและใช้').click();
  await button('ชมพู').waitFor();
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue('--ac'))).toBe('#e0457b');
  await button('ดำ/แดง').click();
  await page.keyboard.press('Escape');
  await shot('sql-dark-classic');
  const newForm = async (name: string) => {
    await menu('new-connection');
    await page.getByRole('dialog').getByLabel('Environment').click();
    await page.getByRole('option', { name: 'staging' }).waitFor();
    await shot(name);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  };
  await newForm('form-dark-classic');
  await app.close();
  expect(readFileSync(join(data, 'state.json'), 'utf8')).not.toContain('"test"');
  await launch();
  await button('dev').click();
  // Tabs come back, with the text that was never saved.
  await page.locator('.cm-content:visible').getByText('draft kept').waitFor();
  const titles = await page.locator('.tab > button:first-child').allTextContents();
  expect(titles).toEqual(expect.arrayContaining(['odd', 'no_pk', 'rich', 'notes', 'users', 'users6']));
  await relation('users').click();
  expect(await page.evaluate(() => document.documentElement.dataset.mode)).toBe('dark');
  expect(await page.evaluate(() => document.documentElement.dataset.ui)).toBe('classic');
  await button('ตั้งค่า').click();
  await button('Glass').click();
  expect(await page.getByLabel('แสงเงาพาดเฉียง').isChecked()).toBe(false);
  await page.keyboard.press('Escape');
  await newForm('form-dark');
  await cell('demo_3').click();
  await shot('table-dark');
  expect(problems).toEqual([]);
});

test('widens the side panes, down to their first size', async () => {
  await button('users').first().click();
  await cell('demo_3').click();
  const sidebar = page.locator('.sidebar');
  const details = page.locator('.inspector:visible');
  const edge = (name: string) => page.getByRole('separator', { name }).locator('visible=true');
  const width = async (pane: typeof sidebar) => (await pane.boundingBox())!.width;
  const drag = async (name: string, by: number) => {
    const at = (await edge(name).boundingBox())!;
    await page.mouse.move(at.x + 4, at.y + 200);
    await page.mouse.down();
    await page.mouse.move(at.x + 4 + by, at.y + 200, { steps: 4 });
    await page.mouse.up();
  };
  const saved = () => JSON.parse(readFileSync(join(data, 'state.json'), 'utf8')).paneExtra;
  expect([await width(sidebar), await width(details)]).toEqual([252, 272]);
  await drag('ปรับความกว้างแถบซ้าย', 90);
  await drag('ปรับความกว้างรายละเอียดแถว', -120);
  expect([await width(sidebar), await width(details)]).toEqual([342, 392]);
  await expect.poll(saved).toEqual({ sidebar: 90, details: 120 });
  await shot('panes-wide');
  // Past either limit it stops, and the next drag starts from what is seen.
  await drag('ปรับความกว้างแถบซ้าย', 900);
  const widest = await width(sidebar);
  expect(widest).toBeLessThan(600);
  // A small window takes the width back while it lasts.
  const resize = (w: number, h: number) =>
    app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [w, h] as [number, number]);
  await resize(820, 520);
  await expect.poll(() => width(sidebar)).toBe(252);
  await resize(1280, 820);
  await expect.poll(() => width(sidebar)).toBe(widest);
  await drag('ปรับความกว้างแถบซ้าย', -50);
  expect(await width(sidebar)).toBeCloseTo(widest - 50, 0);
  await drag('ปรับความกว้างแถบซ้าย', -900);
  expect(await width(sidebar)).toBe(252);
  await edge('ปรับความกว้างรายละเอียดแถว').dblclick();
  expect(await width(details)).toBe(272);
  await edge('ปรับความกว้างแถบซ้าย').focus();
  await page.keyboard.press('ArrowRight');
  expect(await width(sidebar)).toBe(268);
  await expect.poll(saved).toEqual({ sidebar: 16, details: 0 });
});

test('folds partitions below their table, and long names stay on one line', async () => {
  await db.query(`create table shop.bill_tx (id int, at date) partition by range (at);
    create table shop.bill_tx_t8_2026_11_18 partition of shop.bill_tx for values from ('2026-11-18') to ('2026-11-19');
    create table shop.bill_tx_t8_2026_11_19 partition of shop.bill_tx for values from ('2026-11-19') to ('2026-11-20');
    insert into shop.bill_tx values (1, '2026-11-18')`);
  await menu('refresh');
  const fold = page.getByRole('button', { name: 'Partition ของ bill_tx', exact: true });
  await fold.waitFor();
  const day = relation('bill_tx_t8_2026_11_18');
  const other = relation('bill_tx_t8_2026_11_19');
  expect([await fold.textContent(), await day.count(), await fold.getAttribute('aria-expanded')]).toEqual(['2', 0, 'false']);
  await fold.click();
  await other.waitFor();
  await day.click();
  await cell('2026-11-18').waitFor();
  await shot('partitions');
  // Folded again, the one on screen stays in sight.
  await fold.click();
  await other.waitFor({ state: 'detached' });
  expect(await day.isVisible()).toBe(true);
  const search = page.getByRole('searchbox');
  await search.fill('11_19');
  await other.waitFor();
  expect([await relation('bill_tx').isVisible(), await day.count()]).toEqual([true, 0]);
  await search.fill('');
  await menu('close-tab');
  await db.query('drop table shop.bill_tx');
  await menu('refresh');
  await fold.waitFor({ state: 'detached' });

  const title = page.locator('.titlebar b');
  const height = (await title.boundingBox())!.height;
  await title.evaluate((el) => (el.textContent = 'A connection with quite a long name '.repeat(3)));
  expect((await title.boundingBox())!.height).toBe(height);
  const fits = await page.locator('.titlebar').evaluate((bar) => bar.scrollWidth <= bar.clientWidth);
  expect(fits).toBe(true);
  await shot('title-long');
  await title.evaluate((el) => (el.textContent = 'dev'));
});

test('the menu of a tab closes it, the others, or one side', async () => {
  const names = () => page.locator('.tabs .tab').allTextContents();
  const front = () => page.locator('.tabs .tab.selected').textContent();
  const tab = (name: string) => page.locator('.tabs .tab').filter({ hasText: new RegExp(`^${name}$`) });
  const pick = async (name: string, label: string) => {
    await choose(label);
    await tab(name).click({ button: 'right' });
  };
  const closes = ['Close Tab', 'Close Other Tabs', 'Close Tabs to the Right', 'Close Tabs to the Left'];

  await relation('users').click();
  await pick('users', 'Close Other Tabs');
  await expect.poll(names).toEqual(['users']);
  await pick('users', '');
  expect(await offered()).toEqual(['New Tab', 'Close Tab']);
  await pick('users', 'New Tab');
  await expect.poll(names).toEqual(['users', 'Query 1']);
  for (const name of ['odd', 'notes']) await relation(name).click();
  await expect.poll(names).toEqual(['users', 'Query 1', 'odd', 'notes']);
  await pick('odd', '');
  expect(await offered()).toEqual(['New Tab', ...closes]);
  // Opening the menu does not switch tabs, and neither does closing one in the background.
  await pick('users', 'Close Tab');
  await expect.poll(names).toEqual(['Query 1', 'odd', 'notes']);
  expect(await front()).toBe('notes');
  // The one on screen is closed: its nearest neighbour comes to the front.
  await pick('odd', 'Close Tabs to the Right');
  await expect.poll(names).toEqual(['Query 1', 'odd']);
  await expect.poll(front).toBe('odd');

  await tab('Query 1').click();
  await page.locator('.cm-content:visible').click();
  await page.keyboard.insertText('begin;');
  await page.keyboard.press('Meta+Enter');
  await page.getByText('transaction เปิดค้าง').waitFor();
  await answer(1);
  await pick('odd', 'Close Tabs to the Left');
  // Long enough for the refused close to have happened.
  await page.waitForTimeout(300);
  expect(await names()).toEqual(['Query 1', 'odd']);
  await answer(0);
  await pick('odd', 'Close Tabs to the Left');
  await expect.poll(names).toEqual(['odd']);
  await expect.poll(front).toBe('odd');
  await page.getByRole('grid').locator('visible=true').waitFor();
  await pick('odd', 'Close Tab');
  await expect.poll(names).toEqual([]);
});

test('switches to English, also in the main process and after a restart', async () => {
  let form = page.getByRole('dialog');
  /** Thai text left on screen, apart from what the user named. */
  const thai = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('body *')]
        .flatMap((el) => [
          ...[...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!),
          ...['aria-label', 'title', 'placeholder'].map((name) => el.getAttribute(name) ?? ''),
        ])
        .filter((text) => /[\u0e00-\u0e7f]/.test(text.replace(/^ไทย$|ชมพู/, ''))),
    );
  const close = async () => {
    await page.keyboard.press('Escape');
    // By tag: a role is gone as soon as the dialog closes, a moment before the app has handled that.
    await page.locator('dialog').waitFor({ state: 'detached' });
  };
  await menu('settings');
  await shot('settings');
  await form.getByLabel('ภาษา').selectOption('en');
  await page.getByRole('dialog', { name: 'Settings' }).waitFor();
  expect(await thai()).toEqual([]);
  await shot('settings-en');
  await close();
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');

  await app.close();
  await launch();
  form = page.getByRole('dialog');
  expect((await page.locator('.sidebar').boundingBox())!.width).toBe(268);
  expect(await thai()).toEqual([]);
  await button('dev').click();
  await relation('users').click();
  await cell('demo_3').click();
  expect(await thai()).toEqual([]);
  await shot('table-en');
  await button('Structure').locator('visible=true').click();
  expect(await thai()).toEqual([]);
  await menu('new-query');
  await page.locator('.cm-content:visible').click();
  await page.keyboard.insertText('copy shop.users to stdout');
  await button('Run').locator('visible=true').click();
  await page.getByText('COPY through STDIN/STDOUT is not supported').waitFor();
  expect(await thai()).toEqual([]);
  for (const name of ['History', 'Save']) {
    await button(name).locator('visible=true').click();
    await form.waitFor();
    expect(await thai()).toEqual([]);
    await close();
  }
  for (const action of ['new-connection', 'quick-open', 'activity', 'settings'] as const) {
    await menu(action);
    await form.waitFor();
    if (action === 'new-connection') await form.getByLabel('Connect through an SSH tunnel').check();
    expect(await thai()).toEqual([]);
    if (action === 'new-connection') await shot('form-en');
    if (action !== 'settings') await close();
  }
  await form.getByLabel('Language').selectOption('th');
  await page.getByRole('dialog', { name: 'ตั้งค่า' }).waitFor();
  await close();
  expect(problems).toEqual([]);
});

test('quitting during a restore removes the unfinished database', async () => {
  await db.query('drop database if exists pgc_e2e_quit with (force)');
  // Refreshing the view takes long only in the copy.
  await db.query(`create table shop.nap (s int); insert into shop.nap values (0);
    create materialized view shop.slow as select pg_sleep(s)::text from shop.nap; update shop.nap set s = 30`);
  const path = join(data, 'slow.dump');
  await app.evaluate(({ dialog }, p) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: p })) as never;
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as never;
  }, path);
  await menu('backup');
  await page.getByRole('dialog').getByText(`บันทึกแล้ว: ${path}`).waitFor();
  await button('Close').click();
  await db.query('drop table shop.nap cascade');
  await menu('restore');
  await page.getByRole('dialog').getByLabel('ชื่อ database ใหม่').fill('pgc_e2e_quit');
  await button('Restore').click();
  const running = `select count(*) from pg_stat_activity where datname = 'pgc_e2e_quit' and wait_event = 'PgSleep'`;
  while ((await one(running)) === '0') await new Promise((r) => setTimeout(r, 50));
  await answer(1);
  await app.evaluate(({ app: a }) => a.quit());
  expect(await one(running)).toBe('1');
  await answer(0);
  const gone = app.waitForEvent('close');
  await app.evaluate(({ app: a }) => a.quit());
  await gone;
  expect(await one(`select count(*) from pg_database where datname = 'pgc_e2e_quit'`)).toBe('0');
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
  expect(found.name).toBe('Joinery');
  expect(found.folder).toContain(join(home, 'Library/Application Support/PG Client'));
});
