import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export const stamp = () => new Date().toISOString();

export class OfficeDb {
  readonly sqlite: DatabaseSync;

  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.sqlite = new DatabaseSync(join(dataDir, "office.sqlite"));
    this.sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  setting(key: string, fallback: string) {
    return this.one<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value ?? fallback;
  }

  setSetting(key: string, value: string) {
    this.run("INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  /** Kept across restarts so that a panel left open keeps working. */
  get panelKey() {
    this.run("INSERT OR IGNORE INTO settings VALUES ('panel_key', ?)", randomUUID());
    return this.setting("panel_key", "");
  }

  run(sql: string, ...params: SQLInputValue[]) {
    return this.sqlite.prepare(sql).run(...params);
  }

  one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.sqlite.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.sqlite.prepare(sql).all(...params) as T[];
  }

  close() {
    this.sqlite.close();
  }
}
