// Changing the output format may repeat the last query, but never one that changes data.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { duckDb, loadPlugin, runCommand, temporaryFolder } from "./plugin.mjs";

const postgres = { name: "test", host: "localhost", port: 5432, user: "me", database: "shop" };
const callsWith = (plugin, sql) => plugin.calls.filter((c) => c.args.some((a) => a.includes(sql)));

const READS = [
  "select * from customers",
  "WITH x AS (SELECT 1) SELECT * FROM x;",
  "-- update the report\nselect 1 -- then delete it",
  "/* insert */ select 1",
  "select '--', \"/*\" from t",
  "select updated_at, created_by, is_deleted from t",
  "explain select 1",
  "SUMMARIZE customers",
];
const WRITES = [
  "insert into t values (1)",
  "UPDATE t SET a = 1",
  "delete from t",
  "select 1; delete from t",
  "with gone as (delete from t returning *) select * from gone",
  "explain analyze delete from t",
  "select * into copy_of_t from t",
  "select nextval('s')",
  "drop table t",
  "do $$ begin perform f(); end $$",
  // Writes that a careless removal of comments would hide
  "select '--'; delete from t",
  "select '/*'; delete from t; select '*/'",
  'select 1 as "--"; delete from t',
  "select 'it''s --'; delete from t",
  "select E'\\' -- '; delete from t",
  "select $$'$$ --'; delete from t",
  "/* /* */ ' */ select '--'; delete from t",
  "-- note\rdelete from t",
];

test("tells reading from writing SQL", () => {
  const { isReadOnlySql } = loadPlugin(postgres).context;
  for (const sql of READS) assert.equal(isReadOnlySql(sql), true, sql);
  for (const sql of WRITES) assert.equal(isReadOnlySql(sql), false, sql);
});

test("a format change repeats a reading query in a read-only transaction", async () => {
  const plugin = loadPlugin(postgres);
  await plugin.context.executeSql("Query", "select 42 as answer");
  for (const format of ["csv", "json", "expanded", "unicode"]) {
    await plugin.handlers[`pg_duckdb_fmt_${format}`]();
  }
  const [first, ...repeats] = callsWith(plugin, "select 42 as answer");
  assert.ok(!first.args.includes("BEGIN READ ONLY"));
  assert.equal(repeats.length, 4);
  for (const { args } of repeats) {
    const sql = args.filter((_, i) => args[i - 1] === "-c");
    assert.equal(sql.length, 3);
    assert.equal(sql[0], "BEGIN READ ONLY");
    assert.match(sql[1], /select 42 as answer/);
    assert.equal(sql[2], "ROLLBACK");
  }
  assert.ok(repeats[0].args.includes("--csv"));
});

test("a format change never repeats SQL that may write", async () => {
  for (const sql of WRITES) {
    const plugin = loadPlugin(postgres);
    await plugin.context.executeSql("Query", sql);
    for (const format of ["csv", "json", "expanded", "unicode"]) {
      await plugin.handlers[`pg_duckdb_fmt_${format}`]();
    }
    assert.equal(callsWith(plugin, sql.trim()).length, 1, sql);
    assert.match(plugin.statuses.at(-1), /UNICODE\. Not run again/);
  }
});

test("the new format applies to the next run after a skipped one", async () => {
  const plugin = loadPlugin(postgres);
  await plugin.context.executeSql("Query", "delete from t");
  await plugin.handlers.pg_duckdb_fmt_csv();
  await plugin.context.executeSql("Query", "select 7 as next");
  const [next] = callsWith(plugin, "select 7 as next");
  assert.ok(next.args.includes("--csv"));
  assert.ok(!next.args.includes("BEGIN READ ONLY"));
});

test("a format change before any query runs nothing", async () => {
  const plugin = loadPlugin(postgres);
  await new Promise((done) => setTimeout(done, 20)); // Let the reads at startup finish
  const before = plugin.calls.length;
  await plugin.handlers.pg_duckdb_fmt_json();
  assert.equal(plugin.calls.length, before);
});

test("a real DuckDB insert happens once", { skip: !duckDb && "DuckDB is not installed" }, async () => {
  const file = path.join(temporaryFolder(), "t.duckdb");
  const duck = (...args) => runCommand(duckDb, ["-init", "/dev/null", ...args]).stdout;
  duck(file, "-c", "create table t(a int)");
  const plugin = loadPlugin({ name: "t.duckdb", type: "duckdb", path: file }, (_, args) =>
    runCommand(duckDb, args)
  );
  const rows = () => duck("-readonly", "-list", "-noheader", file, "-c", "select count(*) from t").trim();

  await plugin.context.executeSql("Query", "insert into t values (1)");
  await plugin.handlers.pg_duckdb_fmt_json();
  assert.equal(rows(), "1");

  await plugin.context.executeSql("Query", "select a from t");
  await plugin.handlers.pg_duckdb_fmt_csv();
  const repeats = callsWith(plugin, "select a from t");
  assert.equal(repeats.length, 2);
  assert.ok(repeats[1].args.includes("-readonly") && repeats[1].args.includes("-csv"));
});
