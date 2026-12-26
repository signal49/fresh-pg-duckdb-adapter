// Standalone Fresh Editor PostgreSQL and DuckDB Adapter Plugin (Single-File Edition)
// Drop directly into ~/.config/fresh/plugins/pg_duckdb_adapter.ts

declare function getEditor(): any;
declare function registerHandler(name: string, fn: (...args: any[]) => any): void;

const editor = getEditor();

type OutputFormat = "unicode" | "expanded" | "csv" | "json";
type ExportFormat = "csv" | "json" | "xlsx";

interface ConnectionProfile {
  name: string;
  type?: "postgres" | "duckdb"; // PostgreSQL if missing
  path?: string; // DuckDB: the database file
  automatic?: boolean; // from PG* variables rather than the saved list
  url?: string;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  folder?: string; // groups connections in the navigator
  connection?: string; // the saved connection's name, when `name` shows another database
}

interface SchemaColumnMeta {
  schema: string;
  table: string;
  column: string;
  dataType: string;
}

interface CompletionItem {
  label: string;
  kind?: string;
  detail?: string;
  insert_text?: string;
  documentation?: string;
}

interface HighlightStyle {
  fg: [number, number, number];
  bold?: boolean;
  italic?: boolean;
}

const DEFAULT_PROFILE: ConnectionProfile = {
  name: "local-postgres",
  host: "localhost",
  port: 5432,
  user: "postgres",
  database: "postgres",
};

let activeProfile: ConnectionProfile = { ...DEFAULT_PROFILE };
let hasConfiguredProfile = false; // whether this project has a database to use
// The saved connection that the setup questions are changing, if any
let editedConnection: string | null = null;
let newConnectionFolder: string | undefined;
let currentFormat: OutputFormat = "unicode";
let lastExecutedSql: string | null = null;
let lastExecutedTitle = "Query";
let resultsBufferId: number | null = null;
let resultsSplitId: number | null = null;
let syntaxHighlightEnabled = true;

// Pending action if first-time setup was triggered right before running a query
let pendingPostSetupAction: (() => Promise<void>) | null = null;

// Draft state for the step-by-step first-run connection wizard
const setupDraft: {
  host: string;
  port: number;
  user: string;
  database: string;
} = {
  host: "localhost",
  port: 5432,
  user: "postgres",
  database: "postgres",
};

// Live schema cache for IntelliSense
let cachedTables: Array<{ schema: string; table: string; kind: string }> = [];
let cachedColumns: SchemaColumnMeta[] = [];
let cachedDatabase = ""; // the one the two lists above come from
let isRefreshingSchema = false;
let schemaRefreshQueued = false;

// --- Syntax Highlighting Color Palette ---

const HL_NAMESPACE = "pg-sql-syntax";

const STYLE_KEYWORD: HighlightStyle = { fg: [102, 178, 255], bold: true };
const STYLE_FUNCTION: HighlightStyle = { fg: [255, 198, 109], bold: true };
const STYLE_TYPE: HighlightStyle = { fg: [102, 217, 239], bold: false };
const STYLE_STRING: HighlightStyle = { fg: [152, 195, 121], bold: false };
const STYLE_COMMENT: HighlightStyle = { fg: [127, 132, 142], italic: true };

// --- Keywords, Types & Functions of Each Database ---

interface SqlFunction {
  name: string;
  signature: string;
  doc: string;
}

/** What completion offers and highlighting recognizes for one database. */
interface SqlDialect {
  keywords: string[];
  types: string[];
  functions: SqlFunction[];
  catalogFunctions: SqlFunction[]; // The others, read from the database
  keywordWords: Set<string>;
  typeWords: Set<string>;
  functionNames: Set<string>;
}

// The SHARED lists hold what PostgreSQL and DuckDB both support with the same meaning.
// Names that only one supports, or that work differently, belong in that one's list.

const SHARED_KEYWORDS: string[] = [
  "SELECT", "FROM", "WHERE", "GROUP BY", "HAVING", "ORDER BY", "LIMIT", "OFFSET",
  "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "RETURNING",
  "JOIN", "INNER JOIN", "LEFT JOIN", "RIGHT JOIN", "FULL OUTER JOIN", "CROSS JOIN", "LATERAL",
  "ON", "USING", "AND", "OR", "NOT", "IN", "EXISTS", "BETWEEN", "LIKE", "ILIKE", "SIMILAR TO",
  "IS NULL", "IS NOT NULL", "DISTINCT", "DISTINCT ON", "AS", "CASE", "WHEN", "THEN", "ELSE", "END",
  "WITH", "RECURSIVE", "UNION", "UNION ALL", "INTERSECT", "EXCEPT",
  "CREATE TABLE", "ALTER TABLE", "DROP TABLE", "CREATE INDEX", "CREATE VIEW", "COPY",
  "ON CONFLICT", "DO NOTHING", "DO UPDATE SET", "EXPLAIN ANALYZE", "BEGIN", "COMMIT", "ROLLBACK",
  "ASC", "DESC", "NULLS FIRST", "NULLS LAST", "OVER", "PARTITION BY", "FILTER (WHERE )",
];
const PG_KEYWORDS: string[] = ["CONCURRENTLY", "CREATE MATERIALIZED VIEW", "FOR UPDATE"];
const DUCKDB_KEYWORDS: string[] = [
  "SUMMARIZE", "DESCRIBE", "PIVOT", "UNPIVOT", "QUALIFY", "EXCLUDE", "GROUP BY ALL", "ORDER BY ALL",
  "ASOF JOIN", "POSITIONAL JOIN", "SEMI JOIN", "ANTI JOIN", "ATTACH", "DETACH", "USING SAMPLE",
];

// Highlighted, but not worth suggesting on their own
const SHARED_WORDS: string[] = [
  "MATERIALIZED", "WINDOW", "WITHIN", "TRUE", "FALSE", "DEFAULT", "PRIMARY", "KEY", "FOREIGN",
  "REFERENCES", "UNIQUE", "CHECK",
];
const PG_WORDS: string[] = ["ATTACH", "DETACH", "EXCLUDE"]; // Partitions and exclusion constraints

const SHARED_TYPES: string[] = [
  "INT", "INT2", "INT4", "INT8", "INTEGER", "BIGINT", "SMALLINT",
  "NUMERIC", "DECIMAL", "REAL", "FLOAT", "FLOAT4", "FLOAT8", "DOUBLE PRECISION",
  "TEXT", "VARCHAR", "CHAR", "CHARACTER VARYING", "UUID", "BOOLEAN", "BOOL",
  "DATE", "TIME", "TIMETZ", "TIMESTAMP", "TIMESTAMPTZ", "INTERVAL", "JSON", "BYTEA", "BIT",
];
const PG_TYPES: string[] = [
  "SERIAL", "BIGSERIAL", "SMALLSERIAL", "JSONB", "INET", "CIDR", "MACADDR", "TSVECTOR", "TSQUERY",
  "REGCLASS", "MONEY", "XML", "VARBIT", "INT4RANGE", "DATERANGE",
];
const DUCKDB_TYPES: string[] = [
  "DOUBLE", "TINYINT", "HUGEINT", "UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT",
  "BLOB", "STRING", "BITSTRING", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP_NS",
  "STRUCT", "MAP", "UNION", "ENUM",
];
// Written with parentheses, like VARCHAR(80), these are types even where a function has that name
const TYPES_WITH_ARGUMENTS = new Set<string>([
  "NUMERIC", "DECIMAL", "FLOAT", "VARCHAR", "CHAR", "BPCHAR", "BIT", "VARBIT", "TIME", "TIMETZ",
  "TIMESTAMP", "TIMESTAMPTZ", "INTERVAL", "STRUCT", "MAP", "UNION", "ENUM",
]);

const SHARED_FUNCTIONS: SqlFunction[] = [
  { name: "COUNT", signature: "COUNT(expr)", doc: "Number of input rows where expr is not null" },
  { name: "SUM", signature: "SUM(expr)", doc: "Sum of expr across all input rows" },
  { name: "AVG", signature: "AVG(expr)", doc: "Arithmetic mean of all non-null input values" },
  { name: "MIN", signature: "MIN(expr)", doc: "Minimum value of expr across all input rows" },
  { name: "MAX", signature: "MAX(expr)", doc: "Maximum value of expr across all input rows" },
  { name: "STRING_AGG", signature: "STRING_AGG(expr, delimiter)", doc: "Concatenates non-null strings separated by delimiter" },
  { name: "ARRAY_AGG", signature: "ARRAY_AGG(expr)", doc: "Collects input values, including nulls, into an array" },
  { name: "ROW_NUMBER", signature: "ROW_NUMBER() OVER (PARTITION BY ... ORDER BY ...)", doc: "Sequential row number within partition" },
  { name: "RANK", signature: "RANK() OVER (PARTITION BY ... ORDER BY ...)", doc: "Rank of current row with gaps for ties" },
  { name: "DENSE_RANK", signature: "DENSE_RANK() OVER (PARTITION BY ... ORDER BY ...)", doc: "Rank of current row without gaps" },
  { name: "LAG", signature: "LAG(value, offset, default) OVER (...)", doc: "Value from a preceding row in the partition" },
  { name: "LEAD", signature: "LEAD(value, offset, default) OVER (...)", doc: "Value from a following row in the partition" },
  { name: "FIRST_VALUE", signature: "FIRST_VALUE(value) OVER (...)", doc: "Value evaluated at the first row of window frame" },
  { name: "LAST_VALUE", signature: "LAST_VALUE(value) OVER (...)", doc: "Value evaluated at the last row of window frame" },
  { name: "PERCENTILE_CONT", signature: "PERCENTILE_CONT(fraction) WITHIN GROUP (ORDER BY expr)", doc: "Continuous percentile (e.g. 0.5 for median)" },
  { name: "COALESCE", signature: "COALESCE(val1, val2, ...)", doc: "Returns the first non-null argument" },
  { name: "NULLIF", signature: "NULLIF(val1, val2)", doc: "Returns null if val1 equals val2, otherwise val1" },
  { name: "GREATEST", signature: "GREATEST(val1, val2, ...)", doc: "Selects the largest value from a list of expressions" },
  { name: "LEAST", signature: "LEAST(val1, val2, ...)", doc: "Selects the smallest value from a list of expressions" },
  { name: "CAST", signature: "CAST(expr AS type)", doc: "Converts an expression to the given data type" },
  { name: "NOW", signature: "NOW()", doc: "Current transaction start timestamp with time zone" },
  { name: "CURRENT_TIMESTAMP", signature: "CURRENT_TIMESTAMP", doc: "Current date and time with time zone" },
  { name: "DATE_TRUNC", signature: "DATE_TRUNC('field', timestamp)", doc: "Truncates timestamp to precision ('hour', 'day', 'week', 'month')" },
  { name: "DATE_PART", signature: "DATE_PART('field', source)", doc: "Extracts subfield ('epoch', 'year', 'dow', 'hour')" },
  { name: "EXTRACT", signature: "EXTRACT(field FROM source)", doc: "Extracts numeric datetime subfield" },
  { name: "AGE", signature: "AGE(timestamp1, timestamp2)", doc: "Subtracts timestamps, producing a symbolic interval" },
  { name: "CONCAT", signature: "CONCAT(str1, str2, ...)", doc: "Concatenates text representations of all arguments (ignores NULL)" },
  { name: "CONCAT_WS", signature: "CONCAT_WS(sep, str1, str2, ...)", doc: "Concatenates non-null arguments with separator" },
  { name: "LOWER", signature: "LOWER(string)", doc: "Converts string to all lower case" },
  { name: "UPPER", signature: "UPPER(string)", doc: "Converts string to all upper case" },
  { name: "TRIM", signature: "TRIM(BOTH ' ' FROM string)", doc: "Removes longest string containing specified characters from ends" },
  { name: "SUBSTRING", signature: "SUBSTRING(string FROM start FOR count)", doc: "Extracts substring" },
  { name: "LEFT", signature: "LEFT(string, count)", doc: "First count characters of the string" },
  { name: "RIGHT", signature: "RIGHT(string, count)", doc: "Last count characters of the string" },
  { name: "REPLACE", signature: "REPLACE(string, from, to)", doc: "Replaces all occurrences of substring" },
  { name: "SPLIT_PART", signature: "SPLIT_PART(string, delimiter, field)", doc: "Splits string on delimiter and returns nth 1-based field" },
  { name: "ROW_TO_JSON", signature: "ROW_TO_JSON(record)", doc: "Returns the composite row as a JSON object" },
  { name: "GENERATE_SERIES", signature: "GENERATE_SERIES(start, stop [, step])", doc: "Generates a series of numbers or timestamps" },
  { name: "UNNEST", signature: "UNNEST(anyarray)", doc: "Expands an array into a set of rows" },
  { name: "PG_SIZE_PRETTY", signature: "PG_SIZE_PRETTY(bigint)", doc: "Converts a size in bytes into human-readable units" },
];
const PG_FUNCTIONS: SqlFunction[] = [
  { name: "JSONB_AGG", signature: "JSONB_AGG(expr)", doc: "Aggregates values as a JSONB array" },
  { name: "JSONB_OBJECT_AGG", signature: "JSONB_OBJECT_AGG(key, value)", doc: "Aggregates key/value pairs as a JSONB object" },
  { name: "TO_CHAR", signature: "TO_CHAR(timestamp_or_num, format)", doc: "Formats timestamp or number to text according to template" },
  { name: "TO_TIMESTAMP", signature: "TO_TIMESTAMP(text, format)", doc: "Converts string to timestamp with time zone" },
  { name: "MAKE_INTERVAL", signature: "MAKE_INTERVAL(days => 1)", doc: "Constructs an interval from named fields" },
  { name: "REGEXP_MATCHES", signature: "REGEXP_MATCHES(string, pattern [, flags])", doc: "Returns captured substrings matching POSIX regex" },
  { name: "REGEXP_REPLACE", signature: "REGEXP_REPLACE(string, pattern, replacement [, flags])", doc: "Replaces substrings matching POSIX regex" },
  { name: "FORMAT", signature: "FORMAT(formatstr, ...)", doc: "Formats arguments similar to C sprintf (%s, %I, %L)" },
  { name: "JSONB_BUILD_OBJECT", signature: "JSONB_BUILD_OBJECT(k1, v1, ...)", doc: "Builds a JSONB object out of a variadic argument list" },
  { name: "JSONB_EXTRACT_PATH_TEXT", signature: "JSONB_EXTRACT_PATH_TEXT(from_json, path_elems...)", doc: "Extracts JSONB subfield as text" },
  { name: "JSONB_ARRAY_ELEMENTS", signature: "JSONB_ARRAY_ELEMENTS(jsonb)", doc: "Expands top-level JSONB array to a set of JSONB values" },
  { name: "JSONB_EACH_TEXT", signature: "JSONB_EACH_TEXT(jsonb)", doc: "Expands top-level JSONB object into (key text, value text) rows" },
  { name: "JSONB_PRETTY", signature: "JSONB_PRETTY(jsonb)", doc: "Formats JSONB value with newlines and indentation" },
  { name: "PG_TOTAL_RELATION_SIZE", signature: "PG_TOTAL_RELATION_SIZE(regclass)", doc: "Total disk space used by table including indexes and TOAST" },
];
const DUCKDB_FUNCTIONS: SqlFunction[] = [
  { name: "TRY_CAST", signature: "TRY_CAST(expr AS type)", doc: "Like CAST, but returns null when the conversion fails" },
  { name: "MEDIAN", signature: "MEDIAN(expr)", doc: "Middle value of expr across all input rows" },
  { name: "QUANTILE_CONT", signature: "QUANTILE_CONT(expr, fraction)", doc: "Continuous quantile, interpolated between rows" },
  { name: "ARG_MAX", signature: "ARG_MAX(arg, val)", doc: "Value of arg in the row with the largest val" },
  { name: "ARG_MIN", signature: "ARG_MIN(arg, val)", doc: "Value of arg in the row with the smallest val" },
  { name: "LIST", signature: "LIST(expr)", doc: "Collects input values, including nulls, into a list" },
  { name: "LIST_TRANSFORM", signature: "LIST_TRANSFORM(list, lambda x: ...)", doc: "Applies a function to each element of a list" },
  { name: "STRUCT_PACK", signature: "STRUCT_PACK(name := value, ...)", doc: "Builds a struct from named values" },
  { name: "STRFTIME", signature: "STRFTIME(timestamp, format)", doc: "Formats a date or timestamp, e.g. '%Y-%m-%d'" },
  { name: "STRPTIME", signature: "STRPTIME(text, format)", doc: "Converts text to a timestamp, e.g. with '%Y-%m-%d'" },
  { name: "TO_TIMESTAMP", signature: "TO_TIMESTAMP(seconds)", doc: "Converts seconds since 1970 to a timestamp with time zone" },
  { name: "REGEXP_MATCHES", signature: "REGEXP_MATCHES(string, pattern [, options])", doc: "Whether the string contains a match of the pattern" },
  { name: "REGEXP_EXTRACT", signature: "REGEXP_EXTRACT(string, pattern [, group])", doc: "Part of the string that matches the pattern" },
  { name: "REGEXP_REPLACE", signature: "REGEXP_REPLACE(string, pattern, replacement [, options])", doc: "Replaces the first match, or all with option 'g'" },
  { name: "FORMAT", signature: "FORMAT(format, ...)", doc: "Fills in the {} placeholders of a string" },
  { name: "READ_CSV", signature: "READ_CSV('file.csv')", doc: "Reads a CSV file as a table" },
  { name: "READ_PARQUET", signature: "READ_PARQUET('file.parquet')", doc: "Reads a Parquet file as a table" },
  { name: "READ_JSON", signature: "READ_JSON('file.json')", doc: "Reads a JSON file as a table" },
];

