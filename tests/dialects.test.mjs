// Completion and highlighting must offer only what the active database supports.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { duckDb, loadPlugin, runCommand, temporaryFolder } from "./plugin.mjs";

const postgres = { name: "pg", host: "localhost", port: 5432, user: "me", database: "shop" };
const duck = { name: "t.duckdb", type: "duckdb", path: "/nonexistent/t.duckdb" };
const url = process.env.TEST_DATABASE_URL;

const inserts = (plugin, prefix) =>
  Array.from(plugin.context.buildSqlCompletions(null, prefix), (item) => item.insert_text);
const offers = (plugin, name) =>
  inserts(plugin, name.toLowerCase()).some((text) => text.replace("(", "").toUpperCase() === name);

const ONLY_POSTGRES = [
  "JSONB_AGG", "JSONB_PRETTY", "TO_CHAR", "MAKE_INTERVAL", "PG_TOTAL_RELATION_SIZE",
  "SERIAL", "JSONB", "TSVECTOR", "MONEY", "CONCURRENTLY", "FOR UPDATE",
];
const ONLY_DUCKDB = [
  "MEDIAN", "STRPTIME", "READ_PARQUET", "TRY_CAST", "LIST_TRANSFORM",
  "HUGEINT", "TINYINT", "STRUCT", "MAP", "SUMMARIZE", "QUALIFY", "PIVOT", "ASOF JOIN",
];
const BOTH = [
  "ROW_NUMBER", "COALESCE", "CAST", "EXTRACT", "PERCENTILE_CONT", "STRING_AGG",
  "INTEGER", "TIMESTAMPTZ", "DOUBLE PRECISION", "SELECT", "ILIKE", "COPY",
];

function checkOffers(plugin, yes, no) {
  for (const name of yes) assert.ok(offers(plugin, name), `should offer ${name}`);
  for (const name of no) assert.ok(!offers(plugin, name), `should not offer ${name}`);
}

async function colored(plugin, text) {
  plugin.buffer.text = text;
  plugin.colors.length = 0;
  await plugin.context.highlightSqlBuffer(1);
  const kinds = vm.runInContext(
    "new Map([[STYLE_FUNCTION, 'function'], [STYLE_KEYWORD, 'keyword'], [STYLE_TYPE, 'type'], [STYLE_STRING, 'string'], [STYLE_COMMENT, 'comment']].map(([s, k]) => [JSON.stringify(s), k]))",
    plugin.context
  );
  return Object.fromEntries(plugin.colors.map(([word, style]) => [word, kinds.get(JSON.stringify(style))]));
}

test("without a connection, each database gets its own list", () => {
  checkOffers(loadPlugin(postgres), [...BOTH, ...ONLY_POSTGRES], ONLY_DUCKDB);
  checkOffers(loadPlugin(duck), [...BOTH, ...ONLY_DUCKDB], ONLY_POSTGRES);
});

test("functions that differ show the active database's form", () => {
  const signature = (plugin, name) =>
    plugin.context.buildSqlCompletions(null, name).find((item) => item.kind === "Function").label;
  assert.equal(signature(loadPlugin(postgres), "to_timestamp"), "TO_TIMESTAMP(text, format)");
  assert.equal(signature(loadPlugin(duck), "to_timestamp"), "TO_TIMESTAMP(seconds)");
});

test("CURRENT_TIMESTAMP is inserted without a parenthesis", () => {
  assert.deepEqual(inserts(loadPlugin(postgres), "current_timestamp"), ["CURRENT_TIMESTAMP"]);
});

test("highlighting follows the active database", async () => {
  const sql = "summarize x; select to_char(a), median(b), c::hugeint, d::jsonb, e::varchar(9), left(f)";
  assert.deepEqual(await colored(loadPlugin(postgres), sql), {
    select: "keyword", to_char: "function", jsonb: "type", varchar: "type", left: "function",
  });
  assert.deepEqual(await colored(loadPlugin(duck), sql), {
    summarize: "keyword", select: "keyword", median: "function", hugeint: "type", varchar: "type",
    left: "function",
  });
});

for (const [name, connection] of [["PostgreSQL", postgres], ["DuckDB", duck]]) {
  test(`${name}: words in strings, comments, and quoted names are not SQL`, async () => {
    const sql = [
      "-- select count(1)",
      "/* from",
      " integer */ select 'it''s from', \"order\", \"a \"\"from\"\" b\" where",
    ].join("\n");
    assert.deepEqual(await colored(loadPlugin(connection), sql), {
      "-- select count(1)": "comment",
      "/* from\n integer */": "comment",
      select: "keyword",
      "'it''s from'": "string",
      where: "keyword",
    });
  });

  test(`${name}: colors stay in place after non-English text`, async () => {
    const sql = "-- café 日本 🦆\nselect 'é🦆', count(prix) from t";
    assert.deepEqual(await colored(loadPlugin(connection), sql), {
      "-- café 日本 🦆": "comment", select: "keyword", "'é🦆'": "string", count: "function", from: "keyword",
    });
  });

  test(`${name}: colors can be turned off, and other files get none`, async () => {
    const plugin = loadPlugin(connection);
    plugin.buffer.path = "notes.txt";
    assert.deepEqual(await colored(plugin, "select 1"), {});
    plugin.buffer.path = "query.sql";
    assert.deepEqual(await colored(plugin, "select 1"), { select: "keyword" });
    await plugin.handlers.pg_duckdb_toggle_syntax_highlight();
    assert.deepEqual(await colored(plugin, "select 1"), {});
  });
}

