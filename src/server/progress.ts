import type { OfficeDb } from "./db.js";

/** Where the user was in the process of a task: the message at the top, how far into it, and what stood unfolded. */
export interface Place { item: string; into: number; open: string[] }
interface Row { id: string; version: string; at: number; place: string | null }

/** How far the user has read. Ids begin with what is read: "report:", "task:" for what a task came to, "process:" for its conversation. */
export class Progress {
  constructor(private readonly db: OfficeDb) {
    db.sqlite.exec("CREATE TABLE IF NOT EXISTS reading (id TEXT PRIMARY KEY, version TEXT NOT NULL, at REAL NOT NULL, place TEXT)");
  }

  save(id: string, version: string, at: number, place?: Place) {
    this.db.run("INSERT INTO reading VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version, at = excluded.at, place = excluded.place",
      id, version, at, place ? JSON.stringify(place) : null);
  }

  /** The part that has been read, from 0 to 1. What was changed since is read from the beginning. */
  at(id: string, version: string) {
    const row = this.rows(id)[0];
    return row?.version === version ? row.at : null;
  }

  /** A conversation only grows, so the place in it stays good. */
  place(id: string): Place | null {
    const place = this.rows(id)[0]?.place;
    return place ? JSON.parse(place) as Place : null;
  }

  all() {
    return new Map(this.rows().map(row => [row.id, row]));
  }

  drop(id: string) {
    this.db.run("DELETE FROM reading WHERE id = ?", id);
  }

  private rows(id?: string) {
    return id === undefined ? this.db.all<Row>("SELECT * FROM reading") : this.db.all<Row>("SELECT * FROM reading WHERE id = ?", id);
  }
}
