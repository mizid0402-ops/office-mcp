import { closeSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import type { OfficeDb } from "./db.js";

const HEAD_BYTES = 4096, MAX_BYTES = 2_000_000, MAX_FILES = 200;
const month = (back: number, now = new Date()) => {
  const date = new Date(now.getFullYear(), now.getMonth() - back, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};

interface Head { mtime: number; title: string; lead: string; source: string | null }

export interface Report {
  /** Path below the reports folder, with forward slashes. */
  id: string;
  title: string;
  lead: string;
  source: string | null;
  at: string;
  seen: boolean;
  size: number;
}

function unquote(value: string) {
  try {
    return value.startsWith('"') ? String(JSON.parse(value)) : value;
  } catch {
    return value.slice(1);
  }
}

/** "key: value" lines between two "---" at the top. */
function frontMatter(text: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  const fields: Record<string, string> = {};
  for (const line of match?.[1].split(/\r?\n/) ?? []) {
    const [, key, value] = /^(\w+):\s*(.*)$/.exec(line) ?? [];
    if (key) fields[key] = unquote(value.trim());
  }
  return { fields, body: match ? text.slice(match[0].length) : text };
}

/**
 * The list of reports to read. It knows nothing but a folder of Markdown files, one subfolder a month, whoever wrote them,
 * and keeps only what the user has seen.
 */
export class Inbox {
  /** What the list shows of each report, by the time it was written. */
  private heads = new Map<string, Head>();

  constructor(private readonly db: OfficeDb, private readonly folder: string, /** Reports that are shown in some other way. */ private readonly elsewhere = () => new Set<string>()) {
    db.sqlite.exec("CREATE TABLE IF NOT EXISTS seen_reports (id TEXT PRIMARY KEY, mtime INTEGER NOT NULL)");
  }

  private files() {
    const found: { id: string; path: string; stat: Stats }[] = [];
    for (const name of [month(0), month(1)]) {
      let names: string[];
      try {
        names = readdirSync(join(this.folder, name));
      } catch {
        continue;
      }
      for (const file of names) {
        if (extname(file).toLowerCase() !== ".md") continue;
        const path = join(this.folder, name, file);
        try {
          const stat = statSync(path);
          if (stat.isFile()) found.push({ id: `${name}/${file}`, path, stat });
        } catch {
          // Gone in between.
        }
      }
    }
    return found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, MAX_FILES);
  }

  list(): Report[] {
    const files = this.files();
    if (!this.db.setting("inbox_since", "")) {
      // Reports from before the list existed are not news.
      this.db.setSetting("inbox_since", String(Date.now()));
      for (const { id, stat } of files) this.mark(id, stat.mtimeMs);
    }
    const seen = new Map(this.db.all<{ id: string; mtime: number }>("SELECT * FROM seen_reports").map(({ id, mtime }) => [id, mtime]));
    const elsewhere = this.elsewhere();
    const shown = files.filter(({ id }) => !elsewhere.has(id)), heads = new Map(shown.map(({ id, stat }) => {
      const known = this.heads.get(id);
      return [id, known?.mtime === stat.mtimeMs ? known : this.summary(stat, id)];
    }));
    this.heads = heads;
    return shown.map(({ id, stat }) => {
      const { mtime: _, ...head } = heads.get(id)!;
      return { id, ...head, at: stat.mtime.toISOString(), seen: seen.get(id) === Math.floor(stat.mtimeMs), size: stat.size };
    });
  }

  private summary(stat: Stats, id: string): Head {
    const head = this.head(stat, id), { fields, body } = head ?? frontMatter("");
    const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const heading = lines.find(line => /^#\s/.test(line));
    const lead = lines.find(line => !/^(#|---|>|\||```|<)/.test(line)) ?? "";
    return { /* Tried again next time if it could not be read. */ mtime: head ? stat.mtimeMs : 0, title: fields.title || heading?.replace(/^#\s+/, "") || basename(id, extname(id)),
      lead: (fields.summary || lead.replace(/^[-*]\s+/, "").replace(/\*\*|`/g, "")).slice(0, 120),
      source: fields.topic ? "办公室" : fields.source || null };
  }

  private head(stat: Stats, id: string) {
    const buffer = Buffer.alloc(Math.min(HEAD_BYTES, stat.size));
    try {
      const file = openSync(join(this.folder, id), "r");
      try {
        readSync(file, buffer, 0, buffer.length, 0);
      } finally {
        closeSync(file);
      }
    } catch {
      return undefined;
    }
    return frontMatter(buffer.toString("utf8").replace(/^\uFEFF/, ""));
  }

  /** Only what the list itself offers can be read, so a page cannot ask for other files. */
  private find(id: string) {
    const file = this.files().find(f => f.id === id);
    if (!file) throw new Error("报告不存在或已移走");
    const inside = relative(realpathSync(this.folder), realpathSync(file.path));
    if (inside.startsWith(`..${sep}`) || inside === ".." || /^[a-z]:/i.test(inside)) throw new Error("报告不在报告目录内");
    return file;
  }

  read(id: string) {
    const { path, stat } = this.find(id);
    if (stat.size > MAX_BYTES) throw new Error("报告过大，请直接打开文件");
    const { fields, body } = frontMatter(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    return { id, title: fields.title || null, source: fields.topic ? "办公室" : fields.source || null, at: stat.mtime.toISOString(), text: body };
  }

  private mark(id: string, mtime: number) {
    this.db.run("INSERT INTO seen_reports VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET mtime = excluded.mtime", id, Math.floor(mtime));
  }

  /** Without an id, everything. */
  setSeen(id: string | undefined, seen: boolean) {
    for (const file of id === undefined ? this.files() : [this.find(id)]) {
      if (seen) this.mark(file.id, file.stat.mtimeMs);
      else this.db.run("DELETE FROM seen_reports WHERE id = ?", file.id);
    }
  }
}

export { month };