// --- Against real databases ---

// How to use what a database's catalog doesn't list as a function
const SYNTAX = {
  COALESCE: "SELECT COALESCE(NULL, 1)",
  NULLIF: "SELECT NULLIF(1, 2)",
  GREATEST: "SELECT GREATEST(1, 2)",
  LEAST: "SELECT LEAST(1, 2)",
  CAST: "SELECT CAST('1' AS INTEGER)",
  TRY_CAST: "SELECT TRY_CAST('x' AS INTEGER)",
  CURRENT_TIMESTAMP: "SELECT CURRENT_TIMESTAMP",
  EXTRACT: "SELECT EXTRACT(year FROM DATE '2020-01-01')",
  TRIM: "SELECT TRIM(BOTH ' ' FROM ' a ')",
  PERCENTILE_CONT: "SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY a) FROM (SELECT 1 AS a) t",
  ROW_NUMBER: "SELECT ROW_NUMBER() OVER ()",
  RANK: "SELECT RANK() OVER (ORDER BY 1)",
  DENSE_RANK: "SELECT DENSE_RANK() OVER (ORDER BY 1)",
  LAG: "SELECT LAG(1) OVER ()",
  LEAD: "SELECT LEAD(1) OVER ()",
  FIRST_VALUE: "SELECT FIRST_VALUE(1) OVER ()",
  LAST_VALUE: "SELECT LAST_VALUE(1) OVER ()",
};
const TYPE_ARGUMENTS = { STRUCT: "(x INTEGER)", MAP: "(INTEGER, INTEGER)", UNION: "(x INTEGER)", ENUM: "('x')" };

const T = "(SELECT 1 AS a, 2 AS b) t";
const U = "(SELECT 1 AS a, 2 AS c) u";
const KEYWORD_USES = {
  "SUMMARIZE": "SUMMARIZE SELECT 1",
  "DESCRIBE": "DESCRIBE SELECT 1",
  "PIVOT": "PIVOT (SELECT 1 AS a, 2 AS b) ON a USING sum(b)",
  "UNPIVOT": "UNPIVOT (SELECT 1 AS a, 2 AS b) ON a, b",
  "QUALIFY": "SELECT 1 AS a QUALIFY row_number() OVER () = 1",
  "EXCLUDE": `SELECT * EXCLUDE (a) FROM ${T}`,
  "GROUP BY ALL": `SELECT a, count(*) FROM ${T} GROUP BY ALL`,
  "ORDER BY ALL": `SELECT * FROM ${T} ORDER BY ALL`,
  "ASOF JOIN": `SELECT * FROM ${T} ASOF JOIN ${U} ON t.a >= u.a`,
  "POSITIONAL JOIN": `SELECT * FROM ${T} POSITIONAL JOIN ${U}`,
  "SEMI JOIN": `SELECT * FROM ${T} SEMI JOIN ${U} USING (a)`,
  "ANTI JOIN": `SELECT * FROM ${T} ANTI JOIN ${U} USING (a)`,
  "ATTACH": "ATTACH ':memory:' AS other",
  "DETACH": "ATTACH ':memory:' AS other; DETACH other",
  "USING SAMPLE": `SELECT * FROM ${T} USING SAMPLE 1`,
  "CONCURRENTLY": "DROP INDEX CONCURRENTLY IF EXISTS no_such_index",
  "CREATE MATERIALIZED VIEW": "BEGIN; CREATE MATERIALIZED VIEW zz_v AS SELECT 1; ROLLBACK",
  "FOR UPDATE": "SELECT 1 FOR UPDATE",
  "SIMILAR TO": "SELECT 'a' SIMILAR TO 'a'",
  "ILIKE": "SELECT 'a' ILIKE 'A'",
  "DISTINCT ON": `SELECT DISTINCT ON (a) a FROM ${T}`,
  "LATERAL": `SELECT * FROM ${T}, LATERAL (SELECT t.a + 1) u`,
  "RECURSIVE": "WITH RECURSIVE r AS (SELECT 1 AS a UNION ALL SELECT a + 1 FROM r WHERE a < 3) SELECT * FROM r",
  "NULLS FIRST": `SELECT a FROM ${T} ORDER BY a NULLS FIRST`,
  "FILTER (WHERE )": "SELECT count(*) FILTER (WHERE true)",
  "FULL OUTER JOIN": `SELECT * FROM ${T} FULL OUTER JOIN ${U} ON t.a = u.a`,
  "EXPLAIN ANALYZE": "EXPLAIN ANALYZE SELECT 1",
  "DO UPDATE SET":
    "CREATE TEMP TABLE zz_k(a INTEGER PRIMARY KEY, b INTEGER);" +
    "INSERT INTO zz_k VALUES (1, 1) ON CONFLICT DO NOTHING;" +
    "INSERT INTO zz_k VALUES (1, 1) ON CONFLICT (a) DO UPDATE SET b = 2 RETURNING b",
};

