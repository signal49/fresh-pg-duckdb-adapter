// Right-click > PG: Execute to CSV / Excel / JSON saves the rows, and no Markdown file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { duckDb, loadPlugin, runCommand, temporaryFolder } from "./plugin.mjs";

const url = process.env.TEST_DATABASE_URL;
const hasOpenpyxl = spawnSync("python3", ["-c", "import openpyxl"]).status === 0;

function duckDbPlugin() {
  const file = path.join(temporaryFolder(), "t.duckdb");
  const made = "CREATE TABLE t(a INTEGER, b VARCHAR); INSERT INTO t VALUES (1, 'x,y'), (2, NULL)";
  assert.equal(runCommand(duckDb, ["-init", "/dev/null", file, "-c", made]).code, 0);
  return loadPlugin({ name: "t.duckdb", type: "duckdb", path: file }, (command, args) =>
    runCommand(command.endsWith("duckdb") ? duckDb : command, args)
  );
}
const postgresPlugin = () => loadPlugin({ name: "pg", url }, runCommand);

/** Choose a menu item on a file with this SQL. Returns the files saved, by name. */
async function choose(plugin, label, sql, name = "report.sql") {
  const file = path.join(plugin.cwd, name);
  fs.writeFileSync(file, sql);
  const item = plugin.menus.explorer.find((entry) => entry.label === label);
  await plugin.handlers[item.handler]({ path: { value: file } });
  const results = path.join(plugin.cwd, "pg-results");
  if (!fs.existsSync(results)) return {};
  return Object.fromEntries(
    fs.readdirSync(results).map((saved) => [
      saved.replace(/^\d{4}-\d\d-\d\d-/, ""),
      fs.readFileSync(path.join(results, saved)),
    ])
  );
}
const texts = (files) =>
  Object.fromEntries(Object.entries(files).map(([name, content]) => [name, content.toString()]));

test("the explorer and tab menus have an item for each format", () => {
  const { menus, handlers } = loadPlugin({ name: "pg", host: "localhost" });
  for (const items of [menus.explorer, menus.tab]) {
    const labels = items.map((item) => item.label);
    for (const format of ["CSV", "Excel", "JSON"]) assert.ok(labels.includes(`PG: Execute to ${format}`));
    for (const item of items) assert.equal(typeof handlers[item.handler], "function", item.handler);
  }
});

test("other files are refused", async () => {
  const plugin = loadPlugin({ name: "pg", host: "localhost" });
  assert.deepEqual(await choose(plugin, "PG: Execute to CSV", "select 1", "notes.txt"), {});
  assert.match(plugin.statuses.at(-1), /notes\.txt is not a \.sql file/);
});

test("finds the last statement", () => {
  const { splitLastStatement } = loadPlugin({ name: "pg", host: "localhost" }).context;
  const last = (sql) => splitLastStatement(sql).last;
  assert.equal(last("select 1"), "select 1");
  assert.equal(last("-- it's\nselect 1; -- it's done"), "select 1");
  assert.equal(last("create table a(b int); select ';' as x, \";\" from a;"), "select ';' as x, \";\" from a");
  assert.equal(last("select 1; select $$a;b$$ /* c;d */"), "select $$a;b$$ /* c;d */");
  assert.equal(last("select E'\\';' ; select 2"), "select 2");
  assert.equal(last(" ; -- nothing\n"), "");
});

const databases = [
  ["DuckDB", duckDbPlugin, { skip: !duckDb && "DuckDB is not installed" }],
  ["PostgreSQL", postgresPlugin, { skip: !url && "TEST_DATABASE_URL is not set" }],
];
const SETUP = "CREATE TEMP TABLE zz(a INTEGER, b VARCHAR); INSERT INTO zz VALUES (1, 'x,y'), (2, NULL);\n";
const QUERY = "-- rows\nSELECT a, b FROM zz ORDER BY a; -- done\n";

for (const [name, load, options] of databases) {
  test(`${name}: saves CSV, without lines about the statements before it`, options, async () => {
    const files = texts(await choose(load(), "PG: Execute to CSV", SETUP + QUERY));
    assert.deepEqual(files, { "report-1.csv": 'a,b\n1,"x,y"\n2,\n' });
  });

  test(`${name}: saves JSON with real numbers and nulls`, options, async () => {
    const files = texts(await choose(load(), "PG: Execute to JSON", SETUP + QUERY));
    assert.deepEqual(Object.keys(files), ["report-1.json"]);
    assert.deepEqual(JSON.parse(files["report-1.json"]), [{ a: 1, b: "x,y" }, { a: 2, b: null }]);
  });

  test(
    `${name}: saves Excel and removes the temporary copy`,
    { skip: options.skip || (!hasOpenpyxl && "openpyxl is not installed") },
    async () => {
      const plugin = load();
      const files = await choose(plugin, "PG: Execute to Excel", SETUP + QUERY);
      assert.deepEqual(Object.keys(files), ["report-1.xlsx"]);
      const { args } = plugin.calls.find((call) => call.command === "python3");
      assert.equal(fs.existsSync(args.at(-2)), false);
      const read =
        "import json, openpyxl, sys; print(json.dumps(list(openpyxl.load_workbook(sys.argv[1]).active.values)))";
      const rows = runCommand("python3", ["-c", read, args.at(-1)]).stdout;
      assert.deepEqual(JSON.parse(rows).map((row) => row.map((v) => v || null)), [
        ["a", "b"], ["1", "x,y"], ["2", null],
      ]);
    }
  );

  test(`${name}: numbers the files and never replaces one`, options, async () => {
    const plugin = load();
    await choose(plugin, "PG: Execute to CSV", "select 1 as n");
    const files = texts(await choose(plugin, "PG: Execute to CSV", "select 2 as n"));
    assert.deepEqual(files, { "report-1.csv": "n\n1\n", "report-2.csv": "n\n2\n" });
  });

  test(`${name}: explains why no file was saved`, options, async () => {
    const plugin = load();
    assert.deepEqual(await choose(plugin, "PG: Execute to CSV", "select * from no_such_table"), {});
    assert.match(plugin.statuses.at(-1), /Export failed: .*no_such_table/);
    assert.deepEqual(await choose(plugin, "PG: Execute to JSON", SETUP), {});
    assert.match(plugin.statuses.at(-1), /returned no rows/);
    assert.deepEqual(await choose(plugin, "PG: Execute to JSON", "select 1; select 2"), {});
    assert.match(plugin.statuses.at(-1), /only the last statement may return rows/);
    assert.deepEqual(await choose(plugin, "PG: Execute to CSV", "-- nothing here"), {});
    assert.match(plugin.statuses.at(-1), /no SQL to execute/);
  });
}
