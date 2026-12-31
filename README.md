# Joinery

A desktop PostgreSQL client for macOS: grouped connections, table browsing and editing, a SQL editor, and themes.
Needs PostgreSQL 12 or later.

## Install

Download the `.dmg` from [Releases](https://github.com/greennyumbs/joinery/releases/latest) and drag Joinery to Applications. It needs macOS 12 or later on Apple silicon.

The app is not signed by Apple, so macOS blocks the first launch. Open System Settings → Privacy & Security, scroll down and click "Open Anyway".

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies (Node 20.19+) |
| `npm run dev` | Run with hot reload; uses separate data ("PG Client Dev") |
| `npm run dist` | Build `dist/<version>/mac-arm64/Joinery.app` and a `.dmg` |
| `npm run typecheck` | Check types |
| `npm run test:db` | Start the throwaway Postgres the tests need (port 55432) |
| `npm test` | Unit and database tests (needs `libpq`) |
| `npm run test:e2e` | Build, then drive the real app |

## Layout

- `src/main` holds connections, passwords and files. `db.ts` runs every query, `store.ts` saves state, `tunnel.ts` does SSH, `backup.ts` drives `pg_dump` and `pg_restore`.
- `src/preload` exposes one `invoke` call; the UI cannot read a saved password.
- `src/renderer` is the React UI. `styles.css` derives every colour from a theme's mode and accent. On its own it is the Classic UI; `glass.css` restyles it into the default Glass UI.
- Every text on screen is written as `tr('ไทย', 'English')` (`src/shared/i18n.ts`). `test/i18n.test.ts` fails on Thai text without it.
- `src/shared` is pure code used by both sides: SQL building, statement splitting, CSV, export, URL parsing.

## Behaviour worth knowing

- Values are Postgres' own text, so `bigint`, `numeric` and `timestamptz` are never rounded.
- Edits need a primary key. A commit is one transaction, and fails if a row changed since it was loaded.
- CSV import runs as one `COPY` in one transaction, so it adds every row or none. It only adds rows; it never updates existing ones. An empty cell is NULL and `""` is an empty string, which is also how export writes them. A file that is not UTF-8 or UTF-16 is read as Windows-874, which Excel uses on a Thai Windows.
- Backup and restore need PostgreSQL's own tools: `brew install libpq`. The newest version found is used; it must be at least as new as the server.
- A backup is one `pg_dump` custom-format file of the whole database, which `pg_restore` and other clients can read too.
- A restore runs in one transaction. Replacing a database drops and recreates what the file holds and leaves everything else; it fails, changing nothing, if a newer object depends on something it must drop, or if a partition, or the parent of an inherited table, is not in the file. Restoring into a new database touches nothing that exists. Settings and grants of the database itself, and subscriptions, are never in a backup. A publication made after the backup loses the tables that a restore replaces.
- `production` connections start read-only. That prevents accidents; it is not a security boundary. Use a read-only database role for that.
- The pane on the right shows every column of the selected row, and edits them. The button at the top right, or Option+Cmd+0, opens and closes it.
- Cmd+Z takes back edits that were not committed, one at a time, also after Discard; Shift+Cmd+Z brings them back. A reload or a commit starts over.
- Cmd+. lists what the server is running, for every client. Kill ends the whole connection, on a read-only connection too, and refuses if it has moved on to another transaction. Seeing or killing the queries of other users needs the rights PostgreSQL asks for (`pg_read_all_stats`, `pg_signal_backend`).
- Each SQL tab has its own connection, so `BEGIN`, `SET` and temp tables last between runs.
- Open tabs and unsaved SQL are kept per connection and return when it opens again. Row edits that were not committed are not kept.
- "Explain" plans a statement without running it. Its ANALYZE entry runs the statement, and asks first unless the connection is read-only.
- `build/icon.png` is the app icon, a 1024×1024 export of `build/icon.svg`.
- The app was called PG Client up to 0.3.1 and GamblePlus up to 0.5.0. Its data folder and Keychain entry keep the first name.
- Data lives in `~/Library/Application Support/PG Client/state.json`. Passwords in it are encrypted with a Keychain key. SQL containing the word "password" is left out of history, and encrypted when it is kept as an unsaved draft.
- The build is ad-hoc signed. macOS may ask for Keychain access again after you install a new build.

## License

[MIT](LICENSE)
