// Loads the plugin outside Fresh, with a stand-in for the editor.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import vm from "node:vm";

/** TypeScript as JavaScript. Some builds of Node.js, such as Ubuntu's, need TypeScript's own compiler. */
function toJavaScript(code) {
  try {
    return stripTypeScriptTypes(code);
  } catch (err) {
    if (err.code !== "ERR_NO_TYPESCRIPT") throw err;
  }
  const tsc = process.env.PATH.split(":").map((dir) => path.join(dir, "tsc")).find(fs.existsSync);
  if (!tsc) throw new Error("TypeScript is needed. Run: npx -p typescript@5 node --test tests/*.test.mjs");
  const ts = createRequire(import.meta.url)(path.join(fs.realpathSync(tsc), "../../lib/typescript.js"));
  return ts.transpile(code, { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None });
}

const source = toJavaScript(fs.readFileSync(new URL("../pg_duckdb_adapter.ts", import.meta.url), "utf8"));

const folders = [];
export function temporaryFolder() {
  folders.push(fs.mkdtempSync(path.join(os.tmpdir(), "pg-duckdb-adapter-test-")));
  return folders.at(-1);
}
after(() => folders.forEach((folder) => fs.rmSync(folder, { recursive: true })));

/** Load the plugin with a stand-in editor. `run` answers the commands it starts. */
export function loadPlugin(connection, run = () => ({ code: 0, stdout: "1\n", stderr: "" })) {
  const cwd = temporaryFolder();
  const handlers = {};
  const calls = [];
  const statuses = [];
  const colors = [];
  const listeners = {};
  const menus = { explorer: [], tab: [] };
  const buffer = { text: "", path: "query.sql" };
  const state = { projects: { [cwd]: { connection: connection.name, database: "" } } };
  const known = {
    getCwd: () => cwd,
    getConfigDir: () => cwd,
    getEnv: (name) => (name === "HOME" || name === "PATH" ? process.env[name] : ""),
    getGlobalState: (key) => state[key],
    setGlobalState: (key, value) => void (state[key] = value),
    fileExists: (file) => fs.existsSync(file),
    on: (event, listener) => void (listeners[event] ??= []).push(listener),
    addFileExplorerMenuItem: (item) => void menus.explorer.push(item),
    addTabMenuItem: (item) => void menus.tab.push(item),
    readFile: (target) => {
      const file = target.value ?? target; // Menu items pass { value }
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    },
    writeFile: (file, text) => {
      if (fs.existsSync(file)) return false; // Like Fresh, never overwrites
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      return true;
    },
    splitWindow: async () => ({ splitId: 2 }),
    readDir: (dir) => fs.readdirSync(dir).map((name) => ({ name })),
    listSplits: () => [],
    getActiveBufferId: () => 1,
    getBufferInfo: () => (buffer.text ? { path: buffer.path } : null),
    // Fresh counts in UTF-8 bytes
    getBufferLength: () => Buffer.byteLength(buffer.text),
    getBufferText: async (_, start, end) => Buffer.from(buffer.text).subarray(start, end).toString(),
    addOverlay: (_id, _namespace, start, end, style) =>
      void colors.push([Buffer.from(buffer.text).subarray(start, end).toString(), style]),
    setStatus: (text) => void statuses.push(text),
    runOnTarget: async (command, args) => {
      calls.push({ command, args });
      return run(command, args);
    },
  };
  fs.writeFileSync(path.join(cwd, "pg_connections.json"), JSON.stringify([connection]));
  const editor = new Proxy(known, { get: (target, name) => target[name] ?? (() => undefined) });
  const context = vm.createContext({
    getEditor: () => editor,
    registerHandler: (name, handler) => void (handlers[name] = handler),
    console,
  });
  vm.runInContext(source, context);
  return { context, handlers, calls, statuses, colors, buffer, menus, listeners, editor: known, cwd };
}

/** Answers the plugin's commands by really running them. */
export function runCommand(command, args) {
  const env = { ...process.env };
  delete env.AI_AGENT; // These make DuckDB 2 print JSON instead of tables
  delete env.CLAUDECODE;
  const res = spawnSync(command, args, { encoding: "utf8", env });
  return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** DuckDB's command: DUCKDB if set, or the one the plugin finds. */
export const duckDb =
  process.env.DUCKDB || loadPlugin({ name: "none", host: "localhost" }).context.findDuckDb();
