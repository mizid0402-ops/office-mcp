import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Another process owns the data directory. */
export class DataLockedError extends Error {}

export function acquireDataLock(dataDir: string): { release(): void } {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "office.lock.sqlite"));
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA busy_timeout = 0;
      CREATE TABLE IF NOT EXISTS lock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        pid INTEGER NOT NULL,
        started_at TEXT NOT NULL
      );
      BEGIN EXCLUSIVE;
    `);
    db.prepare("INSERT OR REPLACE INTO lock VALUES (1, ?, ?)").run(process.pid, new Date().toISOString());
  } catch (error) {
    db.close();
    if (error instanceof Error &&
        (("code" in error && error.code === "SQLITE_BUSY") || /database is locked/i.test(error.message))) {
      throw new DataLockedError(`数据目录已被另一个办公室进程占用：${dataDir}`);
    }
    throw error;
  }
  return {
    release() {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction may already have ended.
      } finally {
        db.close();
      }
    },
  };
}

export function dataLocked(dataDir: string) {
  try {
    acquireDataLock(dataDir).release();
    return false;
  } catch (error) {
    if (error instanceof DataLockedError) return true;
    throw error;
  }
}