interface SqlCatalog {
  database: string;
  types: string[];
  functions: SqlFunction[];
}

// The types and functions the database itself reports, which covers its version,
// its extensions, and what users created. Until it is read, the lists above are used.
let catalog: SqlCatalog | null = null;
let dialect: { duckDb: boolean; catalog: SqlCatalog | null; value: SqlDialect } | null = null;

const databaseKey = (profile: ConnectionProfile) =>
  JSON.stringify([profile.type, connectionName(profile), profile.path, profileDatabase(profile)]);

/** The dialect of the active database. */
function activeDialect(): SqlDialect {
  const duckDb = isDuckDb(activeProfile);
  const known = catalog?.database === databaseKey(activeProfile) ? catalog : null;
  if (!dialect || dialect.duckDb !== duckDb || dialect.catalog !== known) {
    dialect = { duckDb, catalog: known, value: buildDialect(duckDb, known) };
  }
  return dialect.value;
}

function buildDialect(duckDb: boolean, known: SqlCatalog | null): SqlDialect {
  const words = (texts: string[]) => texts.flatMap((text) => text.toUpperCase().match(/\w+/g) ?? []);
  const keywords = [...SHARED_KEYWORDS, ...(duckDb ? DUCKDB_KEYWORDS : PG_KEYWORDS)];
  const keywordWords = new Set(words([...keywords, ...SHARED_WORDS, ...(duckDb ? [] : PG_WORDS)]));

  const types = [...SHARED_TYPES, ...(duckDb ? DUCKDB_TYPES : PG_TYPES)];
  const listedTypes = new Set(types);
  types.push(...(known?.types ?? []).filter((type) => !listedTypes.has(type.toUpperCase())));

  const functions = [...SHARED_FUNCTIONS, ...(duckDb ? DUCKDB_FUNCTIONS : PG_FUNCTIONS)];
  const listedFunctions = new Set(functions.map((fn) => fn.name));
  const catalogFunctions = (known?.functions ?? []).filter(
    (fn) =>
      !listedFunctions.has(fn.name.toUpperCase()) &&
      !TYPES_WITH_ARGUMENTS.has(fn.name.toUpperCase())
  );
  // LEFT( and RIGHT( are functions, but FILTER ( is a keyword even where a function has its name
  const functionNames = [...functions, ...catalogFunctions]
    .map((fn) => fn.name.toUpperCase())
    .filter((name) => !keywordWords.has(name) || name === "LEFT" || name === "RIGHT");

  return {
    keywords,
    types,
    functions,
    catalogFunctions,
    keywordWords,
    typeWords: new Set(words(types)),
    functionNames: new Set(functionNames),
  };
}

// --- First-Run Connection Detection & Interactive Wizard ---

function getConnectionsFilePath(): string {
  return `${editor.getConfigDir()}/pg_connections.json`;
}

const ENV_CONNECTION = "DATABASE_URL";

/** The saved connections, for changing them. Throws rather than lose a file it can't parse. */
function readConnections(): ConnectionProfile[] {
  const path = getConnectionsFilePath();
  if (!editor.fileExists(path)) return [];
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(editor.readFile(path) ?? "");
  } catch {
    // Reported below
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON array of connections; fix or remove it first`);
  }
  return parsed;
}

function writeConnections(connections: ConnectionProfile[]): void {
  const path = getConnectionsFilePath();
  if (!editor.replaceFile(path, `${JSON.stringify(connections, null, 2)}\n`)) {
    throw new Error(`could not write ${path}`);
  }
}

/** Every connection to offer. The first is the default. */
function listConnections(): ConnectionProfile[] {
  const connections: ConnectionProfile[] = [];
  const envUrl = (editor.getEnv("DATABASE_URL") || "").trim();
  if (envUrl) connections.push({ name: ENV_CONNECTION, url: envUrl });
  try {
    const path = getConnectionsFilePath();
    if (editor.fileExists(path)) {
      const parsed = JSON.parse(editor.readFile(path) ?? "");
      if (Array.isArray(parsed)) connections.push(...parsed);
      else if (parsed?.default) connections.push(parsed.default);
    }
  } catch (err) {
    editor.setStatus(`PG config parse warning: ${String(err)}`);
  }
  if (connections.length === 0) {
    const fallback = environmentProfile();
    if (fallback) connections.push(fallback);
  }
  return connections.map((c) => ({ ...c, name: c.name || c.path || `${c.database}@${c.host}` }));
}

/** A connection from PostgreSQL's own PG* variables. */
function environmentProfile(): ConnectionProfile | null {
  const envDb = editor.getEnv("PGDATABASE");
  const envHost = editor.getEnv("PGHOST");
  const envUser = editor.getEnv("PGUSER");
  if (envDb || envHost || envUser) {
    return {
      automatic: true,
      name: envDb || DEFAULT_PROFILE.name,
      host: envHost || DEFAULT_PROFILE.host,
      port: Number(editor.getEnv("PGPORT") || DEFAULT_PROFILE.port),
      user: envUser || DEFAULT_PROFILE.user,
      database: envDb || DEFAULT_PROFILE.database,
    };
  }
  return null;
}

const isDuckDb = (profile: ConnectionProfile) => profile.type === "duckdb";
const fileName = (path: string) => path.split("/").pop() || path;

/** The database a profile names, or "" if it leaves that to the server. */
function profileDatabase(profile: ConnectionProfile): string {
  if (isDuckDb(profile)) return fileName(profile.path || "");
  if (profile.database) return profile.database;
  const url = profile.url || "";
  const inUrl =
    /^postgres(?:ql)?:\/\/[^/?]*\/([^?]+)/i.exec(url) || /\bdbname='?([^\s']+)/.exec(url);
  try {
    return inUrl ? decodeURIComponent(inUrl[1]) : "";
  } catch {
    return inUrl![1];
  }
}

/** `profile`, connecting to another database on the same server. */
function withDatabase(profile: ConnectionProfile, database: string): ConnectionProfile {
  const connection = profile.connection ?? profile.name;
  if (!profile.url) {
    const name = `${database}@${profile.host || "localhost"}`;
    return { ...profile, database, name, connection };
  }
  const uri = /^(postgres(?:ql)?:\/\/[^/?]*)(?:\/[^?]*)?(\?.*)?$/i.exec(profile.url);
  const url = uri
    ? `${uri[1]}/${encodeURIComponent(database)}${uri[2] || ""}`
    : // "host=... dbname=..." form, where the last dbname wins
      `${profile.url} dbname='${database.replace(/[\\']/g, "\\$&")}'`;
  return { ...profile, url, database, name: `${database} (${connection})`, connection };
}

// --- Which Database a Project Uses ---

const PROJECTS_STATE = "projects"; // { [folder]: { connection, database } }
const WELCOMED_STATE = "welcomed";
const askedProjects = new Set<string>(); // not to ask twice after an Esc
let currentProject = "";

type ProjectChoices = Record<string, { connection: string; database: string }>;

const projectChoices = () => (editor.getGlobalState(PROJECTS_STATE) || {}) as ProjectChoices;

function setProjectProfile(profile: ConnectionProfile): void {
  const choice = {
    connection: profile.connection ?? profile.name,
    database: profileDatabase(profile),
  };
  editor.setGlobalState(PROJECTS_STATE, { ...projectChoices(), [editor.getCwd()]: choice });
}

/** Re-read the saved connections and pick the one this project uses. */
function loadActiveProfile(): void {
  currentProject = editor.getCwd();
  const connections = listConnections();
  const choice = projectChoices()[currentProject];
  const chosen = choice && connections.find((c) => c.name === choice.connection);
  if (chosen) {
    const same = isDuckDb(chosen) || !choice.database || choice.database === profileDatabase(chosen);
    activeProfile = same ? chosen : withDatabase(chosen, choice.database);
    hasConfiguredProfile = true;
    return;
  }
  // Without a choice, only the environment decides. A saved connection is asked about
  // first, so that SQL doesn't run on a database meant for another project.
  activeProfile = connections[0] ?? { ...DEFAULT_PROFILE };
  hasConfiguredProfile =
    connections.length > 0 && (activeProfile.name === ENV_CONNECTION || !!activeProfile.automatic);
}

const isDuckDbFile = (name: string) => /\.(duckdb|ddb)$/i.test(name);

/** Ask which database to use, the first time a project with SQL in it is opened. */
function askForProjectDatabase(openedSql: boolean): void {
  if (hasConfiguredProfile || askedProjects.has(editor.getCwd())) return;
  const firstRun = !editor.getGlobalState(WELCOMED_STATE);
  if (firstRun) editor.setGlobalState(WELCOMED_STATE, true);
  const hasSql = () =>
    editor
      .readDir(editor.getCwd())
      .some((entry: any) => /\.(sql|pgsql)$/i.test(entry.name) || isDuckDbFile(entry.name));
  if (firstRun || openedSql || hasSql()) chooseConnection();
}

let setupChoices: Array<{ value: string; text: string; description: string }> = [];

/** Offer the saved connections (unless `onlyNew`) and the ways to add one. */
function chooseConnection(
  options: { onComplete?: () => Promise<void>; onlyNew?: boolean; folder?: string } = {}
): void {
  askedProjects.add(editor.getCwd());
  pendingPostSetupAction = options.onComplete || null;
  editedConnection = null;
  newConnectionFolder = options.folder;

  const saved = options.onlyNew ? [] : listConnections();
  const savedPaths = new Set(listConnections().map((c) => c.path));
  const cwd = editor.getCwd();
  const localFiles: string[] = editor
    .readDir(cwd)
    .map((entry: any) => entry.name as string)
    .filter((name: string) => isDuckDbFile(name) && !savedPaths.has(`${cwd}/${name}`))
    .sort();
  setupChoices = [
    ...localFiles.map((name) => ({
      value: `file:${cwd}/${name}`,
      text: `DuckDB: ${name}`,
      description: "Database file in this project",
    })),
    ...saved.map((c) => ({
      value: `use:${c.name}`,
      text: c.name,
      description: isDuckDb(c)
        ? `Saved DuckDB database, ${c.path}`
        : `Saved PostgreSQL connection${c.host ? `, ${c.host}` : ""}`,
    })),
    { value: "postgres", text: "PostgreSQL", description: "Connect to a server" },
    { value: "duckdb-open", text: "DuckDB: open a file", description: "Pick a database file" },
    { value: "duckdb-new", text: "DuckDB: create a file", description: "Start an empty database" },
  ];
  editor.startPrompt(
    options.onlyNew ? "New connection: " : "Which database does this project use? ",
    "pg_duckdb_setup_type"
  );
  showSetupChoices("");
}

function showSetupChoices(typed: string): void {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  editor.setPromptSuggestions(
    setupChoices
      .filter((c) => words.every((word) => c.text.toLowerCase().includes(word)))
      .map((c) => ({ id: c.value, ...c })),
    0
  );
}

editor.on("prompt_changed", (args: { prompt_type: string; input: string }) => {
  if (args.prompt_type === "pg_duckdb_setup_type") showSetupChoices(args.input);
});

registerHandler("pg_duckdb_setup_type", async (args: { input: string }) => {
  const choice = args.input;
  if (choice === "postgres") {
    startConnectionSetupWizard(pendingPostSetupAction ?? undefined, {
      name: "",
      folder: newConnectionFolder,
    });
  } else if (choice === "duckdb-open") {
    const path = await editor.pickFile("DuckDB file: ", editor.getCwd());
    if (path) await openDuckDb(path, false);
  } else if (choice === "duckdb-new") {
    const name = await editor.prompt("New DuckDB file: ", `${fileName(editor.getCwd())}.duckdb`);
    if (name?.trim()) await openDuckDb(name, true);
  } else if (choice.startsWith("file:")) {
    await openDuckDb(choice.slice(5), false);
  } else if (choice.startsWith("use:")) {
    const profile = listConnections().find((c) => c.name === choice.slice(4));
    if (profile) await useConnection(profile);
  } else {
    editor.setStatus("PG/DuckDB Adapter: Pick a database from the list.");
  }
});

/** Make `profile` this project's database, show it, and go on with what was asked for. */
async function useConnection(profile: ConnectionProfile): Promise<void> {
  setProjectProfile(profile);
  loadActiveProfile();
  editor.setGlobalState(EXPLORER_CLOSED_STATE, null);
  explorerExpanded.clear(); // An expanded tree of another database could push this one out of sight
  showActiveConnection();
  editor.floatingPanelControl(EXPLORER_PANEL_ID, "reveal", 0); // Opens the sidebar if it is hidden
  editor.setStatus(`PG/DuckDB Adapter: This project now uses ${activeLabel()}.`);
  const next = pendingPostSetupAction;
  pendingPostSetupAction = null;
  await refreshSchemaCache(false);
  if (next) await next();
}

registerHandler("pg_duckdb_choose_database", () => chooseConnection());

function absolutePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed === ":memory:" || trimmed.startsWith("/")) return trimmed;
  if (trimmed.startsWith("~/")) return `${editor.getEnv("HOME")}${trimmed.slice(1)}`;
  return `${editor.getCwd()}/${trimmed.replace(/^\.\//, "")}`;
}

/** Save a DuckDB file as a connection (or as the new file of `replacing`) and use it. */
async function openDuckDb(input: string, create: boolean, replacing?: string): Promise<void> {
  let path = absolutePath(input);
  if (create && !/\.[^/.]+$/.test(path)) path += ".duckdb";
  const memory = path === ":memory:";
  if (!memory && !editor.fileExists(path)) {
    const made = create
      ? await runDuckDb(path, ["-c", "SELECT 1"], false)
      : failure(`${path} does not exist`);
    if (made.code !== 0) {
      editor.setStatus(`PG/DuckDB Adapter: ${databaseReason(made.stderr)}`);
      return;
    }
  } else if (!memory) {
    const opened = await runDuckDb(path, ["-c", "SELECT 1"], true);
    // A file another program is writing to is still a database worth saving
    if (opened.code !== 0 && !/lock/i.test(opened.stderr)) {
      editor.setStatus(`PG/DuckDB Adapter: ${databaseReason(opened.stderr)}`);
      return;
    }
  }

  const connections = readConnections();
  const index = connections.findIndex((c) =>
    replacing !== undefined ? c.name === replacing : isDuckDb(c) && c.path === path
  );
  const previous = index >= 0 ? connections[index] : null;
  const taken = (name: string) => connections.some((c, i) => i !== index && c.name === name);
  const custom = previous && previous.name !== fileName(previous.path || "") ? previous.name : "";
  const profile: ConnectionProfile = {
    name: custom || (taken(fileName(path)) ? path : fileName(path)),
    type: "duckdb",
    path,
  };
  const folder = previous?.folder ?? newConnectionFolder;
  if (folder) profile.folder = folder;
  if (previous) connections[index] = profile;
  else connections.push(profile);
  writeConnections(connections);
  if (previous) renameInProjects(previous.name, profile);
  await useConnection(profile);
}

/** Keep projects pointing at a connection whose name or database was edited. */
function renameInProjects(oldName: string, profile: ConnectionProfile): void {
  const choices = projectChoices();
  for (const folder of Object.keys(choices)) {
    if (choices[folder].connection === oldName) {
      choices[folder] = { connection: profile.name, database: profileDatabase(profile) };
    }
  }
  editor.setGlobalState(PROJECTS_STATE, choices);
}

/** Ask for connection settings: for a new connection, or to change `edited`. */
function startConnectionSetupWizard(onComplete?: () => Promise<void>, edited?: ConnectionProfile): void {
  pendingPostSetupAction = onComplete || null;
  editedConnection = edited?.name || null;
  newConnectionFolder = edited?.folder;
  const defaults = edited ?? activeProfile;
  setupDraft.host = defaults.host || "localhost";
  setupDraft.port = defaults.port || 5432;
  setupDraft.user = defaults.user || "postgres";
  setupDraft.database = defaults.database || "postgres";

  editor.startPrompt(
    `PostgreSQL Setup (1/5) Host [Enter = ${setupDraft.host}]:`,
    "pg_duckdb_setup_step_host"
  );
}

