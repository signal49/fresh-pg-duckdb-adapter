// Results files open as formatted Markdown, not as Markdown source.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPlugin } from "./plugin.mjs";

const connection = { name: "pg", host: "localhost" };

/** Open `file` in the project. `english` is whether Fresh knows the command's English name. */
async function open(plugin, file, { english = true } = {}) {
  const shown = [];
  plugin.buffer.text = "# Result";
  plugin.buffer.path = `${plugin.cwd}/${file}`;
  plugin.editor.runCommand = async (name) => {
    if (!english) throw new Error("no such command");
    shown.push(name);
  };
  plugin.editor.setViewMode = (_, mode) => void shown.push(mode);
  for (const event of ["after_file_open", "buffer_activated", "buffer_activated"]) {
    for (const listener of plugin.listeners[event]) listener({ buffer_id: 1 });
  }
  await new Promise((done) => setTimeout(done, 5));
  return shown;
}

test("a results file is formatted once each time it is opened", async () => {
  const plugin = loadPlugin(connection);
  assert.deepEqual(await open(plugin, "pg-results/2026-12-26-file-1.md"), ["Markdown: Rendered Mode"]);
  assert.deepEqual(await open(plugin, "pg-results/2026-12-26-file-1.md"), []); // Keeps the user's choice
  for (const listener of plugin.listeners.buffer_closed) listener({ buffer_id: 1 });
  assert.deepEqual(await open(plugin, "pg-results/2026-12-26-file-1.md"), ["Markdown: Rendered Mode"]);
});

test("it is formatted when Fresh is in another language", async () => {
  const shown = await open(loadPlugin(connection), "pg-results/2026-12-26-file-1.md", { english: false });
  assert.deepEqual(shown, ["compose"]);
});

test("other files are left alone", async () => {
  for (const file of ["README.md", "pg-results/2026-12-26-q-1.csv", "query.sql"]) {
    assert.deepEqual(await open(loadPlugin(connection), file), [], file);
  }
});
