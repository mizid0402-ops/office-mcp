import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_MODELS = 3;
/** `script` is what the skill's script calls the maker. */
const makers = [{ id: "claude", name: "Claude", script: "claude" }, { id: "gpt", name: "GPT", script: "codex" }, { id: "gemini", name: "Gemini", script: "gemini" }] as const;

interface Entry { id?: string; status?: string }
interface ModelsFile { updated_at?: string; tiers?: Record<string, Record<string, Entry | undefined> | undefined> }

export interface LibraryView {
  /** Where the list comes from: the skill's own file, the copy kept here, or nowhere. */
  from: "skill" | "copy" | "none";
  updated: string | null;
  makers: { id: string; name: string; models: string[]; /** Only its own tool may use these; nobody hands them work. */ own: boolean; /** Switched off by the user: nobody hands them new work. */ off: boolean }[];
}

/** The models the skill chooses from. Only the skill changes the list; the window shows it, keeps a copy for when it is gone, and says which makers are switched off. */
export class Library {
  private copied = "";

  constructor(private readonly workDir: string, private readonly dataDir: string) {}

  private load(path: string): { text: string; file: ModelsFile } | undefined {
    try {
      const text = readFileSync(path, "utf8").replace(/^\uFEFF/, ""), file = JSON.parse(text) as ModelsFile;
      return file && typeof file.tiers === "object" && file.tiers ? { text, file } : undefined;
    } catch {
      return undefined;
    }
  }

  private get switches() { return join(this.workDir, "switches.json"); }

  /** The script hands out nothing while it cannot read this file, so then all of them are off. */
  private closed(): string[] {
    try {
      const { off } = JSON.parse(readFileSync(this.switches, "utf8")) as { off: unknown };
      if (Array.isArray(off)) return off.filter(name => typeof name === "string");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    }
    return makers.map(({ script }) => script);
  }

  /** The skill's script reads this before it hands out work, with or without the office. */
  use(id: string, on: boolean) {
    const maker = makers.find(maker => maker.id === id);
    if (!maker) throw new Error("模型库里没有这家公司");
    const off = this.closed().filter(name => name !== maker.script);
    if (!on) off.push(maker.script);
    mkdirSync(this.workDir, { recursive: true });
    writeFileSync(`${this.switches}.tmp`, `${JSON.stringify({ off })}\n`, "utf8");
    renameSync(`${this.switches}.tmp`, this.switches);
  }

  read(): LibraryView {
    const copy = join(this.dataDir, "models.json"), own = this.load(join(this.workDir, "models.json"));
    if (own && own.text !== this.copied) {
      try {
        writeFileSync(`${copy}.tmp`, own.text, "utf8");
        renameSync(`${copy}.tmp`, copy);
        this.copied = own.text;
      } catch {
        // The list itself is there, so the copy can wait.
      }
    }
    const off = this.closed(), found = own ?? this.load(copy), tiers = Object.values(found?.file.tiers ?? {});
    return { from: own ? "skill" : found ? "copy" : "none", updated: typeof found?.file.updated_at === "string" ? found.file.updated_at : null,
      makers: makers.map(({ id, name, script }) => {
        const entries = tiers.map(tier => tier?.[id]).filter((entry): entry is Entry & { id: string } => typeof entry?.id === "string" &&
          entry.status !== "placeholder" && entry.status !== "unavailable");
        const shared = entries.filter(entry => entry.status !== "host_only");
        return { id, name, models: [...new Set((shared.length ? shared : entries).map(entry => entry.id))].slice(0, MAX_MODELS), own: !shared.length && entries.length > 0, off: off.includes(script) };
      }) };
  }
}