/** Add or update the connection in the saved list, under a name no other one has. */
function saveConnection(draft: ConnectionProfile): ConnectionProfile {
  const connections = readConnections();
  const autoName = (c: ConnectionProfile) => `${c.database}@${c.host}`;
  const same = (c: ConnectionProfile) =>
    editedConnection !== null
      ? c.name === editedConnection
      : !c.url &&
        c.host === draft.host &&
        c.port === draft.port &&
        c.user === draft.user &&
        c.database === draft.database;
  const index = connections.findIndex(same);
  const previous = index >= 0 ? connections[index] : null;
  const others = connections.filter((_, i) => i !== index);

  let name = previous && previous.name !== autoName(previous) ? previous.name : autoName(draft);
  if (others.some((c) => c.name === name)) {
    name = `${draft.user}@${draft.host}:${draft.port}/${draft.database}`;
  }
  const saved: ConnectionProfile = { ...draft, name };
  const folder = previous?.folder ?? newConnectionFolder;
  if (folder) saved.folder = folder;

  if (editedConnection !== null && previous) connections[index] = saved;
  writeConnections(editedConnection !== null && previous ? connections : [saved, ...others]);
  return saved;
}

registerHandler("pg_duckdb_setup_step_host", (args: { input: string }) => {
  const val = (args.input || "").trim();
  if (val) setupDraft.host = val;
  editor.startPrompt(
    `PostgreSQL Setup (2/5) Port [Enter = ${setupDraft.port}]:`,
    "pg_duckdb_setup_step_port"
  );
});

registerHandler("pg_duckdb_setup_step_port", (args: { input: string }) => {
  const val = (args.input || "").trim();
  if (val && !Number.isNaN(Number(val))) {
    setupDraft.port = Number(val);
  }
  editor.startPrompt(
    `PostgreSQL Setup (3/5) Username [Enter = ${setupDraft.user}]:`,
    "pg_duckdb_setup_step_user"
  );
});

registerHandler("pg_duckdb_setup_step_user", (args: { input: string }) => {
  const val = (args.input || "").trim();
  if (val) setupDraft.user = val;
  editor.startPrompt(
    `PostgreSQL Setup (4/5) Database name [Enter = ${setupDraft.database}]:`,
    "pg_duckdb_setup_step_db"
  );
});

registerHandler("pg_duckdb_setup_step_db", (args: { input: string }) => {
  const val = (args.input || "").trim();
  if (val) setupDraft.database = val;
  editor.startPrompt(
    "PostgreSQL Setup (5/5) Password [saved to ~/.pgpass, Enter to skip]:",
    "pg_duckdb_setup_step_password"
  );
});

registerHandler("pg_duckdb_setup_step_password", async (args: { input: string }) => {
  const password = (args.input || "").trim();
  const draft: ConnectionProfile = {
    name: "",
    host: setupDraft.host,
    port: setupDraft.port,
    user: setupDraft.user,
    database: setupDraft.database,
  };

  try {
    const edited = editedConnection;
    const wasActive = edited === (activeProfile.connection ?? activeProfile.name);
    const profile = saveConnection(draft);
    if (edited !== null) renameInProjects(edited, profile);

    if (password.length > 0) {
      const home = editor.getEnv("HOME") || "";
      if (home) {
        const pgpassPath = `${home}/.pgpass`;
        const escapedPass = password.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
        // "*": a user's password is the same for every database on the server
        const server = `${profile.host}:${profile.port}`;
        const entry = `${server}:*:${profile.user}:${escapedPass}`;
        let lines: string[] = [];
        if (editor.fileExists(pgpassPath)) {
          const current = editor.readFile(pgpassPath);
          if (current === null) throw new Error(`could not read ${pgpassPath}`);
          lines = current
            .split("\n")
            .filter(
              (l: string) =>
                l.trim().length > 0 &&
                !l.startsWith(`${server}:*:${profile.user}:`) &&
                !l.startsWith(`${server}:${profile.database}:${profile.user}:`)
            );
        }
        lines.push(entry);
        if (!editor.replaceFile(pgpassPath, `${lines.join("\n")}\n`)) {
          throw new Error(`could not write ${pgpassPath}`);
        }
        await runProcess("chmod", ["600", pgpassPath], editor.getCwd());
      }
    }

    if (edited === null || wasActive) {
      await useConnection(profile);
    } else {
      refreshExplorer(); // Changing a connection that isn't in use leaves the active one alone
      editor.setStatus(`PG/DuckDB Adapter: Saved connection "${profile.name}".`);
    }
  } catch (err) {
    editor.setStatus(`PG Setup error: ${String(err)}`);
  }
});

/** Run `action` on this project's database, asking which one that is if it isn't known yet. */
async function ensureConfiguredThen(action: () => Promise<void>): Promise<void> {
  loadActiveProfile();

  if (!hasConfiguredProfile) {
    chooseConnection({ onComplete: action });
    return;
  }

  await action();
}

// --- SQL Syntax Highlighter (Colors + Bold Key Functions) ---