/** Wait until the plugin has read the catalog, which it starts doing when it loads. */
async function catalogLoaded(plugin) {
  while (vm.runInContext("isRefreshingSchema", plugin.context)) {
    await new Promise((done) => setTimeout(done, 5));
  }
}

/** Check every listed name against a real database. `query` returns { code, stdout, stderr }. */
function checkLists(plugin, query, functionsSql) {
  KEYWORD_USES.COPY = `COPY (SELECT 1) TO ${plugin.duckDb ? "'/dev/null' (FORMAT csv)" : "STDOUT"}`;
  const { keywords, types, functions } = plugin.context.buildDialect(plugin.duckDb, null);
  const works = (sql, name) => {
    const res = query(sql);
    assert.equal(res.code, 0, `${name}: ${res.stderr}`);
  };
  const inCatalog = new Set(query(functionsSql).stdout.split("\n"));
  for (const { name } of functions) {
    if (!inCatalog.has(name.toLowerCase())) works(SYNTAX[name] ?? `no example for ${name}`, name);
  }
  const columns = types.map((type, i) => `c${i} ${type}${TYPE_ARGUMENTS[type] ?? ""}`);
  works(`CREATE TEMP TABLE zz_types(${columns.join(", ")})`, "types");
  for (const keyword of keywords) if (KEYWORD_USES[keyword]) works(KEYWORD_USES[keyword], keyword);
}

const skipDuckDb = { skip: !duckDb && "DuckDB is not installed" };
const skipPostgres = { skip: !url && "TEST_DATABASE_URL is not set" };

test("DuckDB supports everything listed for it", skipDuckDb, () => {
  const query = (sql) =>
    runCommand(duckDb, ["-init", "/dev/null", "-bail", "-list", "-noheader", ":memory:", "-c", sql]);
  const plugin = Object.assign(loadPlugin(duck), { duckDb: true });
  checkLists(plugin, query, "SELECT DISTINCT function_name FROM duckdb_functions()");
});

test("PostgreSQL supports everything listed for it", skipPostgres, () => {
  const query = (sql) => runCommand("psql", ["-XAtqw", "-v", "ON_ERROR_STOP=1", "-d", url, "-c", sql]);
  const plugin = Object.assign(loadPlugin(postgres), { duckDb: false });
  checkLists(plugin, query, "SELECT DISTINCT proname FROM pg_proc");
});

test("DuckDB's own catalog is added, with what the user created", skipDuckDb, async () => {
  const file = path.join(temporaryFolder(), "t.duckdb");
  const made = "CREATE TYPE mood AS ENUM ('ok'); CREATE MACRO add_vat(x) AS x * 1.2; CREATE TABLE t(a mood)";
  assert.equal(runCommand(duckDb, ["-init", "/dev/null", file, "-c", made]).code, 0);
  const plugin = loadPlugin({ name: "t.duckdb", type: "duckdb", path: file }, (_, args) =>
    runCommand(duckDb, args)
  );
  await catalogLoaded(plugin);
  checkOffers(plugin, [...BOTH, ...ONLY_DUCKDB, "MOOD", "ADD_VAT", "LEVENSHTEIN"], ONLY_POSTGRES);
  assert.deepEqual(await colored(plugin, "levenshtein(a), b::mood, count(*) filter (where c)"), {
    levenshtein: "function", mood: "type", count: "function", filter: "keyword", where: "keyword",
  });
});

test("PostgreSQL's own catalog is added", skipPostgres, async () => {
  const plugin = loadPlugin({ name: "pg", url }, runCommand);
  await catalogLoaded(plugin);
  checkOffers(plugin, [...BOTH, ...ONLY_POSTGRES, "REGEXP_SPLIT_TO_TABLE", "INT8RANGE"], [
    ...ONLY_DUCKDB, "INT4PL", "BOOLIN", "PG_PROC",
  ]);
  assert.deepEqual(await colored(plugin, "regexp_split_to_table(a, b), c::int8range, median(d), e::hugeint"), {
    regexp_split_to_table: "function", int8range: "type",
  });
});
