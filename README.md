# Joinery

A desktop PostgreSQL client for macOS: grouped connections, table browsing and editing, a SQL editor, and themes.
Needs PostgreSQL 12 or later.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies (Node 20.19+) |
| `npm run dev` | Run with hot reload; uses separate data ("PG Client Dev") |
| `npm run dist` | Build `dist/<version>/mac-arm64/Joinery.app` and a `.dmg` |
| `npm run typecheck` | Check types |
| `npm run test:db` | Start the throwaway Postgres the tests need (port 55432) |
| `npm test` | Unit and database tests |
| `npm run test:e2e` | Build, then drive the real app |

## Layout

- `src/main` holds connections, passwords and files. `db.ts` runs every query, `store.ts` saves state, `tunnel.ts` does SSH.
- `src/preload` exposes one `invoke` call; the UI cannot read a saved password.
- `src/renderer` is the React UI. `styles.css` derives every colour from a theme's mode and accent. On its own it is the Classic UI; `glass.css` restyles it into the default Glass UI.
- `src/shared` is pure code used by both sides: SQL building, statement splitting, CSV, export, URL parsing.

## Behaviour worth knowing

- Values are Postgres' own text, so `bigint`, `numeric` and `timestamptz` are never rounded.
- Edits need a primary key. A commit is one transaction, and fails if a row changed since it was loaded.
- CSV import runs as one `COPY` in one transaction, so it adds every row or none. It only adds rows; it never updates existing ones. An empty cell is NULL and `""` is an empty string, which is also how export writes them. A file that is not UTF-8 or UTF-16 is read as Windows-874, which Excel uses on a Thai Windows.
- `production` connections start read-only. That prevents accidents; it is not a security boundary. Use a read-only database role for that.
- Each SQL tab has its own connection, so `BEGIN`, `SET` and temp tables last between runs.
- Open tabs and unsaved SQL are kept per connection and return when it opens again. Row edits that were not committed are not kept.
- "Explain" plans a statement without running it. Its ANALYZE entry runs the statement, and asks first unless the connection is read-only.
- `build/icon.png` is the app icon, a 1024×1024 export of `build/icon.svg`.
- The app was called PG Client up to 0.3.1 and GamblePlus up to 0.5.0. Its data folder and Keychain entry keep the first name.
- Data lives in `~/Library/Application Support/PG Client/state.json`. Passwords in it are encrypted with a Keychain key. SQL containing the word "password" is left out of history, and encrypted when it is kept as an unsaved draft.
- The build is ad-hoc signed. macOS may ask for Keychain access again after you install a new build.
