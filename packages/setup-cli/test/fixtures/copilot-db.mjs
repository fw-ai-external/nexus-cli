import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

// node:sqlite in this process when the runtime has it, else the sqlite3 CLI,
// so fixtures build without the CLI (stock Windows has none).
const DatabaseSync = (() => {
  try {
    return process.getBuiltinModule?.("node:sqlite")?.DatabaseSync ?? null;
  } catch {
    return null;
  }
})();

/** Run `sql` against `dbPath`, creating it. */
export function runCopilotSql(dbPath, sql) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    return;
  }
  const result = spawnSync("sqlite3", [dbPath], { input: sql, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

export function createCopilotDb(dbPath) {
  runCopilotSql(dbPath, `
      CREATE TABLE accounts (id TEXT PRIMARY KEY, parent_account_id TEXT REFERENCES accounts(id));
      CREATE TABLE model_providers (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'openai', settings_json TEXT NOT NULL DEFAULT '{}',
        account_id TEXT REFERENCES accounts(id));
      CREATE TABLE provider_models (
        id TEXT PRIMARY KEY NOT NULL,
        provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL, wire_model TEXT, display_name TEXT NOT NULL,
        max_prompt_tokens INTEGER, max_output_tokens INTEGER, wire_api_override TEXT,
        supported_reasoning_efforts TEXT, UNIQUE (provider_id, model_id));
  `);
}

export function createCopilotStubDb(dbPath) {
  runCopilotSql(dbPath, `
      CREATE TABLE accounts (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE model_providers (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        type TEXT NOT NULL DEFAULT 'openai', settings_json TEXT NOT NULL DEFAULT '{}',
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE);
      CREATE TABLE provider_models (
        id TEXT PRIMARY KEY NOT NULL,
        provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL, wire_model TEXT, display_name TEXT NOT NULL,
        max_prompt_tokens INTEGER, max_output_tokens INTEGER,
        wire_api_override TEXT CHECK (wire_api_override IS NULL OR wire_api_override IN ('completions','responses')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        supported_reasoning_efforts TEXT, UNIQUE (provider_id, model_id));
      CREATE INDEX idx_provider_models_provider ON provider_models(provider_id);
      INSERT INTO model_providers (id, name) VALUES ('fc-test', 'Fireworks');
      INSERT INTO provider_models (id, provider_id, model_id, display_name)
        VALUES ('test-model', 'fc-test', 'example-model', 'Example model');
  `);
}
