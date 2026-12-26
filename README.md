# pg-duckdb-adapter: PostgreSQL and DuckDB for Fresh

Browse your PostgreSQL and DuckDB databases, run SQL, and read the results as Markdown without leaving [Fresh](https://github.com/sinelaw/fresh).

- [One database per project](#choose-a-database-for-your-project): the plugin asks once, then remembers
- [Database navigator](#database-navigator) below the file explorer, modeled on DBeaver: connections, databases, schemas, tables, and more
- [Run SQL](#run-sql) from the editor, a prompt, or a right-click on a `.sql` file
- [Results](#results) saved as Markdown files, with four output formats
- [Export](#export) to CSV, JSON, or Excel
- [Completion and highlighting](#completion-and-highlighting) for SQL

## Requirements

| Needed for | Requirement |
| --- | --- |
| Everything | Fresh (tested with 0.5.13) |
| PostgreSQL | The `psql` command on your `PATH`, and a server of version 12 or later |
| PostgreSQL: Generate DDL | `pg_dump`, at least as new as the server |
| DuckDB | The [`duckdb` command](https://duckdb.org/install) (tested with 1.4.5 and 2.0.1), on your `PATH` or in `~/.duckdb/cli`, where DuckDB's installer puts it |
| Excel export | `python3` with `openpyxl` (`pip install openpyxl`) or `pandas` |

## Install

1. Open the command palette with `Ctrl+P` and run **Package: Install from URL**.
2. Enter the path of this folder, or the URL of its git repository.
3. Choose the [database for your project](#choose-a-database-for-your-project).

To update, run **Package: Update All**. Do this in each Fresh window that is already open.

## Choose a database for your project

When you open a project that has no database yet, the plugin asks **Which database does this project use?** Type to narrow the list:

| Choice | What happens |
| --- | --- |
| DuckDB: *file name* | Opens a `.duckdb` or `.ddb` file found in the project folder |
| A saved connection | Uses a server or file you connected to before |
| PostgreSQL | Asks for the host, port, username, database, and password |
| DuckDB: open a file | Lets you pick a database file anywhere on your computer |
| DuckDB: create a file | Makes an empty database in the project |

The [database navigator](#database-navigator) then opens with that database. The plugin remembers the choice for each project folder.

It asks when the project folder has a `.sql`, `.pgsql`, or DuckDB file directly in it, when you open an SQL file, or when you run a PG command. It also asks once after you first install it. Press `Esc` to skip.

To change the database later, run **PG: Choose Project Database...**.

If the `DATABASE_URL` environment variable is set, a project without a choice uses it and the plugin doesn't ask. The same goes for `PGDATABASE`, `PGHOST`, `PGUSER`, and `PGPORT` when you have no saved connections.

Connections are saved in `~/.config/fresh/pg_connections.json`. After editing the file by hand, run **PG: Reload Connection Config**.

**About your PostgreSQL password:** it is visible while you type it. It is stored as plain text in `~/.pgpass`, PostgreSQL's standard password file, readable only by you.

## Database navigator

The **Database Navigator** sits below the file explorer and works like the one in DBeaver. If the sidebar is hidden, open the file explorer to see it.

```text
▼ Production                      connection folder
  ▶ billing PostgreSQL
▼ shop-dev ● PostgreSQL           connection
  ▼ Databases
    ▼ shop ●
      ▼ Schemas
        ▼ public
          ▼ Tables
            ▼ customers 40 kB
              ▼ Columns
                  id integer PK not null
                  email character varying(80) not null
              ▶ Constraints
              ▶ Foreign Keys
              ▶ Indexes
              ▶ Triggers
          ▶ Foreign Tables
          ▶ Views
          ▶ Materialized Views
          ▶ Functions
          ▶ Sequences
          ▶ Data Types
      ▶ Extensions
  ▶ Roles
```

A DuckDB connection is one file, so its schemas come directly below it:

```text
▼ shop.duckdb ● DuckDB
  ▼ Schemas
    ▼ main
      ▼ Tables
        ▼ customers ~2 rows
          ▶ Columns
          ▶ Constraints
          ▶ Foreign Keys
          ▶ Indexes
      ▶ Views
      ▶ Macros
      ▶ Sequences
      ▶ Data Types
  ▶ Extensions
```

Each level is read from the database the first time you open it.

| Action | Result |
| --- | --- |
| Click a row | Expand or collapse it |
| Double-click a table or view, or press `Enter` | Show its first 100 rows |
| Double-click a function or macro, or press `Enter` | Open its source |
| Right-click a row | Open its menu |
| **PG: Navigator Menu** | Open the menu of the selected row from the keyboard |

### Right-click menus

| Right-click on | Menu |
| --- | --- |
| Connection | Set as Active, New SQL Script, New / Edit / Delete Connection, Move to Folder |
| Connection folder | New Connection |
| Database | Set as Active, New SQL Script |
| Schema | New SQL Script |
| Table or view | View Data, View Columns & Types, Generate SELECT / INSERT / UPDATE / DELETE / DDL |
| Column | Generate SELECT |
| Function or macro | Open Source |
| Constraint, foreign key, index, or trigger | Copy Definition |

DuckDB views have no INSERT, UPDATE, or DELETE, because DuckDB views are read-only.

Every menu also has **Refresh**, and all but folders have **Copy Name**. **View Columns & Types** shows each column's type, whether it can be null, its default, keys, foreign keys, and comment.

There is no menu item that drops or renames database objects. Write that SQL yourself.

### The active database

The `●` marks the active connection and database. Every PG command runs there. **Set as Active** changes it. So does viewing data or generating SQL for a table somewhere else. Check the marker before you run a file that changes data. The change is remembered for the project.

### Connections and folders

- **New Connection** adds a PostgreSQL server or a DuckDB file. The project you are in starts using it.
- **Move to Folder** groups connections. Leave the name empty to take one out of its folder.
- **Delete Connection** asks first. It only removes the entry from Fresh, not the database, the DuckDB file, or the password saved in `~/.pgpass`.

You can also edit `~/.config/fresh/pg_connections.json` directly. Use `url` for settings the questions don't cover, such as SSL:

```json
[
  {
    "name": "shop-dev",
    "host": "localhost",
    "port": 5432,
    "user": "me",
    "database": "shop"
  },
  {
    "name": "billing",
    "folder": "Production",
    "url": "postgresql://me@db.example.com/billing?sslmode=require"
  },
  {
    "name": "events",
    "type": "duckdb",
    "path": "/home/me/data/events.duckdb"
  }
]
```

### Generated SQL

Generated SQL opens as a new file in `pg-queries/`, for example `2026-12-26-customers-update-1.sql`. It is never run for you.

In `INSERT`, `UPDATE`, and `DELETE`, values are placeholders such as `:email`:

```sql
UPDATE public.customers
SET
  email = :email -- character varying(80), not null
WHERE id = :id;
```

Replace each placeholder with a real value, then run the file. The database rejects a statement that still contains a placeholder, so running one too early changes nothing.

### Show, hide, and refresh

- **PG: Toggle Database Navigator** shows or hides the section. If you close it, it stays closed the next time you start Fresh.
- **PG: Refresh Database Navigator** re-reads everything that is open. This also happens after you run a statement that starts with `CREATE`, `ALTER`, or `DROP`.

## Run SQL

| To run | Do this |
| --- | --- |
| The selected text, or the whole file if nothing is selected | **PG: Run Selected SQL (or Buffer)** |
| A `.sql` or `.pgsql` file | Right-click it in the file explorer, or its tab, and choose **PG: Execute SQL File** |
| A `.sql` or `.pgsql` file, saving only a data file | Right-click it and choose **PG: Execute to CSV**, **Excel**, or **JSON**. See [Export](#export) |
| A one-off statement | **PG: Run SQL Code...** |

- SQL runs immediately, without confirmation.
- If a file is open, its unsaved changes are included.
- Fresh shows the right-click items on every file. On other file types it does nothing.

## DuckDB notes

- **One writer at a time.** DuckDB doesn't let two programs use a file while one of them can write to it. If another program has it open, you see `Conflicting lock is held` or `In use by ... (PID ...)`. Close the file there, then choose **Refresh**.
- **The plugin holds the file only while a query runs.** Statements that only read open it read-only.
- **Each run is a new session.** Temporary tables, `SET`, and `ATTACH` last until the end of that run, so keep statements that depend on them in the same file.
- **A failed file can be half done.** Each statement is saved as it finishes, so those before the error stay. PostgreSQL undoes all of them. For the same in DuckDB, put `BEGIN;` and `COMMIT;` around the statements.
- **Query CSV, Parquet, and JSON files directly**, for example `SELECT * FROM 'sales.csv';`. Relative paths start at the project folder. To do this without a database file, enter `:memory:` as the `path` in `pg_connections.json`. Nothing you create there is kept.

To open a DuckDB file from the file explorer, right-click it and choose **PG: Open DuckDB File**.

## Results

Each run creates a new Markdown file in your project and opens it beside your query, for example `pg-results/2026-12-26-file-1.md`. It contains the result and the SQL that was run. Failed runs are saved too, with the error message. Fresh shows the file formatted, with real tables and headings, also when you open it again later. To see its source, run **Markdown: Source Mode**. The number restarts each day, and existing files are never overwritten.

Choose how results look with **PG: Format Output - ...**:

| Format | Best for |
| --- | --- |
| Unicode Table (default) | Most queries; saved as a Markdown table |
| Expanded (Vertical) | Rows with many columns |
| CSV | Copying into other tools |
| JSON | Nested data |

Changing the format runs your last query again, but only if it just reads data. If it contains a word such as `INSERT`, `UPDATE`, `DELETE`, or `CREATE`, even inside quotes, only the format changes. The new format then applies from your next run. The repeated run is read-only, so the database also refuses writes made by a function the query calls.

`pg-results/` holds real data from your database. Add it to `.gitignore` if you don't want to commit it:

```text
pg-results/
```

## Export

**From a `.sql` file:** right-click the file in the file explorer, or its tab, and choose **PG: Execute to CSV**, **PG: Execute to Excel**, or **PG: Execute to JSON**. The rows are saved in `pg-results/` under the SQL file's name, for example `pg-results/2026-12-26-customers-1.csv` for `customers.sql`. No Markdown file is made. The status bar shows where the file was saved, or why the SQL failed.

- If the SQL returns no rows, no file is saved. An empty PostgreSQL result still gives a CSV or Excel file with the column names.
- For JSON, only the last statement may return rows, and it must be a query such as `SELECT`. For CSV and Excel, the rows of several queries end up below each other in one file.

**From the editor:** run **PG: Save Output as CSV...**, **JSON...**, or **Excel (.xlsx)...**, then enter a file name or press `Enter` for the default.

> **Warning:** saving from the editor runs the query again, including an `INSERT`, `UPDATE`, or `DELETE`.

It uses the selected text or the open file. From a results tab it uses the last query you ran. It won't replace an existing file.

In Excel files, every value is stored as text, so convert number columns before using formulas such as `SUM`.

## Completion and highlighting

- **PG: Complete SQL** lists tables, columns, functions, data types, and keywords that match the word at the cursor. Type to narrow the list and press `Enter` to insert. After `customers.`, it lists only that table's columns.
- **Suggestions and colors follow the active database.** `JSONB` and `TO_CHAR` appear for PostgreSQL, `HUGEINT` and `SUMMARIZE` for DuckDB. Functions and types are read from your database, so they match its version and include its extensions and the ones you created. If it can't be reached, a built-in list for that database is used.
- **PG: Refresh IntelliSense Schema Cache** updates the list after tables change elsewhere.
- `.sql` and `.pgsql` files get SQL highlighting: keywords, functions, data types, strings, and comments each have their own color. Quoted names such as `"order"` are not colored as keywords. Turn it on or off with **PG: Toggle SQL Syntax Highlighting**.

## All commands

| Command | What it does |
| --- | --- |
| PG: Choose Project Database... | Pick the database this project uses |
| PG: Configure Connection... | Add a PostgreSQL server or a DuckDB file |
| PG: Reload Connection Config | Read the connection settings again |
| PG: Toggle Database Navigator | Show or hide the database tree |
| PG: Navigator Menu | Open the menu of the selected row |
| PG: Refresh Database Navigator | Re-read everything that is open in the tree |
| PG: Run Selected SQL (or Buffer) | Run the selection or the whole file |
| PG: Run SQL Code... | Run a statement typed into a prompt |
| PG: Complete SQL | Insert a table, column, function, data type, or keyword |
| PG: List Tables | List tables and views with their sizes, or row counts in DuckDB |
| PG: Inspect Table Schema | Show the columns of a table you name |
| PG: Format Output - Unicode Table / Expanded (Vertical) / CSV / JSON | Change the format, and run the last query again if it only reads data |
| PG: Save Output as CSV... / JSON... / Excel (.xlsx)... | Export a query's output |
| PG: Toggle SQL Syntax Highlighting | Turn SQL colors on or off |
| PG: Refresh IntelliSense Schema Cache | Update completion suggestions |

## Troubleshooting

| Problem | Fix |
| --- | --- |
| The duckdb command was not found | [Install DuckDB](https://duckdb.org/install), then try again |
| `In use by ... (PID ...)` | Another program has the DuckDB file open. Close it there |
| `fe_sendauth: no password supplied` | Run **PG: Configure Connection...** and enter the password |
| Only one database opens in the navigator | Your saved password may cover only that database. Right-click the connection, choose **Edit Connection**, and enter the password again |
| The navigator is missing | Open the file explorer, then run **PG: Toggle Database Navigator** |
| Excel export fails | Install `openpyxl` for the `python3` that Fresh uses |

## Tests

With Node.js 22.13 or later, run this in the plugin's folder:

```sh
npx -p typescript@5 node --test tests/*.test.mjs
```

The tests use a stand-in for the editor. They cover completion, highlighting, exporting, showing results, and changing the output format. They also check every built-in function and type against real databases:

- **DuckDB:** uses the `duckdb` command the plugin finds, or the one in the `DUCKDB` environment variable. Skipped if there is none.
- **PostgreSQL:** set `TEST_DATABASE_URL` to a test database. Skipped otherwise. The tests leave nothing behind in it.

## License

MIT