function isSqlBuffer(bufferId: number): boolean {
  try {
    const info = editor.getBufferInfo(bufferId);
    const path = (info?.path || "").toLowerCase();
    const lang = (info?.language || "").toLowerCase();
    return (
      path.endsWith(".sql") ||
      path.endsWith(".pgsql") ||
      lang === "sql" ||
      lang === "postgres" ||
      lang === "postgresql"
    );
  } catch {
    return false;
  }
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // The second half of a character already counted, for callers that go one unit at a time
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

async function highlightSqlBuffer(bufferId: number): Promise<void> {
  if (!syntaxHighlightEnabled) {
    editor.clearNamespace(bufferId, HL_NAMESPACE);
    return;
  }
  if (!isSqlBuffer(bufferId)) return;

  const len = editor.getBufferLength(bufferId);
  if (len <= 0 || len > 500_000) return;

  const text = await editor.getBufferText(bufferId, 0, len);
  editor.clearNamespace(bufferId, HL_NAMESPACE);
  const { keywordWords, typeWords, functionNames } = activeDialect();

  let i = 0;
  let bytePos = 0;
  const n = text.length;

  const emitOverlay = (startByte: number, endByte: number, style: HighlightStyle) => {
    if (endByte <= startByte) return;
    editor.addOverlay(bufferId, HL_NAMESPACE, startByte, endByte, { ...style });
  };

  while (i < n) {
    const ch = text[i];
    const next = i + 1 < n ? text[i + 1] : "";

    if (ch === "-" && next === "-") {
      const startByte = bytePos;
      while (i < n && text[i] !== "\n") {
        bytePos += utf8ByteLength(text[i]);
        i++;
      }
      emitOverlay(startByte, bytePos, STYLE_COMMENT);
      continue;
    }

    if (ch === "/" && next === "*") {
      const startByte = bytePos;
      bytePos += 2;
      i += 2;
      while (i < n) {
        if (text[i] === "*" && i + 1 < n && text[i + 1] === "/") {
          bytePos += 2;
          i += 2;
          break;
        }
        bytePos += utf8ByteLength(text[i]);
        i++;
      }
      emitOverlay(startByte, bytePos, STYLE_COMMENT);
      continue;
    }

    // A quoted name, such as "order", is not a keyword. Fresh gives it its own color
    if (ch === '"') {
      const end = text.indexOf('"', i + 1);
      const name = text.slice(i, end < 0 ? n : end + 1);
      bytePos += utf8ByteLength(name);
      i += name.length;
      continue;
    }

    if (ch === "'") {
      const startByte = bytePos;
      bytePos += 1;
      i += 1;
      while (i < n) {
        if (text[i] === "'") {
          bytePos += 1;
          i += 1;
          if (i < n && text[i] === "'") {
            bytePos += 1;
            i += 1;
            continue;
          }
          break;
        }
        bytePos += utf8ByteLength(text[i]);
        i++;
      }
      emitOverlay(startByte, bytePos, STYLE_STRING);
      continue;
    }

    if (ch === ":" && next === ":") {
      bytePos += 2;
      i += 2;
      if (i < n && /[a-zA-Z_]/.test(text[i])) {
        const startByte = bytePos;
        let word = "";
        while (i < n && /[a-zA-Z0-9_]/.test(text[i])) {
          word += text[i];
          bytePos += 1;
          i += 1;
        }
        if (typeWords.has(word.toUpperCase())) {
          emitOverlay(startByte, bytePos, STYLE_TYPE);
        }
      }
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      const startByte = bytePos;
      let word = "";
      while (i < n && /[a-zA-Z0-9_]/.test(text[i])) {
        word += text[i];
        bytePos += 1;
        i += 1;
      }
      const endByte = bytePos;
      const upper = word.toUpperCase();

      let lookahead = i;
      while (lookahead < n && (text[lookahead] === " " || text[lookahead] === "\t")) {
        lookahead++;
      }
      const followedByParen = lookahead < n && text[lookahead] === "(";

      if (functionNames.has(upper) && (followedByParen || upper === "CURRENT_TIMESTAMP")) {
        emitOverlay(startByte, endByte, STYLE_FUNCTION);
      } else if (keywordWords.has(upper)) {
        emitOverlay(startByte, endByte, STYLE_KEYWORD);
      } else if (typeWords.has(upper)) {
        emitOverlay(startByte, endByte, STYLE_TYPE);
      }
      continue;
    }

    bytePos += utf8ByteLength(ch);
    i += 1;
  }
}

// --- Process & Schema Helpers ---

function getConnArgs(profile: ConnectionProfile): string[] {
  // -w: never ask for a password, which would hang on the editor's terminal
  const args = ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-P", "pager=off"];
  if (profile.url) {
    args.push(profile.url);
  } else {
    if (profile.host) args.push("-h", profile.host);
    if (profile.port) args.push("-p", String(profile.port));
    if (profile.user) args.push("-U", profile.user);
    if (profile.database) args.push("-d", profile.database);
  }
  return args;
}

async function runProcess(cmd: string, args: string[], cwd: string): Promise<any> {
  if (typeof (editor as any).runOnTarget === "function") {
    return await (editor as any).runOnTarget(cmd, args, cwd);
  }
  return await (editor as any).spawnProcess(cmd, args, cwd);
}

// --- Running SQL on PostgreSQL or DuckDB ---

interface SqlResult {
  code: number;
  stdout: string;
  stderr: string;
}

// Returned rather than thrown: Fresh treats an async function that throws before its first
// await as an unhandled rejection, which stops the plugin.
const failure = (reason: string): SqlResult => ({ code: 1, stdout: "", stderr: reason });

let duckDbCommand: string | null = null;

/** The duckdb command: on PATH, or where DuckDB's installer puts it. */
function findDuckDb(): string | null {
  if (duckDbCommand && editor.fileExists(duckDbCommand)) return duckDbCommand;
  const installed = `${editor.getEnv("HOME")}/.duckdb/cli`;
  const versions: string[] = editor.fileExists(installed)
    ? editor.readDir(installed).map((entry: any) => entry.name as string)
    : [];
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const candidates = [
    ...(editor.getEnv("PATH") || "").split(":").filter(Boolean),
    `${installed}/latest`,
    ...versions.map((version) => `${installed}/${version}`),
  ].map((folder) => `${folder}/duckdb`);
  duckDbCommand = candidates.find((path) => editor.fileExists(path)) ?? null;
  return duckDbCommand;
}

// DuckDB lets one process write to a file, and only while no other has it open.
// Running our commands on a file one at a time keeps them from locking each other out.
const duckDbQueues = new Map<string, Promise<unknown>>();

async function runDuckDb(path: string, args: string[], readOnly: boolean): Promise<SqlResult> {
  const command = findDuckDb();
  if (!command) return failure("The duckdb command was not found. Get it from https://duckdb.org/install");
  const memory = path === ":memory:";
  const run = async (): Promise<SqlResult> => {
    const res = await runProcess(
      command,
      // -init /dev/null: ~/.duckdbrc could change the output that is parsed here
      ["-init", "/dev/null", "-batch", "-bail", ...(readOnly && !memory ? ["-readonly"] : []), path, ...args],
      editor.getCwd()
    );
    // DuckDB 2 ends each error with a hint about its -agent option
    const stderr = (res.stderr || "").replace(/^hint: -agent .*\n?/m, "");
    return { code: res.code ?? res.exit_code ?? 0, stdout: res.stdout || "", stderr };
  };
  const previous = duckDbQueues.get(path) ?? Promise.resolve();
  const result = previous.then(run, run);
  duckDbQueues.set(path, result);
  return result;
}

const WRITE_KEYWORDS =
  /\b(insert|update|delete|create|drop|alter|copy|attach|detach|merge|truncate|install|load|pragma|set|reset|call|import|export|vacuum|checkpoint|analyze|begin|commit|rollback|abort|use|nextval|setval|comment|execute|prepare|into|do|grant|revoke|refresh|reindex|cluster|lock|notify|listen|unlisten|discard|reassign)\b/i;

/** Whether `sql` only reads. When in doubt, such as for a write keyword in a string, the answer is no. */
function isReadOnlySql(sql: string): boolean {
  // Escapes, dollar quotes, and nested comments make it unclear where a comment
  // starts or ends, so there the comments are searched for keywords too.
  const unclear = /\\|\$\w*\$|\/\*(?:(?!\*\/)[\s\S])*\/\*/.test(sql);
  const code = unclear
    ? sql
    : sql.replace(/('[^']*'|"[^"]*")|--[^\r\n]*|\/\*[\s\S]*?\*\//g, (_, quoted) => quoted ?? " ");
  return !WRITE_KEYWORDS.test(code);
}

/**
 * Run `sql` with its output in `format`. With `readOnly`, the database refuses to
 * write. With `quiet`, only rows are printed, not lines such as "INSERT 0 1".
 */
async function runSql(
  profile: ConnectionProfile,
  sql: string,
  format: OutputFormat,
  { readOnly = false, quiet = false } = {}
): Promise<SqlResult> {
  if (!isDuckDb(profile)) {
    const args = buildFormattedPsqlArgs(profile, sql, format);
    if (readOnly) {
      const query = args.splice(-2); // -c and the SQL
      args.push("-c", "BEGIN READ ONLY", ...query, "-c", "ROLLBACK");
    }
    if (readOnly || quiet) args.unshift("-q");
    const res = await runProcess("psql", args, editor.getCwd());
    return { code: res.code ?? res.exit_code ?? 0, stdout: res.stdout || "", stderr: res.stderr || "" };
  }
  const path = absolutePath(profile.path || "");
  if (path !== ":memory:" && !editor.fileExists(path)) {
    return failure(`${path} does not exist`); // DuckDB would create it
  }
  const mode: Record<OutputFormat, string[]> = {
    unicode: ["-box", "-nullvalue", "∅", "-c", sql],
    expanded: ["-line", "-nullvalue", "∅", "-c", sql],
    csv: ["-csv", "-nullvalue", "", "-c", sql],
    json: ["-json", "-c", sql],
  };
  const { before, last } = splitLastStatement(sql);
  if (format === "json" && /^(select|with|values|table|from)\b/i.test(last)) {
    // Unlike -json, this keeps lists and structs as JSON rather than text
    mode.json = [
      "-list",
      "-noheader",
      "-c",
      `${before}SELECT COALESCE(json_pretty(to_json(list(t))), '[]') FROM (${last}\n) AS t;`,
    ];
  }
  return runDuckDb(path, mode[format], readOnly || isReadOnlySql(sql));
}

/** The reason in an error message of psql or duckdb, short enough for the sidebar. */
function databaseReason(text: string): string {
  const lock = /Conflicting lock is held in (\S+)(?: \(PID (\d+)\))?/.exec(text);
  if (lock) return `In use by ${fileName(lock[1])}${lock[2] ? ` (PID ${lock[2]})` : ""}`;
  return text
    .trim()
    .split("\n")[0]
    .replace(/^(psql: )?(error: )?(connection to .*? failed: )?((FATAL|ERROR): +)?/i, "")
    .replace(/^unable to open database ".*?": /, "")
    .replace(/^IO Error: /, "");
}

/** The rows of a query as objects. Throws with the database's reason. */
async function queryRows(profile: ConnectionProfile, sql: string): Promise<any[]> {
  let result: SqlResult;
  if (isDuckDb(profile)) {
    const path = absolutePath(profile.path || "");
    result = await runDuckDb(path, ["-json", "-c", sql], true);
  } else {
    const wrapped = `SELECT COALESCE(json_agg(q), '[]') FROM (${sql}) q`;
    const args = [...getConnArgs(profile), "-t", "-A", "-c", wrapped];
    const res = await runProcess("psql", args, editor.getCwd());
    result = { code: res.code ?? res.exit_code ?? 0, stdout: res.stdout || "", stderr: res.stderr || "" };
  }
  if (result.code !== 0) throw new Error(databaseReason(result.stderr) || "the query failed");
  return JSON.parse(result.stdout.trim() || "[]"); // DuckDB prints nothing for no rows
}

async function refreshSchemaCache(announce = false): Promise<void> {
  if (!hasConfiguredProfile) return;
  if (isRefreshingSchema) {
    schemaRefreshQueued = true; // The database may have changed since that one started
    return;
  }
  isRefreshingSchema = true;
  const profile = activeProfile;
  const database = databaseKey(profile);
  if (cachedDatabase !== database) {
    cachedTables = []; // Another database's tables would be wrong suggestions
    cachedColumns = [];
    cachedDatabase = database;
  }

  try {
    const columns = await queryRows(
      profile,
      `SELECT table_schema AS "schema", table_name AS "table", column_name AS "column",
         data_type AS "dataType"
       FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name, ordinal_position`
    );
    const tables = new Map<string, { schema: string; table: string; kind: string }>();
    for (const { schema, table } of columns) {
      tables.set(`${schema}.${table}`, { schema, table, kind: "relation" });
    }
    cachedColumns = columns;
    cachedTables = Array.from(tables.values());
    catalog = { database, ...(await (isDuckDb(profile) ? loadDuckDbCatalog(profile) : loadPgCatalog(profile))) };
    highlightSafely(editor.getActiveBufferId());

    if (announce) {
      editor.setStatus(
        `PG IntelliSense: Indexed ${cachedTables.length} tables & ${cachedColumns.length} columns (${profile.name})`
      );
    }
  } catch {
    // Keep silent if DB is unreachable during background refresh
  } finally {
    isRefreshingSchema = false;
  }
  if (schemaRefreshQueued) {
    schemaRefreshQueued = false;
    await refreshSchemaCache(announce);
  }
}

function catalogFunction(row: { name: string; parameters: string | null; doc: string }): SqlFunction {
  return { name: row.name, signature: `${row.name}(${row.parameters ?? ""})`, doc: row.doc };
}

async function loadPgCatalog(profile: ConnectionProfile): Promise<Omit<SqlCatalog, "database">> {
  // Leaves out what SQL can't call or shouldn't: triggers, the insides of operators and types
  const functions = await queryRows(
    profile,
    `SELECT DISTINCT ON (p.proname) p.proname AS name,
       pg_get_function_arguments(p.oid) AS parameters,
       COALESCE(obj_description(p.oid, 'pg_proc'), 'Function in ' || p.pronamespace::regnamespace) AS doc
     FROM pg_proc p
     WHERE pg_function_is_visible(p.oid) AND p.prokind <> 'p' AND p.proname ~ '^[a-z][a-z0-9_]*$'
       AND NOT EXISTS (
         SELECT 1 FROM unnest(p.proargtypes || p.prorettype) AS t(type)
         JOIN pg_type ON pg_type.oid = t.type
         WHERE typname IN ('internal', 'cstring', 'trigger', 'event_trigger') OR typname LIKE '%_handler')
       AND COALESCE(obj_description(p.oid, 'pg_proc'), '') !~ '^(implementation of|I/O|internal)'
     ORDER BY p.proname, p.pronargs`
  );
  const types = await queryRows(
    profile,
    `SELECT t.typname AS name
     FROM pg_type t LEFT JOIN pg_class c ON c.oid = t.typrelid
     WHERE pg_type_is_visible(t.oid) AND t.typname ~ '^[a-z][a-z0-9_]*$'
       AND t.typname !~ '^pg_' AND t.typcategory NOT IN ('A', 'P', 'Z')
       AND (t.typtype <> 'c' OR c.relkind = 'c')
     ORDER BY t.typname`
  );
  return { functions: functions.map(catalogFunction), types: types.map((row) => row.name) };
}

async function loadDuckDbCatalog(profile: ConnectionProfile): Promise<Omit<SqlCatalog, "database">> {
  const functions = await queryRows(
    profile,
    `SELECT DISTINCT ON (function_name) function_name AS name,
       array_to_string(parameters[1:4], ', ') || CASE WHEN len(parameters) > 4 THEN ', ...' ELSE '' END AS parameters,
       COALESCE(description, 'DuckDB function') AS doc
     FROM duckdb_functions()
     WHERE regexp_full_match(function_name, '[a-z][a-z0-9_]*')
     ORDER BY function_name, description NULLS LAST`
  );
  // The excluded names are listed, but no column can have them as its whole type
  const types = await queryRows(
    profile,
    `SELECT DISTINCT type_name AS name FROM duckdb_types()
     WHERE regexp_full_match(type_name, '[a-z][a-z0-9_]*')
       AND type_name NOT IN ('null', 'type', 'with', 'zone', 'list', 'array', 'tuple')
     ORDER BY type_name`
  );
  return { functions: functions.map(catalogFunction), types: types.map((row) => row.name) };
}

// --- IntelliSense / Completion Provider ---

async function getSqlTokenBeforeCursor(
  bufferId: number,
  byteOffset: number
): Promise<{ qualifier: string | null; prefix: string }> {
  const windowStart = Math.max(0, byteOffset - 120);
  const slice = await editor.getBufferText(bufferId, windowStart, byteOffset);
  const match = slice.match(/([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]*)$/);
  if (match) {
    return { qualifier: match[1].toLowerCase(), prefix: match[2].toLowerCase() };
  }
  const wordMatch = slice.match(/([a-zA-Z0-9_]+)$/);
  return {
    qualifier: null,
    prefix: wordMatch ? wordMatch[1].toLowerCase() : "",
  };
}

function buildSqlCompletions(qualifier: string | null, prefix: string): CompletionItem[] {
  const items: CompletionItem[] = [];
  const seen = new Set<string>();

  if (qualifier !== null) {
    for (const col of cachedColumns) {
      if (col.table.toLowerCase() === qualifier && col.column.toLowerCase().startsWith(prefix)) {
        const key = `col:${col.table}.${col.column}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push({
            label: col.column,
            kind: "Field",
            detail: `${col.table}.${col.column} (${col.dataType})`,
            insert_text: col.column,
          });
        }
      }
    }

    for (const tbl of cachedTables) {
      if (tbl.schema.toLowerCase() === qualifier && tbl.table.toLowerCase().startsWith(prefix)) {
        const key = `tbl:${tbl.schema}.${tbl.table}`;
        if (!seen.has(key)) {
          seen.add(key);
          items.push({
            label: tbl.table,
            kind: "Class",
            detail: `Table (${tbl.schema})`,
            insert_text: tbl.table,
          });
        }
      }
    }

    return items.slice(0, 60);
  }

  for (const tbl of cachedTables) {
    if (!prefix || tbl.table.toLowerCase().startsWith(prefix)) {
      const key = `tbl:${tbl.table}`;
      if (!seen.has(key)) {
        seen.add(key);
        items.push({
          label: tbl.table,
          kind: "Class",
          detail: `Table (${tbl.schema})`,
          insert_text: tbl.table,
        });
      }
    }
  }

  for (const col of cachedColumns) {
    if (!prefix || col.column.toLowerCase().startsWith(prefix)) {
      const key = `col:${col.column}`;
      if (!seen.has(key)) {
        seen.add(key);
        items.push({
          label: col.column,
          kind: "Field",
          detail: `Column · ${col.table} (${col.dataType})`,
          insert_text: col.column,
        });
      }
    }
  }

  const { functions, catalogFunctions, types, keywords } = activeDialect();
  const matches = (name: string) => !prefix || name.toLowerCase().startsWith(prefix);
  const addFunctions = (list: SqlFunction[]) => {
    for (const fn of list.filter((item) => matches(item.name))) {
      items.push({
        label: fn.signature,
        kind: "Function",
        detail: fn.doc,
        // CURRENT_TIMESTAMP is written without parentheses
        insert_text: fn.signature === fn.name ? fn.name : `${fn.name}(`,
        documentation: `${fn.signature}\n\n${fn.doc}`,
      });
    }
  };
  addFunctions(functions);
  for (const type of types.filter(matches)) {
    items.push({ label: type, kind: "Type", detail: "Data type", insert_text: type });
  }
  for (const kw of keywords.filter(matches)) {
    items.push({ label: kw, kind: "Keyword", detail: "Keyword", insert_text: kw });
  }
  addFunctions(catalogFunctions); // Last: there can be hundreds

  return items.slice(0, 60);
}

// Fresh has no completion-popup API for plugins, so completions are offered as
// a suggestion list in a prompt, opened by the "PG: Complete SQL" command.
let completionTarget: {
  bufferId: number;
  start: number;
  end: number;
  qualifier: string | null;
  prefix: string;
} | null = null;

function showSqlSuggestions(qualifier: string | null, prefix: string): void {
  editor.setPromptSuggestions(
    buildSqlCompletions(qualifier, prefix).map((item) => ({
      id: `${item.kind}:${item.label}`,
      text: item.label,
      description: item.detail,
      value: item.insert_text ?? item.label,
    }))
  );
}

registerHandler("pg_duckdb_complete", async () => {
  try {
    const bufferId = editor.getActiveBufferId();
    const cursor = editor.getPrimaryCursor();
    if (!cursor || !isSqlBuffer(bufferId)) {
      editor.setStatus("PG/DuckDB Adapter: Open a .sql file to complete SQL.");
      return;
    }
    const end = cursor.position;
    const { qualifier, prefix } = await getSqlTokenBeforeCursor(bufferId, end);
    completionTarget = { bufferId, start: end - prefix.length, end, qualifier, prefix };
    editor.startPrompt(`Complete SQL [${prefix}]: `, "pg_duckdb_complete_pick");
    showSqlSuggestions(qualifier, prefix);
  } catch (err) {
    editor.setStatus(`PG completion error: ${String(err)}`);
  }
});

editor.on("prompt_changed", (args: { prompt_type: string; input: string }) => {
  if (args.prompt_type !== "pg_duckdb_complete_pick" || !completionTarget) return;
  const typed = args.input.trim().toLowerCase();
  showSqlSuggestions(completionTarget.qualifier, typed || completionTarget.prefix);
});

registerHandler("pg_duckdb_complete_pick", async (args: { input: string }) => {
  const target = completionTarget;
  completionTarget = null;
  if (!target || !args.input) return;
  await editor.replaceRange(target.bufferId, target.start, target.end, args.input);
});

// --- Query Formatting, Execution & Export ---

/** `sql` without leading comments, or a final semicolon and any comments after it. */
function bareQuery(sql: string): string {
  return sql
    .replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "")
    .replace(/;[\s;]*(?:--[^'\n]*\s*)*$/, "")
    .trim();
}

/** The last statement of `sql`, without comments around it, and everything before it. */
function splitLastStatement(sql: string): { before: string; last: string } {
  // Semicolons inside strings, quoted names, dollar quotes, and comments don't end a statement
  const tokens =
    /\be'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*'|"[^"]*"|\$(\w*)\$[\s\S]*?\$\1\$|--[^\n]*|\/\*[\s\S]*?\*\/|;/gi;
  const ends = [0];
  for (const match of sql.matchAll(tokens)) {
    if (match[0] === ";") ends.push(match.index! + 1);
  }
  let end = sql.length;
  for (const start of ends.reverse()) {
    const last = bareQuery(sql.slice(start, end));
    if (last && last !== ";") return { before: sql.slice(0, start), last };
    end = start;
  }
  return { before: "", last: "" };
}

function wrapSqlAsJson(sql: string): string {
  const { before, last } = splitLastStatement(sql);
  if (/^(select|with|values|table)\b/i.test(last)) {
    return `${before}SELECT COALESCE(jsonb_pretty(jsonb_agg(row_to_json(t))), '[]') FROM (${last}\n) AS t;`;
  }
  return sql;
}

function buildFormattedPsqlArgs(profile: ConnectionProfile, sql: string, format: OutputFormat): string[] {
  const args = getConnArgs(profile);
  switch (format) {
    case "unicode":
      args.push("-P", "linestyle=unicode", "-P", "border=2", "-P", "null=∅", "-c", sql);
      break;
    case "expanded":
      args.push("-x", "-P", "linestyle=unicode", "-P", "null=∅", "-c", sql);
      break;
    case "csv":
      args.push("--csv", "-c", sql);
      break;
    case "json":
      args.push("-t", "-A", "-c", wrapSqlAsJson(sql));
      break;
  }
  return args;
}

async function showResultsInSplit(title: string, body: string): Promise<void> {
  const timestamp = new Date().toISOString().replace("T", " ").slice(0, 19);
  const header = `-- [${timestamp}] ${title} | DB: ${activeProfile.name} | Format: ${currentFormat.toUpperCase()}\n\n`;
  const lines = (header + body).split("\n").map((text) => ({ text: `${text}\n` }));

  if (resultsBufferId !== null) {
    try {
      editor.setVirtualBufferContent(resultsBufferId, lines);
      if (resultsSplitId !== null) {
        // Another file may have been opened over the results in this pane
        editor.setSplitBuffer(resultsSplitId, resultsBufferId);
        editor.focusSplit(resultsSplitId);
      }
      return;
    } catch {
      resultsBufferId = null;
      resultsSplitId = null;
    }
  }

  const created = await editor.createVirtualBufferInSplit({
    name: "*pg-results*",
    mode: "pg-results-mode",
    readOnly: true,
    entries: lines,
    ratio: 0.45,
    direction: "horizontal",
    panelId: "pg-duckdb-adapter-results",
    showLineNumbers: false,
    showCursors: true,
    editingDisabled: true,
  });

  resultsBufferId = created.bufferId;
  resultsSplitId = created.splitId;
}

// --- Markdown Results ---

const RESULTS_DIR = "pg-results";

function fenced(lang: string, text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) || []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

// Escapes only what would change how a value reads, since Fresh's rendered view
// shows the escapes. It also splits cells at "\\|", hence the entity for a pipe.
function escapeTableCell(value: string): string {
  let text = value.replace(/\\(?=[!-/:-@[-`{-~])/g, "\\\\").replace(/[<`]/g, "\\$&");
  if ((text.match(/\*/g) || []).length > 1) text = text.replace(/\*/g, "\\*");
  return text.replace(/\|/g, "&#124;");
}

/** One psql unicode table (its lines from ┌ to └) as an aligned Markdown table. */
function psqlTableToMarkdown(block: string[]): string {
  const rows: string[][] = [];
  let continues = false;
  for (const line of block) {
    if (!line.startsWith("│")) continue;
    const raw = line.slice(1, line.lastIndexOf("│")).split("│");
    const cells = raw.map((cell) =>
      escapeTableCell(cell.replace(/↵$/, "").trim())
    );
    if (continues) {
      // psql ends a cell with ↵ when its value goes on in the next line
      const row = rows[rows.length - 1];
      cells.forEach((cell, i) => {
        if (cell && i < row.length) row[i] += `<br>${cell}`;
      });
    } else {
      rows.push(cells);
    }
    continues = raw.some((cell) => cell.endsWith("↵"));
  }

  const header = rows[0] || [];
  if (header.length === 0 || rows.some((row) => row.length !== header.length)) {
    return fenced("text", block.join("\n")); // A value contains the │ border itself
  }
  const widths = header.map((_, i) =>
    rows.reduce((width, row) => Math.max(width, [...row[i]].length), 3)
  );
  const format = (row: string[]) =>
    `| ${row.map((cell, i) => cell + " ".repeat(widths[i] - [...cell].length)).join(" | ")} |`;
  const divider = `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`;
  return [format(header), divider, ...rows.slice(1).map(format)].join("\n");
}

function outputToMarkdown(output: string, format: OutputFormat): string {
  if (format === "csv" || format === "json") return fenced(format, output);
  if (format === "expanded") return fenced("text", output);

  const parts: string[] = [];
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("┌")) {
      const start = i;
      while (i < lines.length - 1 && !lines[i].startsWith("└")) i++;
      parts.push(psqlTableToMarkdown(lines.slice(start, i + 1)));
    } else if (lines[i].trim()) {
      parts.push(lines[i].trim());
    }
  }
  return parts.join("\n\n");
}

function isBlankBuffer(bufferId: number): boolean {
  const info = editor.getBufferInfo(bufferId);
  return !!info && !info.path && !info.is_virtual && info.length === 0;
}

function isResultsBuffer(bufferId: number): boolean {
  if (bufferId === resultsBufferId) return true;
  const path = editor.getBufferInfo(bufferId)?.path || "";
  return path.startsWith(`${editor.getCwd()}/${RESULTS_DIR}/`);
}

/** A new file name with the local date and a daily counter, such as pg-results/2026-12-26-file-1.md. */
function numberedPath(folder: string, name: string, extension: string, now: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const prefix = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${name}-`;
  const dir = `${editor.getCwd()}/${folder}`;

  let next = 1;
  if (editor.fileExists(dir)) {
    for (const entry of editor.readDir(dir)) {
      if (!entry.name.startsWith(prefix) || !entry.name.endsWith(`.${extension}`)) continue;
      const counter = entry.name.slice(prefix.length, -extension.length - 1);
      if (/^\d+$/.test(counter)) next = Math.max(next, Number(counter) + 1);
    }
  }
  return `${dir}/${prefix}${next}.${extension}`;
}

/** Write a new numbered file. Returns its path, or null if it can't be written. */
function writeNumberedFile(
  folder: string,
  name: string,
  extension: string,
  content: string,
  now: Date
): string | null {
  for (;;) {
    const path = numberedPath(folder, name, extension, now);
    if (editor.writeFile(path, content)) return path;
    // writeFile never overwrites: if another run just took this number, use the next
    if (!editor.fileExists(path)) return null;
  }
}

/** Save the result as a Markdown file and open it, rendered, in the results pane. */
async function showResults(
  title: string,
  sql: string,
  output: string,
  failed: boolean
): Promise<void> {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
  // DuckDB draws query plans with the same characters as tables
  const isPlan = isDuckDb(activeProfile) && /^explain\b/i.test(bareQuery(sql));
  const connection = activeProfile.connection ?? activeProfile.name;
  const database = profileDatabase(activeProfile);
  const markdown = [
    `# ${title}${failed ? " (failed)" : ""}`,
    [`**Connection:** ${connection}`, ...(database ? [`**Database:** ${database}`] : []), `**Run at:** ${time}`].join(
      " · "
    ),
    "## Result",
    failed || isPlan ? fenced("text", output) : outputToMarkdown(output, currentFormat),
    "## Query",
    fenced("sql", sql),
  ].join("\n\n");

  const path = writeNumberedFile(RESULTS_DIR, "file", "md", `${markdown}\n`, now);
  if (path === null) {
    // For example a read-only project folder: show the plain panel instead
    await showResultsInSplit(failed ? `${title} [ERROR]` : title, output);
    return;
  }

  const pane = resultsSplitId;
  if (pane !== null && editor.listSplits().some((split: any) => split.splitId === pane)) {
    editor.focusSplit(pane);
    editor.openFileInSplit(pane, path);
  } else if (isBlankBuffer(editor.getActiveBufferId())) {
    // Nothing is open yet: use this pane, there is no query to keep in view
    resultsSplitId = editor.getActiveSplitId();
    editor.openFile(path);
  } else {
    const created = await editor.splitWindow({ direction: "horizontal", ratio: 0.45, file: path });
    resultsSplitId = created.splitId;
  }
  await editor.flush();
  await renderResultsFile(editor.getActiveBufferId());
}

// Rendered once each time they are opened, so that switching one to its source lasts
const renderedBuffers = new Set<number>();

/** Show a results file as formatted Markdown, however it was opened. */
async function renderResultsFile(bufferId: number): Promise<void> {
  if (renderedBuffers.has(bufferId) || bufferId !== editor.getActiveBufferId()) return;
  if (!isResultsBuffer(bufferId) || !/\.md$/i.test(editor.getBufferInfo(bufferId)?.path || "")) return;
  renderedBuffers.add(bufferId);
  try {
    await editor.runCommand("Markdown: Rendered Mode"); // Works on the active buffer
  } catch {
    // The command has another name when Fresh isn't in English. This is what it does.
    editor.setViewMode(bufferId, "compose");
    editor.setLineNumbersDefault(bufferId, false);
    editor.setLineWrap(bufferId, editor.getActiveSplitId(), true);
    editor.setLayoutHints(bufferId, null, {});
    editor.refreshLines(bufferId);
  }
}

// Hooks don't await this, and an unhandled rejection stops Fresh's plugin runtime.
function renderSafely(bufferId: number): void {
  renderResultsFile(bufferId).catch((err) => {
    editor.debug(`PG results rendering failed: ${String(err)}`);
  });
}

/** Show what a statement that starts with CREATE, ALTER, or DROP changed. */
function refreshAfterDdl(sql: string): void {
  if (!/^(create|alter|drop)\b/i.test(bareQuery(sql))) return;
  refreshSchemaCache(false);
  refreshExplorer();
}

async function executeSql(title: string, sql: string, readOnly = false): Promise<void> {
  const trimmed = sql.trim();
  if (!trimmed) {
    editor.setStatus("PG/DuckDB Adapter: No SQL query found to execute.");
    return;
  }

  lastExecutedSql = trimmed;
  lastExecutedTitle = title;
  editor.setStatus(`PG/DuckDB Adapter: Running (${activeProfile.name} [${currentFormat}])...`);

  try {
    const res = await runSql(activeProfile, trimmed, currentFormat, { readOnly });
    const code = res.code;

    if (code === 0) {
      // Leading spaces stay: DuckDB aligns the names in expanded output with them
      const out = (res.stdout || "").replace(/^\s*\n/, "").trimEnd() || "(Query succeeded with 0 rows returned)";
      await showResults(title, trimmed, out, false);
      editor.setStatus(`PG/DuckDB Adapter: Done [${currentFormat}] (${activeProfile.name})`);

      refreshAfterDdl(trimmed);
    } else {
      const errOut = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
      await showResults(title, trimmed, errOut || `The query failed with code ${code}`, true);
      editor.setStatus(`PG/DuckDB Adapter: Error (exit code ${code})`);
    }
  } catch (err) {
    await showResultsInSplit(`${title} [EXECUTION FAILED]`, String(err));
    editor.setStatus(`PG/DuckDB Adapter: Could not run the query: ${(err as Error).message ?? err}`);
  }
}

async function getQueryFromActiveBuffer(): Promise<{ sql: string; source: string }> {
  const bufferId = editor.getActiveBufferId();
  const cursor = editor.getPrimaryCursor();

  if (cursor && cursor.selection) {
    const start = Math.min(cursor.selection.start, cursor.selection.end);
    const end = Math.max(cursor.selection.start, cursor.selection.end);
    if (end > start) {
      const selected = await editor.getBufferText(bufferId, start, end);
      return { sql: selected, source: "Selected SQL" };
    }
  }

  // A results file is Markdown, not SQL to run
  if (isResultsBuffer(bufferId)) return { sql: "", source: "Results" };

  const len = editor.getBufferLength(bufferId);
  const fullText = await editor.getBufferText(bufferId, 0, len);
  return { sql: fullText, source: "Buffer SQL" };
}

async function exportQueryOutput(format: ExportFormat, targetPathInput: string): Promise<void> {
  let sqlToExport = lastExecutedSql;
  const activeId = editor.getActiveBufferId();

  if (!isResultsBuffer(activeId)) {
    const candidate = await getQueryFromActiveBuffer();
    if (candidate.sql.trim().length > 0) {
      sqlToExport = candidate.sql.trim();
    }
  }

  if (!sqlToExport) {
    editor.setStatus("PG/DuckDB Adapter: Run or select a SQL query first before exporting.");
    return;
  }

  const cwd = editor.getCwd();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const defaultFile = `${cwd}/pg_export_${stamp}.${format}`;
  let outPath = targetPathInput.trim() || defaultFile;
  if (!outPath.startsWith("/")) {
    outPath = `${cwd}/${outPath}`;
  }
  if (!outPath.toLowerCase().endsWith(`.${format}`)) {
    outPath += `.${format}`;
  }

  if (editor.fileExists(outPath)) {
    editor.setStatus(`PG Export: ${outPath} already exists, choose another name.`);
    return;
  }

  await saveQueryOutput(sqlToExport, format, outPath);
}

const EXPORT_NAMES: Record<ExportFormat, string> = { csv: "CSV", json: "JSON", xlsx: "Excel" };

/** Run `sql` and save the rows it returns as the new file `outPath`. */
async function saveQueryOutput(sql: string, format: ExportFormat, outPath: string): Promise<void> {
  editor.setStatus(`PG/DuckDB Adapter: Exporting to ${outPath}...`);
  try {
    const res = await runSql(activeProfile, sql, format === "json" ? "json" : "csv", { quiet: true });
    if (res.code !== 0) {
      editor.setStatus(`PG Export failed: ${databaseReason(res.stderr) || `exit code ${res.code}`}`);
      return;
    }
    refreshAfterDdl(sql);
    if (!res.stdout.trim()) {
      editor.setStatus("PG/DuckDB Adapter: The SQL ran but returned no rows, so no file was saved.");
      return;
    }

    if (format === "xlsx") {
      await writeExcelFile(res.stdout, outPath);
    } else {
      if (format === "json" && !isJson(res.stdout)) {
        editor.setStatus(
          "PG/DuckDB Adapter: The SQL ran, but no file was saved: for JSON, only the last statement may return rows, and it must be a query."
        );
        return;
      }
      const content = format === "json" ? `${res.stdout.trim()}\n` : res.stdout;
      if (!editor.writeFile(outPath, content)) throw new Error(`could not write ${outPath}`);
    }
    editor.setStatus(`PG/DuckDB Adapter: Saved ${EXPORT_NAMES[format]} -> ${outPath}`);
  } catch (err) {
    editor.setStatus(`PG Export error: ${(err as Error).message ?? err}`);
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

async function writeExcelFile(csv: string, outPath: string): Promise<void> {
  const tmpCsv = `/tmp/fresh_pg_duckdb_export_${Date.now()}.csv`;
  if (!editor.writeFile(tmpCsv, csv)) throw new Error(`could not write ${tmpCsv}`);

  const pyScript = [
    "import csv, os, sys",
    "csv_path, xlsx_path = sys.argv[1], sys.argv[2]",
    "try:",
    "    os.makedirs(os.path.dirname(xlsx_path), exist_ok=True)",
    "    try:",
    "        import openpyxl",
    "        wb = openpyxl.Workbook()",
    "        ws = wb.active",
    "        ws.title = 'QueryResult'",
    "        with open(csv_path, newline='', encoding='utf-8') as f:",
    "            for row in csv.reader(f):",
    "                ws.append(row)",
    "        wb.save(xlsx_path)",
    "    except ImportError:",
    "        import pandas as pd",
    "        pd.read_csv(csv_path).to_excel(xlsx_path, index=False)",
    "finally:",
    "    os.remove(csv_path)",
  ].join("\n");

  const res = await runProcess("python3", ["-c", pyScript, tmpCsv, outPath], editor.getCwd());
  if ((res.code ?? res.exit_code ?? 0) !== 0) {
    const reason = (res.stderr || "").trim().split("\n").pop() || "python3 could not be run";
    const missing = /No module named/.test(reason);
    throw new Error(missing ? "Excel export requires openpyxl or pandas for python3" : reason);
  }
}

// --- Database Navigator (sidebar tree below the file explorer) ---
//
// Connections > Databases > Schemas > Tables, Views, ... > Columns, Indexes, ...
// Every level is read from the server the first time it is opened.

const EXPLORER_PANEL_ID = 1;
const EXPLORER_MENU_ID = 2;
const EXPLORER_TREE_KEY = "pg-tree";
const EXPLORER_ROWS = 18;
const EXPLORER_CLOSED_STATE = "explorer_closed";
const QUERIES_DIR = "pg-queries";
const PREVIEW_ROWS = 100;
const DOUBLE_CLICK_MS = 500;

type NodeKind =
  | "root"
  | "connection-folder"
  | "connection"
  | "database"
  | "schema"
  | "folder"
  | "table" // any relation with columns: see relkind
  | "column"
  | "function"
  | "object"; // a leaf: index, constraint, sequence, role, ...

interface NavigatorNode {
  key: string;
  kind: NodeKind;
  name: string;
  note: string;
  ident: string; // quoted for SQL, schema-qualified where that applies
  definition: string; // what "Copy Definition" copies
  oid: string;
  scope: string; // DuckDB: the condition that selects this schema or table in its catalog
  relkind: string; // pg_class.relkind of a "table" node
  profile: ConnectionProfile | null; // connects to this node's database
  parent: NavigatorNode | null;
  load: (() => Promise<NavigatorNode[]>) | null; // null for a leaf
  children: NavigatorNode[] | null; // null until loaded
  loading: boolean;
  loadId: number; // only the latest load of a node counts
  error: string;
}

interface TableColumn {
  name: string;
  ident: string;
  type: string;
  notNull: boolean;
  hasDefault: boolean;
  generated: boolean;
  pk: boolean;
}

let explorerMounted = false;
const explorerExpanded = new Set<string>();
let explorerNodes = new Map<string, NavigatorNode>();
let explorerMenuTarget: NavigatorNode | null = null;
let connectionToDelete: string | null = null;
let explorerSelectedKey = "";
let lastExplorerToggle = { key: "", at: 0 };

function makeNode(
  parent: NavigatorNode | null,
  kind: NodeKind,
  name: string,
  extra: Partial<NavigatorNode> & { id?: string } = {}
): NavigatorNode {
  const { id, ...fields } = extra;
  const path = parent ? JSON.parse(parent.key) : [];
  return {
    key: JSON.stringify([...path, `${kind}:${id ?? name}`]),
    kind,
    name,
    note: "",
    ident: name,
    definition: "",
    oid: parent?.oid ?? "",
    scope: parent?.scope ?? "",
    relkind: "",
    profile: parent?.profile ?? null,
    parent,
    load: null,
    children: null,
    loading: false,
    loadId: 0,
    error: "",
    ...fields,
  };
}

function folderNode(
  parent: NavigatorNode,
  name: string,
  load: (folder: NavigatorNode) => Promise<NavigatorNode[]>
): NavigatorNode {
  const folder = makeNode(parent, "folder", name);
  folder.load = () => load(folder);
  return folder;
}

/** A folder whose entries are leaves: { name, id?, note?, ident?, definition? } rows. */
function objectFolder(parent: NavigatorNode, name: string, sql: string): NavigatorNode {
  return folderNode(parent, name, async (folder) =>
    (await queryRows(folder.profile!, sql)).map((row) =>
      makeNode(folder, "object", row.name, {
        id: row.id,
        note: row.note || "",
        ident: row.ident || row.name,
        definition: row.definition || "",
      })
    )
  );
}

// --- Navigator: What Each Level Contains ---

async function loadConnectionNodes(root: NavigatorNode): Promise<NavigatorNode[]> {
  const folders = new Map<string, ConnectionProfile[]>();
  const loose: ConnectionProfile[] = [];
  for (const profile of listConnections()) {
    if (!profile.folder) loose.push(profile);
    else folders.set(profile.folder, [...(folders.get(profile.folder) || []), profile]);
  }
  const connect = (parent: NavigatorNode, profile: ConnectionProfile) => {
    const note = isDuckDb(profile) ? "DuckDB" : "PostgreSQL";
    const node = makeNode(parent, "connection", profile.name, { profile, note });
    if (isDuckDb(profile)) {
      node.load = async () => duckDbFolders(node);
      return node;
    }
    node.load = async () => [
      folderNode(node, "Databases", loadDatabaseNodes),
      objectFolder(
        node,
        "Roles",
        `SELECT rolname AS name, quote_ident(rolname) AS ident,
           CASE WHEN rolsuper THEN 'superuser' WHEN NOT rolcanlogin THEN 'group' END AS note
         FROM pg_catalog.pg_roles WHERE rolname !~ '^pg_' ORDER BY rolname`
      ),
    ];
    return node;
  };
  return [
    ...Array.from(folders.keys())
      .sort()
      .map((name) => {
        const folder = makeNode(root, "connection-folder", name);
        folder.load = async () => folders.get(name)!.map((profile) => connect(folder, profile));
        return folder;
      }),
    ...loose.map((profile) => connect(root, profile)),
  ];
}

async function loadDatabaseNodes(folder: NavigatorNode): Promise<NavigatorNode[]> {
  const rows = await queryRows(
    folder.profile!,
    `SELECT datname AS name, quote_ident(datname) AS ident, datname = current_database() AS current
     FROM pg_catalog.pg_database
     WHERE datallowconn AND NOT datistemplate AND has_database_privilege(oid, 'CONNECT')
     ORDER BY datname`
  );
  return rows.map((row) => {
    const node = makeNode(folder, "database", row.name, {
      ident: row.ident,
      profile: row.current ? folder.profile : withDatabase(folder.profile!, row.name),
    });
    // A URL or an old entry may not name its database, so remember the server's answer
    if (row.current) node.profile = { ...folder.profile!, database: row.name };
    node.load = async () => [
      folderNode(node, "Schemas", loadSchemaNodes),
      objectFolder(
        node,
        "Extensions",
        `SELECT extname AS name, extversion AS note FROM pg_catalog.pg_extension ORDER BY extname`
      ),
    ];
    return node;
  });
}

async function loadSchemaNodes(folder: NavigatorNode): Promise<NavigatorNode[]> {
  const rows = await queryRows(
    folder.profile!,
    `SELECT oid::text AS oid, nspname AS name, quote_ident(nspname) AS ident
     FROM pg_catalog.pg_namespace
     WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
       AND has_schema_privilege(oid, 'USAGE')
     ORDER BY nspname`
  );
  return rows.map((row) => {
    const node = makeNode(folder, "schema", row.name, { ident: row.ident, oid: row.oid });
    const schema = Number(row.oid);
    node.load = async () => [
      relationFolder(node, "Tables", "'r', 'p'"),
      relationFolder(node, "Foreign Tables", "'f'"),
      relationFolder(node, "Views", "'v'"),
      relationFolder(node, "Materialized Views", "'m'"),
      folderNode(node, "Functions", async (functions) =>
        (
          await queryRows(
            functions.profile!,
            `SELECT p.oid::text AS oid, p.proname AS name,
               pg_get_function_identity_arguments(p.oid) AS arguments,
               COALESCE(pg_get_function_result(p.oid), 'procedure') AS note
             FROM pg_catalog.pg_proc p
             WHERE p.pronamespace = ${schema} AND p.prokind IN ('f', 'p')
             ORDER BY p.proname, 3`
          )
        ).map((fn) =>
          makeNode(functions, "function", `${fn.name}(${fn.arguments})`, {
            oid: fn.oid,
            note: fn.note,
          })
        )
      ),
      objectFolder(
        node,
        "Sequences",
        `SELECT c.relname AS name,
           quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS ident
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.oid = ${schema} AND c.relkind = 'S' ORDER BY c.relname`
      ),
      objectFolder(
        node,
        "Data Types",
        `SELECT t.typname AS name,
           quote_ident(n.nspname) || '.' || quote_ident(t.typname) AS ident,
           CASE t.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' ELSE 'composite' END AS note
         FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
         LEFT JOIN pg_catalog.pg_class c ON c.oid = t.typrelid
         WHERE n.oid = ${schema}
           AND (t.typtype IN ('e', 'd') OR (t.typtype = 'c' AND c.relkind = 'c'))
         ORDER BY t.typname`
      ),
    ];
    return node;
  });
}

function relationFolder(schema: NavigatorNode, name: string, kinds: string): NavigatorNode {
  return folderNode(schema, name, (folder) =>
    loadRelationNodes(
      folder,
      `c.relnamespace = ${Number(schema.oid)} AND c.relkind IN (${kinds}) AND NOT c.relispartition`
    )
  );
}

async function loadRelationNodes(folder: NavigatorNode, condition: string): Promise<NavigatorNode[]> {
  const rows = await queryRows(
    folder.profile!,
    `SELECT c.oid::text AS oid, c.relname AS name, c.relkind AS kind,
       quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS ident,
       CASE WHEN c.relkind = 'p' THEN 'partitioned'
            WHEN c.relkind IN ('r', 'm') THEN pg_size_pretty(pg_total_relation_size(c.oid)) END AS note
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE ${condition}
     ORDER BY c.relname`
  );
  return rows.map((row) => {
    const node = makeNode(folder, "table", row.name, {
      oid: row.oid,
      ident: row.ident,
      note: row.note || "",
      relkind: row.kind,
    });
    node.load = async () => tableFolders(node);
    return node;
  });
}

function columnFolder(table: NavigatorNode): NavigatorNode {
  return folderNode(table, "Columns", async (folder) =>
    (await loadTableColumns(folder)).map((column) =>
      makeNode(folder, "column", column.name, {
        ident: column.ident,
        note: column.type + (column.pk ? " PK" : "") + (column.notNull ? " not null" : ""),
      })
    )
  );
}

function tableFolders(table: NavigatorNode): NavigatorNode[] {
  const oid = Number(table.oid);
  const constraints = (name: string, types: string) =>
    objectFolder(
      table,
      name,
      `SELECT conname AS name, quote_ident(conname) AS ident,
         pg_get_constraintdef(oid) AS note, pg_get_constraintdef(oid) AS definition
       FROM pg_catalog.pg_constraint
       WHERE conrelid = ${oid} AND contype IN (${types}) ORDER BY conname`
    );
  const columns = columnFolder(table);
  const indexes = objectFolder(
    table,
    "Indexes",
    `SELECT c.relname AS name, quote_ident(c.relname) AS ident,
       regexp_replace(pg_get_indexdef(i.indexrelid), '^.*? USING ', '') AS note,
       pg_get_indexdef(i.indexrelid) AS definition
     FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = ${oid} ORDER BY c.relname`
  );
  const triggers = objectFolder(
    table,
    "Triggers",
    `SELECT tgname AS name, quote_ident(tgname) AS ident, pg_get_triggerdef(oid) AS definition
     FROM pg_catalog.pg_trigger
     WHERE tgrelid = ${oid} AND NOT tgisinternal ORDER BY tgname`
  );

  if (table.relkind === "v") return [columns, triggers];
  if (table.relkind === "m") return [columns, indexes];
  return [
    columns,
    constraints("Constraints", "'p', 'u', 'c', 'x'"),
    constraints("Foreign Keys", "'f'"),
    indexes,
    triggers,
    ...(table.relkind === "p"
      ? [
          folderNode(table, "Partitions", (folder) =>
            loadRelationNodes(
              folder,
              `c.oid IN (SELECT inhrelid FROM pg_catalog.pg_inherits WHERE inhparent = ${oid})`
            )
          ),
        ]
      : []),
  ];
}

function loadTableColumns(node: NavigatorNode): Promise<TableColumn[]> {
  if (isDuckDb(node.profile!)) return loadDuckDbColumns(node);
  return queryRows(
    node.profile!,
    `SELECT a.attname AS name,
       quote_ident(a.attname) AS ident,
       format_type(a.atttypid, a.atttypmod) AS type,
       a.attnotnull AS "notNull",
       a.atthasdef AS "hasDefault",
       (a.attidentity <> '' OR a.attgenerated <> '') AS generated,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_index i
         WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)
       ) AS pk
     FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = ${Number(node.oid)} AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`
  );
}

// --- Navigator: DuckDB ---

const sqlLiteral = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** SQL that quotes the name in `column` where DuckDB needs it. */
const duckDbIdent = (column: string) => `CASE
  WHEN regexp_full_match(${column}, '[a-z_][a-z0-9_]*') AND ${column} NOT IN (
    SELECT keyword_name FROM duckdb_keywords() WHERE keyword_category <> 'unreserved')
  THEN ${column} ELSE '"' || replace(${column}, '"', '""') || '"' END`;
const duckDbQualified = (column: string) =>
  `(${duckDbIdent("schema_name")}) || '.' || (${duckDbIdent(column)})`;

function duckDbFolders(connection: NavigatorNode): NavigatorNode[] {
  return [
    folderNode(connection, "Schemas", async (folder) => {
      const rows = await queryRows(
        folder.profile!,
        `SELECT schema_name AS name, ${duckDbIdent("schema_name")} AS ident
         FROM duckdb_schemas()
         WHERE database_name = current_database()
           AND schema_name NOT IN ('information_schema', 'pg_catalog')
         ORDER BY schema_name`
      );
      return rows.map((row) => {
        const scope = `database_name = current_database() AND schema_name = ${sqlLiteral(row.name)}`;
        const schema = makeNode(folder, "schema", row.name, { ident: row.ident, scope });
        schema.load = async () => duckDbSchemaFolders(schema);
        return schema;
      });
    }),
    objectFolder(
      connection,
      "Extensions",
      `SELECT extension_name AS name, extension_version AS note
       FROM duckdb_extensions() WHERE loaded ORDER BY extension_name`
    ),
  ];
}

function duckDbSchemaFolders(schema: NavigatorNode): NavigatorNode[] {
  const relations = (title: string, source: string, column: string, note: string, kind: string) =>
    folderNode(schema, title, async (folder) => {
      const rows = await queryRows(
        folder.profile!,
        `SELECT ${column} AS name, ${duckDbQualified(column)} AS ident, ${note} AS note
         FROM ${source} WHERE ${schema.scope} AND NOT internal ORDER BY ${column}`
      );
      return rows.map((row) => {
        const table = makeNode(folder, "table", row.name, {
          ident: row.ident,
          note: row.note || "",
          relkind: kind,
          scope: `${schema.scope} AND table_name = ${sqlLiteral(row.name)}`,
        });
        table.load = async () => duckDbTableFolders(table);
        return table;
      });
    });
  return [
    relations("Tables", "duckdb_tables()", "table_name", "'~' || estimated_size || ' rows'", "r"),
    relations("Views", "duckdb_views()", "view_name", "''", "v"),
    folderNode(schema, "Macros", async (folder) => {
      const rows = await queryRows(
        folder.profile!,
        `SELECT function_name AS name, function_type AS type,
           array_to_string(parameters, ', ') AS parameters, macro_definition AS body,
           ${duckDbQualified("function_name")} AS ident
         FROM duckdb_functions()
         WHERE ${schema.scope} AND NOT internal AND function_type IN ('macro', 'table_macro')
         ORDER BY function_name, parameters`
      );
      return rows.map((row) =>
        makeNode(folder, "function", `${row.name}(${row.parameters ?? ""})`, {
          note: row.type === "table_macro" ? "table" : "",
          definition: `CREATE OR REPLACE MACRO ${row.ident}(${row.parameters ?? ""}) AS ${
            row.type === "table_macro" ? "TABLE " : ""
          }${row.body};`,
        })
      );
    }),
    objectFolder(
      schema,
      "Sequences",
      `SELECT sequence_name AS name, ${duckDbQualified("sequence_name")} AS ident, sql AS definition
       FROM duckdb_sequences() WHERE ${schema.scope} ORDER BY sequence_name`
    ),
    objectFolder(
      schema,
      "Data Types",
      `SELECT type_name AS name, ${duckDbQualified("type_name")} AS ident, lower(logical_type) AS note
       FROM duckdb_types() WHERE ${schema.scope} AND NOT internal ORDER BY type_name`
    ),
  ];
}

function duckDbTableFolders(table: NavigatorNode): NavigatorNode[] {
  const columns = columnFolder(table);
  if (table.relkind === "v") return [columns];
  const constraints = (title: string, condition: string) =>
    objectFolder(
      table,
      title,
      `SELECT constraint_name AS name, constraint_index::VARCHAR AS id,
         constraint_text AS note, constraint_text AS definition
       FROM duckdb_constraints() WHERE ${table.scope} AND ${condition} ORDER BY constraint_index`
    );
  return [
    columns,
    constraints("Constraints", "constraint_type NOT IN ('FOREIGN KEY', 'NOT NULL')"),
    constraints("Foreign Keys", "constraint_type = 'FOREIGN KEY'"),
    objectFolder(
      table,
      "Indexes",
      `SELECT index_name AS name, ${duckDbIdent("index_name")} AS ident,
         CASE WHEN is_unique THEN 'unique' ELSE '' END AS note, sql AS definition
       FROM duckdb_indexes() WHERE ${table.scope} ORDER BY index_name`
    ),
  ];
}

function loadDuckDbColumns(node: NavigatorNode): Promise<TableColumn[]> {
  return queryRows(
    node.profile!,
    `SELECT column_name AS name, ${duckDbIdent("column_name")} AS ident, data_type AS type,
       NOT is_nullable AS "notNull", column_default IS NOT NULL AS "hasDefault",
       false AS generated,
       column_name IN (
         SELECT unnest(constraint_column_names) FROM duckdb_constraints()
         WHERE ${node.scope} AND constraint_type = 'PRIMARY KEY') AS pk
     FROM duckdb_columns() WHERE ${node.scope} ORDER BY column_index`
  );
}

function duckDbStructureSql(table: NavigatorNode): string {
  return `SELECT
  c.column_name AS "column",
  c.data_type AS "type",
  CASE WHEN c.is_nullable THEN 'YES' ELSE 'NO' END AS "nullable",
  c.column_default AS "default",
  (SELECT string_agg(k.constraint_text, ', ')
     FROM duckdb_constraints() k
    WHERE k.schema_name = c.schema_name AND k.table_name = c.table_name
      AND k.database_name = c.database_name
      AND k.constraint_type <> 'NOT NULL'
      AND list_contains(k.constraint_column_names, c.column_name)) AS "key",
  c.comment AS "comment"
FROM duckdb_columns() c
WHERE ${table.scope.replace(/\b(database_name|schema_name|table_name) =/g, "c.$1 =")}
ORDER BY c.column_index;`;
}

async function duckDbDefinition(table: NavigatorNode): Promise<string> {
  const source =
    table.relkind === "v"
      ? `SELECT sql FROM duckdb_views() WHERE ${table.scope.replace("table_name", "view_name")}`
      : `SELECT sql FROM (
           SELECT 0 AS part, sql FROM duckdb_tables() WHERE ${table.scope}
           UNION ALL
           SELECT 1, sql FROM duckdb_indexes() WHERE ${table.scope} AND sql IS NOT NULL
         ) ORDER BY part, sql`;
  const rows = await queryRows(table.profile!, source);
  return rows.map((row) => row.sql.trim()).join("\n\n");
}

const explorerRoot = makeNode(null, "root", "");
explorerRoot.load = () => loadConnectionNodes(explorerRoot);

// --- Navigator: Loading & Drawing ---

/** Load a node, then whatever is expanded below it. */
async function loadNode(node: NavigatorNode): Promise<void> {
  if (!node.load) return;
  const loadId = ++node.loadId;
  node.loading = true;
  node.error = "";
  renderExplorer();
  try {
    const children = await node.load();
    if (loadId !== node.loadId) return;
    node.children = children;
  } catch (err) {
    if (loadId !== node.loadId) return;
    node.children = null;
    node.error = (err as Error).message;
  }
  node.loading = false;
  renderExplorer();
  await Promise.all(
    (node.children || []).filter((child) => explorerExpanded.has(child.key)).map(loadNode)
  );
}

/** Re-read the whole tree, keeping what is expanded. */
async function refreshExplorer(): Promise<void> {
  if (explorerMounted) await loadNode(explorerRoot);
}

const connectionName = (profile: ConnectionProfile) => profile.connection ?? profile.name;

function isActiveNode(node: NavigatorNode): boolean {
  if (!hasConfiguredProfile || !node.profile) return false;
  if (connectionName(node.profile) !== connectionName(activeProfile)) return false;
  if (node.kind === "connection") return true;
  if (node.kind !== "database") return false;
  const active = profileDatabase(activeProfile);
  // Without a database name, the active one is the one the connection itself opens
  return active ? active === node.name : profileDatabase(node.parent!.profile!) === "" && !node.profile.connection;
}

const NODE_COLORS: Partial<Record<NodeKind, string>> = {
  "connection-folder": "syntax.constant",
  connection: "syntax.keyword",
  database: "syntax.keyword",
  schema: "syntax.string",
  folder: "syntax.constant",
  table: "syntax.function",
};

function buildExplorerSpec(): any {
  const nodes: any[] = [];
  const itemKeys: string[] = [];
  explorerNodes = new Map();

  const addMessage = (parent: NavigatorNode, depth: number, text: string, failed: boolean) => {
    nodes.push({
      text: { text, style: { fg: failed ? "diagnostic.error_fg" : "syntax.comment" } },
      depth,
      hasChildren: false,
    });
    itemKeys.push(`message:${parent.key}`);
    explorerNodes.set(`message:${parent.key}`, parent); // Its menu is the parent's
  };

  const addChildren = (parent: NavigatorNode, depth: number) => {
    if (parent.error) addMessage(parent, depth, parent.error, true);
    else if (!parent.children) addMessage(parent, depth, "Loading...", false);
    else if (parent.children.length === 0) addMessage(parent, depth, "(empty)", false);

    for (const node of parent.children || []) {
      const active = isActiveNode(node);
      const fg = NODE_COLORS[node.kind];
      const segments: any[] = [
        { text: node.name, style: { ...(fg ? { fg } : {}), bold: active } },
      ];
      if (active) segments.push({ text: " ●", style: { fg: "syntax.string" } });
      if (node.note) {
        const color = node.kind === "column" ? "syntax.type" : "syntax.comment";
        segments.push({ text: ` ${node.note}`, style: { fg: color } });
      }
      nodes.push({ text: { text: "", segments }, depth, hasChildren: node.load !== null });
      itemKeys.push(node.key);
      explorerNodes.set(node.key, node);
      // Closed branches need no rows: the tree is redrawn when one is opened
      if (node.load) {
        if (explorerExpanded.has(node.key)) addChildren(node, depth + 1);
      }
    }
  };
  addChildren(explorerRoot, 0);

  return {
    kind: "tree",
    key: EXPLORER_TREE_KEY,
    nodes,
    itemKeys,
    selectedIndex: -1,
    expandedKeys: Array.from(explorerExpanded),
    checkable: false,
    itemHeight: 1,
    cardBorders: false,
    indentCols: 1,
    toggleOnClick: true,
  };
}

function renderExplorer(): void {
  if (!explorerMounted) return;
  editor.updateFloatingWidget(EXPLORER_PANEL_ID, buildExplorerSpec());
  editor.widgetMutate(EXPLORER_PANEL_ID, {
    kind: "setExpandedKeys",
    widgetKey: EXPLORER_TREE_KEY,
    keys: Array.from(explorerExpanded),
  });
}

/** Expand the way down to the active database's public tables. */
function revealActiveDatabase(): void {
  const steps = [
    ...(activeProfile.folder ? [`connection-folder:${activeProfile.folder}`] : []),
    `connection:${connectionName(activeProfile)}`,
    ...(isDuckDb(activeProfile)
      ? ["folder:Schemas", "schema:main"]
      : [
          "folder:Databases",
          `database:${profileDatabase(activeProfile)}`,
          "folder:Schemas",
          "schema:public",
        ]),
    "folder:Tables",
  ];
  const path = JSON.parse(explorerRoot.key);
  for (const step of steps) {
    path.push(step);
    explorerExpanded.add(JSON.stringify(path));
  }
}

function openExplorer(focus: boolean): void {
  if (!explorerMounted) {
    explorerMounted = true;
    if (explorerExpanded.size === 0) revealActiveDatabase();
    editor.mountSidebarSection(
      EXPLORER_PANEL_ID,
      buildExplorerSpec(),
      "Database Navigator",
      EXPLORER_ROWS,
      { closable: true, startBlurred: !focus, scope: "editor" }
    );
    refreshExplorer();
  }
  if (focus) {
    editor.floatingPanelControl(EXPLORER_PANEL_ID, "reveal", 0);
    editor.floatingPanelControl(EXPLORER_PANEL_ID, "focus", 0);
  }
}

/** Show a connection that was added, changed, or reloaded. */
function showActiveConnection(): void {
  revealActiveDatabase();
  if (explorerMounted) refreshExplorer();
  else if (!editor.getGlobalState(EXPLORER_CLOSED_STATE)) openExplorer(false);
}

registerHandler("pg_duckdb_toggle_explorer", async () => {
  if (explorerMounted && editor.isSidebarSectionShown(EXPLORER_PANEL_ID)) {
    editor.unmountFloatingWidget(EXPLORER_PANEL_ID);
    explorerMounted = false;
    editor.setGlobalState(EXPLORER_CLOSED_STATE, true);
    return;
  }
  await ensureConfiguredThen(async () => {
    editor.setGlobalState(EXPLORER_CLOSED_STATE, null);
    openExplorer(true);
  });
});

registerHandler("pg_duckdb_refresh_explorer", async () => {
  await ensureConfiguredThen(async () => {
    openExplorer(false);
    await Promise.all([refreshExplorer(), refreshSchemaCache(false)]);
    editor.setStatus("Database Navigator: Refreshed.");
  });
});

/** Make this node's database the one this project uses. */
function activateNode(node: NavigatorNode): void {
  const profile = node.profile;
  if (!profile) return;
  if (
    hasConfiguredProfile &&
    connectionName(profile) === connectionName(activeProfile) &&
    profileDatabase(profile) === profileDatabase(activeProfile)
  ) {
    return;
  }
  setProjectProfile(profile);
  loadActiveProfile();
  renderExplorer();
  refreshSchemaCache(false);
  editor.setStatus(`PG/DuckDB Adapter: Now using ${activeLabel()}.`);
}

function activeLabel(): string {
  if (isDuckDb(activeProfile)) return `DuckDB database "${activeProfile.name}"`;
  const database = profileDatabase(activeProfile);
  return `${database ? `database "${database}" on ` : ""}${connectionName(activeProfile)}`;
}

// --- Navigator: Connections ---

function changeConnections(change: (connections: ConnectionProfile[]) => ConnectionProfile[]): void {
  writeConnections(change(readConnections()));
  loadActiveProfile();
  refreshExplorer();
}

async function moveConnection(node: NavigatorNode): Promise<void> {
  const folder = await editor.prompt(
    "Folder for this connection (empty for none): ",
    node.profile!.folder || ""
  );
  if (folder === null) return;
  const name = folder.trim();
  changeConnections((connections) =>
    connections.map((c) => {
      if (c.name !== node.name) return c;
      const { folder: _previous, ...rest } = c;
      return name ? { ...rest, folder: name } : rest;
    })
  );
  if (name) {
    const path = [...JSON.parse(explorerRoot.key), `connection-folder:${name}`];
    explorerExpanded.add(JSON.stringify(path));
    await refreshExplorer();
  }
}

editor.on("confirm_result", (event: { id: string; button_id: string }) => {
  if (event.id !== "pg-delete-connection") return;
  const name = connectionToDelete;
  connectionToDelete = null;
  if (event.button_id !== "delete" || name === null) return;
  try {
    changeConnections((connections) => connections.filter((c) => c.name !== name));
    editor.setStatus(`Database Navigator: Removed connection "${name}".`);
  } catch (err) {
    editor.setStatus(`Database Navigator error: ${String(err)}`);
  }
});

// --- Navigator: SQL Generation ---

type SqlTemplate = "select" | "insert" | "update" | "delete";

/**
 * A statement for `table`. Values are ":column" placeholders, which PostgreSQL
 * rejects, so an UPDATE or DELETE can't change anything until it is filled in.
 */
function generateSql(template: SqlTemplate, table: string, columns: TableColumn[]): string {
  const placeholder = (c: TableColumn) => `:${c.name.replace(/[^A-Za-z0-9_]/g, "_")}`;
  const list = (items: Array<[string, string?]>) =>
    items
      .map(([text, note], i) => {
        const comma = i < items.length - 1 ? "," : "";
        return `  ${text}${comma}${note ? ` -- ${note}` : ""}`;
      })
      .join("\n");
  const keys = columns.filter((c) => c.pk);
  const where = keys.length
    ? `WHERE ${keys.map((c) => `${c.ident} = ${placeholder(c)}`).join("\n  AND ")};`
    : "WHERE :condition; -- this table has no primary key";
  const describe = (c: TableColumn) => c.type + (c.notNull ? ", not null" : "");

  switch (template) {
    case "select": {
      const names = columns.length ? list(columns.map((c) => [c.ident])) : "  *";
      return `SELECT\n${names}\nFROM ${table}\nLIMIT ${PREVIEW_ROWS};`;
    }
    case "insert": {
      const settable = columns.filter((c) => !c.generated && !(c.pk && c.hasDefault));
      if (settable.length === 0) return `INSERT INTO ${table} DEFAULT VALUES;`;
      const names = list(settable.map((c) => [c.ident]));
      const values = list(settable.map((c) => [placeholder(c), describe(c)]));
      return `INSERT INTO ${table} (\n${names}\n) VALUES (\n${values}\n);`;
    }
    case "update": {
      const settable = columns.filter((c) => !c.pk && !c.generated);
      const assignments = settable.length
        ? list(settable.map((c) => [`${c.ident} = ${placeholder(c)}`, describe(c)]))
        : "  :column = :value";
      return `UPDATE ${table}\nSET\n${assignments}\n${where}`;
    }
    case "delete":
      return `DELETE FROM ${table}\n${where}`;
  }
}

/** The CREATE statements for a table or view, as pg_dump writes them. */
async function dumpDefinition(table: NavigatorNode): Promise<string> {
  const profile = table.profile!;
  const target = profile.url
    ? ["-d", profile.url]
    : getConnArgs(profile).slice(getConnArgs({ name: "" }).length);
  const res = await runProcess(
    "pg_dump",
    ["-w", "--schema-only", "--no-owner", "-t", table.ident, ...target],
    editor.getCwd()
  );
  if ((res.code ?? res.exit_code ?? 0) !== 0) {
    throw new Error(databaseReason((res.stderr || "").replace(/^pg_dump: /, "")) || "pg_dump failed");
  }
  return String(res.stdout)
    .split("\n")
    .filter((line) => !/^(--|\\|SET |SELECT pg_catalog\.set_config)/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Save `sql` as a new pg-queries/<date>-<name>-<n>.sql and open it to edit. */
function openSqlFile(name: string, sql: string): void {
  const slug = name.replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  const path = writeNumberedFile(QUERIES_DIR, slug, "sql", `${sql}\n`, new Date());
  if (path === null) {
    editor.setClipboard(sql);
    editor.setStatus(`Database Navigator: Could not write to ${QUERIES_DIR}/, copied the SQL instead.`);
    return;
  }
  // Open beside the results rather than over them
  const pane = editor.listSplits().find((split: any) => split.splitId !== resultsSplitId);
  if (pane) {
    editor.focusSplit(pane.splitId);
    editor.openFileInSplit(pane.splitId, path);
  } else {
    resultsSplitId = null;
    editor.openFile(path);
  }
  editor.setStatus(`Database Navigator: Opened ${path.split("/").pop()} for ${activeLabel()}.`);
}

function structureSql(table: NavigatorNode): string {
  return `SELECT
  a.attname AS "column",
  format_type(a.atttypid, a.atttypmod) AS "type",
  CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS "nullable",
  pg_get_expr(d.adbin, d.adrelid) AS "default",
  (SELECT string_agg(CASE k.contype
            WHEN 'p' THEN 'PRIMARY KEY'
            WHEN 'u' THEN 'UNIQUE'
            ELSE 'REFERENCES ' || k.confrelid::regclass END, ', ')
     FROM pg_constraint k
    WHERE k.conrelid = a.attrelid AND k.contype IN ('p', 'u', 'f')
      AND a.attnum = ANY (k.conkey)) AS "key",
  col_description(a.attrelid, a.attnum) AS "comment"
FROM pg_attribute a
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE a.attrelid = '${table.ident.replace(/'/g, "''")}'::regclass
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum;`;
}

// --- Navigator: Right-Click Menu ---

function explorerMenuItems(node: NavigatorNode): Array<[string, string]> {
  const common: Array<[string, string]> = [["copy", "Copy Name"], ["refresh", "Refresh"]];
  const script: [string, string] = ["script", "New SQL Script"];
  switch (node.kind) {
    case "connection":
      return [
        ["activate", "Set as Active"],
        script,
        ["new-connection", "New Connection"],
        ...(node.name === ENV_CONNECTION
          ? []
          : ([
              ["edit-connection", "Edit Connection"],
              ["move-connection", "Move to Folder"],
              ["delete-connection", "Delete Connection"],
            ] as Array<[string, string]>)),
        ...common,
      ];
    case "root":
    case "connection-folder":
      return [["new-connection", "New Connection"], ["refresh", "Refresh"]];
    case "database":
      return [["activate", "Set as Active"], script, ...common];
    case "schema":
      return [script, ...common];
    case "table":
      return [
        ["data", "View Data"],
        ["structure", "View Columns & Types"],
        ["select", "Generate SELECT"],
        ...(node.relkind === "m" || (node.relkind === "v" && isDuckDb(node.profile!)) // Read-only
          ? []
          : ([
              ["insert", "Generate INSERT"],
              ["update", "Generate UPDATE"],
              ["delete", "Generate DELETE"],
            ] as Array<[string, string]>)),
        ["ddl", "Generate DDL"],
        ...common,
      ];
    case "column":
      return [["select-column", "Generate SELECT"], ...common];
    case "function":
      return [["source", "Open Source"], ...common];
    case "object":
      return node.definition ? [["copy-definition", "Copy Definition"], ...common] : common;
    default:
      return [["refresh", "Refresh"]];
  }
}

function openExplorerMenu(node: NavigatorNode, at: { col: number; row: number } | null): void {
  explorerMenuTarget = node;
  const space = { kind: "spacer", cols: 1, flex: false };
  const inset = (child: any) => ({
    kind: "row",
    children: [space, child, space],
    wrap: false,
    justifyEnd: false,
  });
  const spec = {
    kind: "col",
    children: [
      inset({
        kind: "label",
        text: node.name || "Connections",
        labelWidth: 0,
        wrap: false,
        elide: "none",
        role: "title",
      }),
      ...explorerMenuItems(node).map(([key, label]) =>
        inset({
          kind: "button",
          label,
          key,
          focused: false,
          intent: "normal",
          disabled: false,
          focusable: true,
          bare: true,
          fullWidth: true,
          hoverStyle: { fg: "ui.menu_hover_fg", bg: "ui.menu_hover_bg" },
        })
      ),
    ],
  };
  editor.mountFloatingWidget(EXPLORER_MENU_ID, spec, 30, 50);
  if (at) {
    // One row below the pointer, so the row it belongs to stays visible
    editor.floatingPanelControl(EXPLORER_MENU_ID, "anchor", (at.row + 1) * 65536 + at.col);
  }
}

async function runExplorerAction(action: string, node: NavigatorNode): Promise<void> {
  switch (action) {
    case "refresh":
      // A leaf is refreshed along with its siblings
      await loadNode(node.load ? node : node.parent!);
      await refreshSchemaCache(false);
      return;
    case "copy":
      editor.setClipboard(node.ident);
      editor.setStatus(`Database Navigator: Copied ${node.ident}`);
      return;
    case "copy-definition":
      editor.setClipboard(node.definition);
      editor.setStatus(`Database Navigator: Copied ${node.definition}`);
      return;
    case "new-connection":
      chooseConnection({
        onlyNew: true,
        folder: node.kind === "connection-folder" ? node.name : node.profile?.folder,
      });
      return;
    case "edit-connection":
      if (isDuckDb(node.profile!)) {
        const path = await editor.prompt("DuckDB file: ", node.profile!.path || "");
        if (path?.trim()) await openDuckDb(path, false, node.name);
        return;
      }
      if (node.profile!.url) {
        editor.openFile(getConnectionsFilePath()); // The questions can't express a URL
        return;
      }
      startConnectionSetupWizard(undefined, node.profile!);
      return;
    case "move-connection":
      await moveConnection(node);
      return;
    case "delete-connection":
      connectionToDelete = node.name;
      editor.showConfirm({
        id: "pg-delete-connection",
        title: "Delete Connection",
        message: `Remove "${node.name}" from Fresh? The database itself is not touched.`,
        buttons: [
          { id: "delete", label: "Delete", destructive: true },
          { id: "cancel", label: "Cancel" },
        ],
      });
      return;
  }

  // The rest runs SQL, or writes SQL to run later, so it needs the node's database
  activateNode(node);
  if (action === "activate") return;
  editor.floatingPanelControl(EXPLORER_PANEL_ID, "blur", 0);

  switch (action) {
    case "script":
      openSqlFile(
        `${profileDatabase(activeProfile) || "script"}-script`,
        `-- ${activeLabel()}${node.kind === "schema" ? `, schema ${node.ident}` : ""}\n`
      );
      return;
    case "data":
      await executeSql(
        `${node.ident} (first ${PREVIEW_ROWS} rows)`,
        `SELECT * FROM ${node.ident} LIMIT ${PREVIEW_ROWS};`
      );
      return;
    case "structure":
      await executeSql(
        `${node.ident} columns`,
        isDuckDb(node.profile!) ? duckDbStructureSql(node) : structureSql(node)
      );
      return;
    case "select":
    case "insert":
    case "update":
    case "delete":
      openSqlFile(
        `${node.name}-${action}`,
        generateSql(action, node.ident, await loadTableColumns(node))
      );
      return;
    case "ddl":
      editor.setStatus(`Database Navigator: Reading the definition of ${node.ident}...`);
      openSqlFile(
        `${node.name}-ddl`,
        await (isDuckDb(node.profile!) ? duckDbDefinition(node) : dumpDefinition(node))
      );
      return;
    case "source": {
      if (node.definition) {
        openSqlFile(`${node.name.split("(")[0]}-source`, node.definition);
        return;
      }
      const [row] = await queryRows(
        node.profile!,
        `SELECT pg_get_functiondef(${Number(node.oid)}) AS source`
      );
      openSqlFile(`${node.name.split("(")[0]}-source`, `${row.source.trim()};`);
      return;
    }
    case "select-column": {
      const table = node.parent!.parent!;
      openSqlFile(
        `${table.name}-select`,
        `SELECT ${node.ident}\nFROM ${table.ident}\nLIMIT ${PREVIEW_ROWS};`
      );
    }
  }
}

function toggleNode(node: NavigatorNode, expand: boolean): void {
  if (expand) explorerExpanded.add(node.key);
  else explorerExpanded.delete(node.key);
  renderExplorer();
  if (expand && !node.children && !node.loading) loadNode(node);
}

async function onExplorerEvent(eventType: string, payload: any): Promise<void> {
  if (eventType === "cancel") {
    explorerMounted = false; // Closed with its ×: stay closed next time too
    editor.setGlobalState(EXPLORER_CLOSED_STATE, true);
    return;
  }
  const key = String(payload.key ?? "");
  const node = explorerNodes.get(key);
  if (!node) return;
  explorerSelectedKey = key;

  if (eventType === "expand") {
    toggleNode(node, payload.expanded ?? !explorerExpanded.has(key));
    lastExplorerToggle = { key, at: Date.now() };
  } else if (eventType === "context") {
    openExplorerMenu(node, { col: payload.col ?? 0, row: payload.row ?? 0 });
  } else if (eventType === "activate") {
    // Enter or a double click
    if (node.kind === "table") await runExplorerAction("data", node);
    else if (node.kind === "function") await runExplorerAction("source", node);
    else if (node.load && node.key === key) {
      // The clicks of a double click have already toggled the row
      const { key: toggled, at } = lastExplorerToggle;
      if (toggled !== key || Date.now() - at > DOUBLE_CLICK_MS) {
        toggleNode(node, !explorerExpanded.has(key));
      }
    }
  }
}

registerHandler("pg_duckdb_navigator_menu", async () => {
  const node = explorerNodes.get(explorerSelectedKey);
  if (explorerMounted && node) openExplorerMenu(node, null);
  else editor.setStatus("Database Navigator: Select a row first.");
});

editor.on(
  "widget_event",
  async (event: { panel_id: number; widget_key: string; event_type: string; payload: any }) => {
    try {
      if (event.panel_id === EXPLORER_PANEL_ID) {
        await onExplorerEvent(event.event_type, event.payload ?? {});
      } else if (event.panel_id === EXPLORER_MENU_ID) {
        const node = explorerMenuTarget;
        if (event.event_type === "cancel") explorerMenuTarget = null;
        if (event.event_type !== "activate" || !node) return;
        explorerMenuTarget = null;
        editor.unmountFloatingWidget(EXPLORER_MENU_ID);
        await runExplorerAction(event.widget_key, node);
      }
    } catch (err) {
      editor.setStatus(`Database Navigator error: ${(err as Error).message ?? String(err)}`);
    }
  }
);

// --- Mode & Command Handlers ---

registerHandler("pg_duckdb_close_results", () => {
  if (resultsBufferId !== null) {
    editor.closeBuffer(resultsBufferId);
    resultsBufferId = null;
    resultsSplitId = null;
  }
});

editor.defineMode(
  "pg-results-mode",
  [
    ["q", "pg_duckdb_close_results"],
    ["Escape", "pg_duckdb_close_results"],
  ],
  true
);

registerHandler("pg_duckdb_configure_connection", () => {
  chooseConnection({ onlyNew: true });
});

registerHandler("pg_duckdb_run_query", async () => {
  await ensureConfiguredThen(async () => {
    const { sql, source } = await getQueryFromActiveBuffer();
    await executeSql(source, sql);
  });
});

// Right-click "PG: Execute SQL File" on a file in the explorer or on a tab.
// Fresh can't limit menu items by extension, so other files are refused here.
// With `exportFormat`, the rows are saved in that format instead of as a Markdown result.
async function runSqlFile(
  path: any,
  openBufferId: number | null,
  exportFormat?: ExportFormat
): Promise<void> {
  try {
    const fileName = String(path?.value ?? "").split("/").pop() || "";
    if (!/\.(sql|pgsql)$/i.test(fileName)) {
      editor.setStatus(`PG/DuckDB Adapter: ${fileName || "This tab"} is not a .sql file.`);
      return;
    }
    await ensureConfiguredThen(async () => {
      // An open file runs as shown in the editor, unsaved edits included
      const sql =
        openBufferId !== null
          ? await editor.getBufferText(openBufferId)
          : editor.readFile(path);
      if (sql === null) {
        editor.setStatus(`PG/DuckDB Adapter: Could not read ${fileName}.`);
        return;
      }
      if (!exportFormat) {
        await executeSql(fileName, sql);
      } else if (!bareQuery(sql)) {
        editor.setStatus(`PG/DuckDB Adapter: ${fileName} has no SQL to execute.`);
      } else {
        const name = fileName.replace(/\.[^.]+$/, "");
        const outPath = numberedPath(RESULTS_DIR, name, exportFormat, new Date());
        await saveQueryOutput(sql, exportFormat, outPath);
      }
    });
  } catch (err) {
    editor.setStatus(`PG/DuckDB Adapter error: ${String(err)}`);
  }
}

registerHandler("pg_duckdb_run_explorer_file", async (target: { path: { value: string } }) => {
  await runSqlFile(target.path, editor.findBufferByPath(target.path.value) || null);
});

registerHandler("pg_duckdb_open_duckdb_file", async (target: { path: { value: string } }) => {
  try {
    newConnectionFolder = undefined;
    pendingPostSetupAction = null;
    await openDuckDb(target.path.value, false);
  } catch (err) {
    editor.setStatus(`PG/DuckDB Adapter: ${(err as Error).message}`);
  }
});

registerHandler("pg_duckdb_run_tab_file", async (target: { path: any; bufferId: number }) => {
  await runSqlFile(target.path, target.bufferId);
});

for (const format of Object.keys(EXPORT_NAMES) as ExportFormat[]) {
  registerHandler(`pg_duckdb_run_explorer_file_${format}`, async (target: { path: { value: string } }) => {
    await runSqlFile(target.path, editor.findBufferByPath(target.path.value) || null, format);
  });
  registerHandler(`pg_duckdb_run_tab_file_${format}`, async (target: { path: any; bufferId: number }) => {
    await runSqlFile(target.path, target.bufferId, format);
  });
}

registerHandler("pg_duckdb_run_sql_code_prompt", async () => {
  await ensureConfiguredThen(async () => {
    editor.startPrompt("Run SQL code:", "pg_duckdb_run_sql_code_exec");
  });
});

registerHandler(
  "pg_duckdb_run_sql_code_exec",
  async (args: { prompt_type: string; input: string }) => {
    const inlineSql = (args.input || "").trim();
    if (!inlineSql) return;
    await executeSql("Inline SQL", inlineSql);
  }
);

async function setFormatAndRerun(fmt: OutputFormat): Promise<void> {
  currentFormat = fmt;
  const changed = `PG/DuckDB Adapter: Output format set to ${fmt.toUpperCase()}`;
  if (lastExecutedSql && !isReadOnlySql(lastExecutedSql)) {
    editor.setStatus(`${changed}. Not run again: the last SQL may change data.`);
    return;
  }
  editor.setStatus(changed);
  if (lastExecutedSql) await executeSql(lastExecutedTitle, lastExecutedSql, true);
}

registerHandler("pg_duckdb_fmt_unicode", () => setFormatAndRerun("unicode"));
registerHandler("pg_duckdb_fmt_expanded", () => setFormatAndRerun("expanded"));
registerHandler("pg_duckdb_fmt_csv", () => setFormatAndRerun("csv"));
registerHandler("pg_duckdb_fmt_json", () => setFormatAndRerun("json"));

registerHandler("pg_duckdb_export_csv_prompt", async () => {
  await ensureConfiguredThen(async () => {
    editor.startPrompt("Save CSV path (Enter for default):", "pg_duckdb_export_csv_exec");
  });
});
registerHandler("pg_duckdb_export_csv_exec", async (args: { input: string }) => {
  await exportQueryOutput("csv", args.input || "");
});

registerHandler("pg_duckdb_export_json_prompt", async () => {
  await ensureConfiguredThen(async () => {
    editor.startPrompt("Save JSON path (Enter for default):", "pg_duckdb_export_json_exec");
  });
});
registerHandler("pg_duckdb_export_json_exec", async (args: { input: string }) => {
  await exportQueryOutput("json", args.input || "");
});

registerHandler("pg_duckdb_export_xlsx_prompt", async () => {
  await ensureConfiguredThen(async () => {
    editor.startPrompt("Save Excel (.xlsx) path (Enter for default):", "pg_duckdb_export_xlsx_exec");
  });
});
registerHandler("pg_duckdb_export_xlsx_exec", async (args: { input: string }) => {
  await exportQueryOutput("xlsx", args.input || "");
});

registerHandler("pg_duckdb_list_tables", async () => {
  await ensureConfiguredThen(async () => {
    const sql = `
      SELECT
        n.nspname AS schema,
        c.relname AS name,
        CASE c.relkind
          WHEN 'r' THEN 'table'
          WHEN 'p' THEN 'partitioned table'
          WHEN 'v' THEN 'view'
          WHEN 'm' THEN 'materialized view'
        END AS type,
        pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      ORDER BY n.nspname, c.relname;
    `;
    const duckDbSql = `
      SELECT schema_name AS schema, table_name AS name, 'table' AS type, estimated_size AS rows
      FROM duckdb_tables() WHERE NOT internal
      UNION ALL
      SELECT schema_name, view_name, 'view', NULL FROM duckdb_views() WHERE NOT internal
      ORDER BY 1, 2;
    `;
    await executeSql("Tables & Views", isDuckDb(activeProfile) ? duckDbSql : sql);
  });
});

registerHandler("pg_duckdb_inspect_table_prompt", async () => {
  await ensureConfiguredThen(async () => {
    editor.startPrompt("Inspect table (schema.table or table):", "pg_duckdb_inspect_table");
  });
});

registerHandler(
  "pg_duckdb_inspect_table",
  async (args: { prompt_type: string; input: string }) => {
    const rawTable = (args.input || "").trim();
    if (!rawTable) return;

    if (!/^[a-zA-Z0-9_."]+$/.test(rawTable)) {
      editor.setStatus("PG/DuckDB Adapter: Invalid table identifier.");
      return;
    }

    const parts = rawTable.replace(/"/g, "").split(".");
    const schema = parts.length === 2 ? parts[0] : isDuckDb(activeProfile) ? "main" : "public";
    const table = parts.length === 2 ? parts[1] : parts[0];

    const sql = `
      SELECT
        c.ordinal_position AS "#",
        c.column_name AS column,
        c.data_type || COALESCE('(' || c.character_maximum_length || ')', '') AS type,
        c.is_nullable AS nullable,
        COALESCE(c.column_default, '') AS default_value
      FROM information_schema.columns c
      WHERE c.table_schema = '${schema}'
        AND c.table_name = '${table}'
      ORDER BY c.ordinal_position;
    `;
    await executeSql(`Schema: ${schema}.${table}`, sql);
  }
);

registerHandler("pg_duckdb_toggle_syntax_highlight", async () => {
  syntaxHighlightEnabled = !syntaxHighlightEnabled;
  const activeId = editor.getActiveBufferId();
  await highlightSqlBuffer(activeId);
  editor.setStatus(
    `PG Syntax Highlighting: ${syntaxHighlightEnabled ? "ON" : "OFF"}`
  );
});

registerHandler("pg_duckdb_refresh_intellisense", async () => {
  await ensureConfiguredThen(async () => {
    await refreshSchemaCache(true);
  });
});

registerHandler("pg_duckdb_reload_config", async () => {
  loadActiveProfile();
  if (!hasConfiguredProfile) {
    chooseConnection();
    return;
  }
  showActiveConnection();
  await refreshSchemaCache(true);
});

// --- Register Commands ---

editor.registerCommand(
  "PG: Configure Connection...",
  "Add a PostgreSQL server or a DuckDB file",
  "pg_duckdb_configure_connection"
);

editor.registerCommand(
  "PG: Choose Project Database...",
  "Pick the PostgreSQL connection or DuckDB file this project uses",
  "pg_duckdb_choose_database"
);

editor.registerCommand(
  "PG: Run Selected SQL (or Buffer)",
  "Execute selected SQL text (or full buffer) against this project's database",
  "pg_duckdb_run_query"
);

editor.registerCommand(
  "PG: Run SQL Code...",
  "Type and execute an ad-hoc SQL query directly from the prompt bar",
  "pg_duckdb_run_sql_code_prompt"
);

editor.registerCommand(
  "PG: Toggle SQL Syntax Highlighting",
  "Toggle custom RGB colors and bold key functions in .sql buffers",
  "pg_duckdb_toggle_syntax_highlight"
);

editor.registerCommand(
  "PG: Complete SQL",
  "Pick a table, column, function, data type, or keyword to insert at the cursor",
  "pg_duckdb_complete"
);

editor.registerCommand(
  "PG: Refresh IntelliSense Schema Cache",
  "Re-index PostgreSQL tables and columns for SQL autocomplete",
  "pg_duckdb_refresh_intellisense"
);

editor.registerCommand(
  "PG: Format Output - Unicode Table",
  "Format query output with clean Unicode box-drawing borders",
  "pg_duckdb_fmt_unicode"
);

editor.registerCommand(
  "PG: Format Output - Expanded (Vertical)",
  "Format wide rows vertically as key-value record blocks (psql -x)",
  "pg_duckdb_fmt_expanded"
);

editor.registerCommand(
  "PG: Format Output - CSV",
  "Format query output as comma-separated values",
  "pg_duckdb_fmt_csv"
);

editor.registerCommand(
  "PG: Format Output - JSON",
  "Format query output as pretty-printed JSON array",
  "pg_duckdb_fmt_json"
);

editor.registerCommand(
  "PG: Save Output as CSV...",
  "Export current/last query output to a .csv file",
  "pg_duckdb_export_csv_prompt"
);

editor.registerCommand(
  "PG: Save Output as JSON...",
  "Export current/last query output to a .json file",
  "pg_duckdb_export_json_prompt"
);

editor.registerCommand(
  "PG: Save Output as Excel (.xlsx)...",
  "Export current/last query output to an Excel .xlsx workbook",
  "pg_duckdb_export_xlsx_prompt"
);

editor.registerCommand(
  "PG: List Tables",
  "List user tables, views, and sizes in the active PostgreSQL database",
  "pg_duckdb_list_tables"
);

editor.registerCommand(
  "PG: Inspect Table Schema",
  "Inspect columns, types, nullability, and defaults for a PostgreSQL table",
  "pg_duckdb_inspect_table_prompt"
);

editor.registerCommand(
  "PG: Toggle Database Navigator",
  "Show or hide the tree of connections, databases, and tables below the file explorer",
  "pg_duckdb_toggle_explorer"
);

editor.registerCommand(
  "PG: Navigator Menu",
  "Open the right-click menu of the row selected in the navigator",
  "pg_duckdb_navigator_menu"
);

editor.registerCommand(
  "PG: Refresh Database Navigator",
  "Re-read everything that is open in the navigator",
  "pg_duckdb_refresh_explorer"
);

editor.registerCommand(
  "PG: Reload Connection Config",
  "Reload DATABASE_URL or ~/.config/fresh/pg_connections.json and refresh schema",
  "pg_duckdb_reload_config"
);

// --- Right-Click Menus ---

editor.addFileExplorerMenuItem({
  label: "PG: Execute SQL File",
  scope: "file",
  handler: "pg_duckdb_run_explorer_file",
});

editor.addTabMenuItem({
  label: "PG: Execute SQL File",
  scope: "fileTab",
  handler: "pg_duckdb_run_tab_file",
});

for (const format of ["csv", "xlsx", "json"] as ExportFormat[]) {
  const label = `PG: Execute to ${EXPORT_NAMES[format]}`;
  editor.addFileExplorerMenuItem({
    label,
    scope: "file",
    handler: `pg_duckdb_run_explorer_file_${format}`,
  });
  editor.addTabMenuItem({ label, scope: "fileTab", handler: `pg_duckdb_run_tab_file_${format}` });
}

editor.addFileExplorerMenuItem({
  label: "PG: Open DuckDB File",
  scope: "file",
  handler: "pg_duckdb_open_duckdb_file",
});

// --- Prompt Routing ---

// startPrompt() only names a prompt type; the answer arrives as a
// "prompt_confirmed" event. Each type below is also the name of its handler.
const PROMPT_HANDLERS = new Set<string>([
  "pg_duckdb_setup_type",
  "pg_duckdb_setup_step_host",
  "pg_duckdb_setup_step_port",
  "pg_duckdb_setup_step_user",
  "pg_duckdb_setup_step_db",
  "pg_duckdb_setup_step_password",
  "pg_duckdb_run_sql_code_exec",
  "pg_duckdb_export_csv_exec",
  "pg_duckdb_export_json_exec",
  "pg_duckdb_export_xlsx_exec",
  "pg_duckdb_inspect_table",
  "pg_duckdb_complete_pick",
]);

editor.on("prompt_confirmed", async (args: { prompt_type: string; input: string }) => {
  if (!PROMPT_HANDLERS.has(args.prompt_type)) return;
  try {
    await (globalThis as any)[args.prompt_type](args);
  } catch (err) {
    editor.setStatus(`PG/DuckDB Adapter error: ${(err as Error).message ?? String(err)}`);
  }
});

editor.on("prompt_cancelled", (args: { prompt_type: string }) => {
  if (args.prompt_type.startsWith("pg_setup_")) pendingPostSetupAction = null;
  if (args.prompt_type === "pg_duckdb_complete_pick") completionTarget = null;
});

// --- Lifecycle & Buffer Hooks ---

// Hooks don't await this, and an unhandled rejection stops Fresh's plugin runtime.
function highlightSafely(bufferId: number): void {
  highlightSqlBuffer(bufferId).catch((err) => {
    editor.debug(`PG highlight failed: ${String(err)}`);
  });
}

editor.on("after_file_open", (data: { buffer_id: number }) => {
  highlightSafely(data.buffer_id);
  renderSafely(data.buffer_id);
  if (isSqlBuffer(data.buffer_id)) askForProjectDatabase(true);
});

editor.on("buffer_activated", (data: { buffer_id: number }) => {
  highlightSafely(data.buffer_id);
  renderSafely(data.buffer_id);
});

editor.on("after_insert", (data: { buffer_id: number }) => {
  highlightSafely(data.buffer_id);
});

editor.on("after_delete", (data: { buffer_id: number }) => {
  highlightSafely(data.buffer_id);
});

editor.on("buffer_closed", (data: { buffer_id: number }) => {
  renderedBuffers.delete(data.buffer_id);
  if (data.buffer_id === resultsBufferId) {
    resultsBufferId = null;
    resultsSplitId = null;
  }
});

// --- Startup Initialization ---

loadActiveProfile();

highlightSafely(editor.getActiveBufferId());
renderSafely(editor.getActiveBufferId());

editor.on("active_window_changed", () => {
  // Each window can show another project
  if (editor.getCwd() === currentProject) return;
  loadActiveProfile();
  if (hasConfiguredProfile) {
    explorerExpanded.clear();
    showActiveConnection();
    refreshSchemaCache(false);
  } else {
    renderExplorer();
    askForProjectDatabase(false);
  }
});

if (!hasConfiguredProfile) {
  askForProjectDatabase(isSqlBuffer(editor.getActiveBufferId()));
} else {
  refreshSchemaCache(false);
  if (!editor.getGlobalState(EXPLORER_CLOSED_STATE)) openExplorer(false);
  editor.setStatus(`PG/DuckDB Adapter loaded (${activeProfile.name} | ${currentFormat})`);
}
