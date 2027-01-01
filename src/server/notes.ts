import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Two Markdown files that every task shares. They belong to the user, who may edit them with anything. */
const noteFiles = {
  rules: { file: "协作要求.md", title: "协作要求" },
  preferences: { file: "用户偏好.md", title: "用户偏好" },
} as const;
export type NoteKind = keyof typeof noteFiles;

/** Both go along with every call, so they have to stay short. */
const NOTE_LIMIT = 4000;

export interface RuleNote { kind: "rules"; title: string; symptom: string; cause?: string; rule: string }
export interface PreferenceNote { kind: "preferences"; title: string; text: string; user_quote?: string }
export type Note = (RuleNote | PreferenceNote) & { topic?: string };

const line = (text: string) => text.replace(/\s*\r?\n\s*/g, " ").trim();
const day = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

/** The text before the first "## ", then one part per heading. */
const sections = (text: string) => text.split(/^(?=##\s)/m);
const headingOf = (section: string) => /^##\s+(.*)/.exec(section)?.[1].trim();

export class Notes {
  constructor(readonly folder: string) {}

  path(kind: NoteKind) {
    return join(this.folder, noteFiles[kind].file);
  }

  read(kind: NoteKind) {
    const path = this.path(kind);
    return existsSync(path) ? readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim() : "";
  }

  /** For a model: whole entries only, the newest last, so an overlong file loses its oldest entries first. */
  brief(kind: NoteKind) {
    const parts = sections(this.read(kind)).filter(part => headingOf(part)).map(part => part.trim());
    const kept: string[] = [];
    let length = 0;
    for (const part of parts.reverse()) {
      if ((length += part.length) > NOTE_LIMIT) break;
      kept.unshift(part);
    }
    return kept.join("\n\n");
  }

  /** Adds an entry, or replaces the one with the same title. Everything else in the file stays as it is. */
  save(note: Note) {
    const title = line(note.title).replace(/^#+\s*/, "");
    const source = `${note.topic ? `${line(note.topic)} · ` : ""}${day()}`;
    const entry = [`## ${title}`, ...(note.kind === "rules" ? [
      `- 现象：${line(note.symptom)}`, ...(note.cause ? [`- 原因：${line(note.cause)}`] : []), `- 要求：${line(note.rule)}`, `- 来源：${source}`,
    ] : [
      `- 偏好：${line(note.text)}`, note.user_quote ? `- 原话：「${line(note.user_quote)}」（${day()}）` : `- 待确认：由模型推测（${source}）`,
    ])].join("\n");
    const parts = this.parts(note.kind), at = parts.findIndex(part => headingOf(part) === title);
    if (at >= 0 && note.kind === "preferences" && !note.user_quote && /^- 原话：/m.test(parts[at])) {
      throw new Error(`「${title}」已有用户原话，推测不能覆盖`);
    }
    if (at >= 0) parts[at] = entry;
    else parts.push(entry);
    if (parts.slice(1).join("").length > NOTE_LIMIT) {
      throw new Error(`「${noteFiles[note.kind].title}」超过 ${NOTE_LIMIT} 字。请先合并重复条目或移除过时条目，再写入`);
    }
    this.write(note.kind, parts);
    return { file: this.path(note.kind), title, replaced: at >= 0 };
  }

  remove(kind: NoteKind, title: string) {
    const parts = this.parts(kind), at = parts.findIndex(part => headingOf(part) === line(title));
    if (at < 0) throw new Error(`没有「${title}」这一条。现有：${parts.map(headingOf).filter(Boolean).join("、") || "无"}`);
    parts.splice(at, 1);
    this.write(kind, parts);
    return { file: this.path(kind), title: line(title), removed: true };
  }

  private parts(kind: NoteKind) {
    const [head, ...rest] = sections(this.read(kind));
    // A file that starts with an entry has nothing before it.
    return headingOf(head) ? [`# ${noteFiles[kind].title}`, head, ...rest] : [head.trim() || `# ${noteFiles[kind].title}`, ...rest];
  }

  private write(kind: NoteKind, parts: readonly string[]) {
    mkdirSync(this.folder, { recursive: true });
    const path = this.path(kind);
    writeFileSync(`${path}.tmp`, `${parts.map(part => part.trim()).join("\n\n")}\n`, "utf8");
    renameSync(`${path}.tmp`, path);
  }
}
