import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { applyPatch, blobOf, changesOf, createBaseline, makeCopyFromBaseline, movedOn, removeCopy, type Baseline, type Copy } from "./copy.js";
import { stamp, type OfficeDb } from "./db.js";
import type { ConferenceSettings } from "./settings.js";
import { alive } from "./work.js";

/** How a model stands at the end of an answer, in the words it was asked to use. */
export interface Stance { kind: "agree" | "more" | "differ" | "user" | "none"; text: string }
/** `applying` and `rolling_back` are noted down before the first file is written. Left behind, they tell that the office ended or failed in the middle. */
export type SeatState = "none" | "pending" | "applying" | "auto_applied" | "applied" | "rolling_back" | "rolled_back" | "discarded";
export interface FileChange { path: string; plus: number; minus: number; deleted?: boolean; binary?: boolean; /** A link, another repository, or text that is not UTF-8: nothing a patch carries over faithfully here. */ special?: boolean }

/** What a file of the project was before a patch went in, and what it became. Null where there is no file. */
interface Written { path: string; beforeHash: string | null; after?: string | null }
interface Seat {
  run: string; label: string; key: string; copy?: Copy; files: FileChange[]; /** The hash of the patch. */ mark: string; state: SeatState;
  /** Why the changes did not go into the project by themselves, or what the user has to look at. */
  reason?: string;
  stance: Stance;
  /** When it last changed something and when it last answered, counted in answers. */
  touched: number; spoke: number;
  /** Goes up with each change of the patch, also where it returns to an earlier one. */
  rev: number;
  /** Whether the answer that made this patch was given to its end. */
  authorOk: boolean;
  /** The others are not told all of this patch, since it is too long. */
  truncated: boolean;
  /** Which patch of each other seat it was last told, by their keys. */
  given: Record<string, number>;
  /** The state before the writing that goes on. */
  was?: SeatState;
  written?: Written[]; /** Folders that only came with the patch. */ made?: string[];
}
interface Meeting {
  id: string; task: string; words: string; rounds: number; hands: boolean; beat: number; baseline?: Baseline; seats: Seat[];
  /** Missing while it goes on. */
  conclusion?: string;
  /** Why there are no copies although they were wanted. */
  note?: string;
  /** The office ended while a model may have been at work, so the copies have to be looked at again. */
  needsRefresh?: boolean;
}

export interface SeatView { seat: string; label: string; state: SeatState; files: FileChange[]; plus: number; minus: number; conflicts: string[]; reason: string | null }
export interface WorkshopView {
  id: string; words: string; running: boolean; conclusion: string; note: string | null; seats: SeatView[];
  /** Earlier discussions with changes that the user can still take in or take back. */
  earlier?: WorkshopView[];
}

/** Has a model that did not write a change look at it alone. Returns why it may not go in, or nothing. */
export type Review = (author: string, patch: string) => Promise<string>;

const LOCK_WAIT_MS = 15_000, LARGE = 2_000_000, HALTED = "讨论已停止或主控已开始新一轮";
/** So much of the others' changes is read out to the next model. */
const SHOWN_LINES = 200, SHOWN_WIDTH = 400;
/** These change what programs do or hold secrets, so they never go in by themselves. */
const PROTECTED = /(^|\/)((agents|claude|gemini)\.md|package(-lock)?\.json|\.npmrc|\.mcp\.json|\.env[^/]*|[^/]*\.(pem|key|pfx|p12)|id_(rsa|ed25519)[^/]*)$|(^|\/)\.(claude|codex|gemini|github)\//i;

/** These run by themselves, or fetch what does: when something is built, installed, tested or opened. Another model has to review them on their own before they go in. */
const SCRIPT = new RegExp(["\\.(ps1|psm1|bat|cmd|vbs|sh|bash|zsh)$", "(^|/)(scripts?|tools|bin|hooks|\\.husky|\\.githooks|\\.vscode)/",
  "(^|/)(makefile|justfile|dockerfile|tsconfig[^/]*\\.json|(gulp|grunt)file\\.[^/]+|[^/]+\\.config\\.[cm]?[jt]s|conftest\\.py|setup\\.py|noxfile\\.py|\\.pnpmfile\\.[^/]+|\\.yarnrc[^/]*|yarn\\.lock|pnpm-lock\\.yaml|\\.gitattributes|\\.gitmodules)$"].join("|"), "i");
const runsItself = (files: readonly FileChange[], patch: string) => files.some(({ path }) => SCRIPT.test(path)) || /^\+#!/m.test(patch);

const hash = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const hashOf = (path: string) => existsSync(path) ? hash(readFileSync(path)) : null;
const total = (files: readonly FileChange[], of: "plus" | "minus") => files.reduce((sum, file) => sum + file[of], 0);
const applied = ({ state }: Seat) => state === "applied" || state === "auto_applied";
const unsettled = ({ state }: Seat) => state === "applying" || state === "rolling_back";

/** A patch file by file, in the order git lists them. Within a change every line begins with a mark, so a heading cannot be feigned. */
const sections = (patch: string) => `\n${patch}`.split("\ndiff --git ").slice(1).map(part => {
  const lines = part.replace(/\n$/, "").split("\n"), start = lines.findIndex(line => line.startsWith("@@"));
  return { head: start < 0 ? lines : lines.slice(0, start), body: start < 0 ? [] : lines.slice(start) };
});

export function readPatch(patch: string, files: readonly string[]): FileChange[] {
  const parts = sections(patch);
  return files.map((path, index) => {
    const { head, body } = parts[index], has = (found: RegExp) => head.some(line => found.test(line));
    return { path, plus: body.filter(line => line[0] === "+").length, minus: body.filter(line => line[0] === "-").length,
      ...(has(/^deleted file mode /) ? { deleted: true } : {}), ...(has(/^(GIT binary patch|Binary files )/) ? { binary: true } : {}),
      // A file that became a link is written as two parts.
      ...(parts.length !== files.length || has(/^(new file mode|deleted file mode|old mode|new mode|index \S+) (120000|160000)$/) || body.some(line => line.includes("\uFFFD")) ? { special: true } : {}) };
  });
}

/** What of a patch is read out to the others, and whether something is missing there. */
function readOut(patch: string) {
  const lines = sections(patch).flatMap(({ head, body }) => body.length ? [`--- ${head[0]}`, ...body] : []);
  const shown = lines.slice(0, SHOWN_LINES).map(line => line.length > SHOWN_WIDTH ? `${line.slice(0, SHOWN_WIDTH)}…（本行还有 ${line.length - SHOWN_WIDTH} 个字符没有列出）` : line);
  return { shown: [...shown, ...(lines.length > SHOWN_LINES ? [`（还有 ${lines.length - SHOWN_LINES} 行没有列出）`] : [])],
    truncated: lines.length > SHOWN_LINES || lines.some(line => line.length > SHOWN_WIDTH) };
}

/** A folder that is really a link would lead the writing to another place. */
function keepInside(root: string, paths: readonly string[]) {
  const real = realpathSync.native(root);
  for (const path of paths) {
    let at = root;
    for (const part of path.split("/")) {
      const next = join(at, part), found = lstatSync(next, { throwIfNoEntry: false });
      if (!found) break;
      const away = found.isSymbolicLink() ? ".." : relative(real, realpathSync.native(next));
      if (/^\.\.([\\/]|$)/.test(away) || isAbsolute(away)) throw new Error(`路径经过符号链接或目录联接，没有写入：${path}`);
      at = next;
      if (!found.isDirectory()) break;
    }
  }
}

/** Held by one office for one project at a time. Every office of this user finds it at the same place, whichever data it keeps. */
export const lockOf = (root: string) => {
  const real = realpathSync.native(root);
  return join(tmpdir(), "office-mcp-locks", `${hash(process.platform === "win32" ? real.toLowerCase() : real).slice(0, 16)}.lock`);
};
const holder = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as { pid: number; token: string };
  } catch {
    // Let go of, or being written at this moment.
    return undefined;
  }
};

/** Only one at a time writes to a project, whichever discussion it comes from. */
export async function withProjectLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const path = lockOf(root), token = randomBytes(8).toString("hex");
  mkdirSync(dirname(path), { recursive: true });
  for (const until = Date.now() + LOCK_WAIT_MS; ;) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, token }), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (clearLeft(path, token)) continue;
      if (Date.now() > until) throw new Error(`该项目正在写入其他改动，请稍后再试（${path}）`);
      await new Promise(done => setTimeout(done, 100));
    }
  }
  try {
    return await work();
  } finally {
    if (holder(path)?.token === token) rmSync(path, { force: true });
  }
}

/** Clears a lock whose program is gone, however old or new it is. Moved aside first, so that only one office clears it. */
function clearLeft(path: string, token: string) {
  const found = holder(path), aside = `${path}.${token}`;
  if (!found || alive(found.pid)) return false;
  try {
    renameSync(path, aside);
  } catch {
    // Another office was faster.
    return false;
  }
  // Someone may have cleared it and taken a new one since it was read. That one is given back.
  if (holder(aside)?.token !== found.token) linkSync(aside, path);
  rmSync(aside, { force: true });
  return true;
}

/** Each model of a discussion works in a copy of its own. What comes of it goes into the project only from here. */
export class Workshop {
  constructor(private readonly db: OfficeDb, private readonly workDir: string, private readonly settings: () => ConferenceSettings) {
    db.sqlite.exec("CREATE TABLE IF NOT EXISTS conference_meetings (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, at TEXT NOT NULL, meeting_json TEXT NOT NULL)");
    // Writing that was cut off when the office ended. Nothing is written for it here.
    for (const meeting of this.all()) for (const seat of meeting.seats.filter(unsettled)) {
      try {
        this.judge(meeting, seat);
      } catch (error) {
        seat.reason = `写入或撤回中断，请人工核对：${(error as Error).message}`;
      }
      this.save(meeting);
    }
  }

  private home = (id: string) => join(this.db.dataDir, "workshop", id);
  private patchOf = (meeting: Meeting, seat: Seat) => join(this.home(meeting.id), `${seat.key}.patch`);
  private beforeOf = (meeting: Meeting, seat: Seat) => join(this.home(meeting.id), `${seat.key}.before`);

  private find(id: string) {
    const found = this.look(id);
    if (!found) throw new Error("这场讨论的成果已清理");
    return found;
  }

  private look(id: string) {
    const row = this.db.one<{ meeting_json: string }>("SELECT meeting_json FROM conference_meetings WHERE id = ?", id);
    return row && JSON.parse(row.meeting_json) as Meeting;
  }

  private all = () => this.db.all<{ meeting_json: string }>("SELECT meeting_json FROM conference_meetings").map(({ meeting_json }) => JSON.parse(meeting_json) as Meeting);
  private of = (task: string) => this.db.all<{ meeting_json: string }>("SELECT meeting_json FROM conference_meetings WHERE task_id = ? ORDER BY rowid", task)
    .map(({ meeting_json }) => JSON.parse(meeting_json) as Meeting);

  private seat(meeting: Meeting, run: string) {
    const seat = meeting.seats.find(seat => seat.run === run);
    if (!seat) throw new Error("该模型不在这场讨论中");
    return seat;
  }

  private save(meeting: Meeting) {
    this.db.run("UPDATE conference_meetings SET at = ?, meeting_json = ? WHERE id = ?", stamp(), JSON.stringify(meeting), meeting.id);
  }

  open(task: string, words: string, seats: readonly { id: string; label: string }[], rounds: number, hands: boolean) {
    const meeting: Meeting = { id: randomBytes(4).toString("hex"), task, words, rounds, hands, beat: 0,
      seats: seats.map(({ id, label }, index) => ({ run: id, label, key: `seat-${index + 1}`, files: [], mark: "", state: "none", stance: { kind: "none", text: "" }, touched: 0, spoke: 0,
        rev: 0, authorOk: false, truncated: false, given: {} })) };
    this.db.run("INSERT INTO conference_meetings VALUES (?, ?, ?, ?)", meeting.id, task, stamp(), JSON.stringify(meeting));
    return meeting.id;
  }

  /** The copy a model works in, made when it is first needed. All begin from the same state of the project. */
  async desk(id: string, run: string, project: string): Promise<string | undefined> {
    const meeting = this.find(id), seat = this.seat(meeting, run);
    if (!meeting.hands) return undefined;
    try {
      meeting.baseline ??= await createBaseline(project);
      seat.copy ??= await makeCopyFromBaseline(meeting.baseline, join(this.home(id), seat.key));
    } catch (error) {
      meeting.hands = false;
      meeting.note = `${(error as Error).message}，本场只讨论`;
    }
    this.save(meeting);
    return meeting.hands ? seat.copy!.cwd : undefined;
  }

  /** Notes down where a model stands and what its copy looks like after an answer, or after an attempt that came to nothing (`answered`). Tells whether the copy has changed since the last one. */
  async record(id: string, run: string, stance?: Stance, answered = !!stance) {
    const meeting = this.find(id), seat = this.seat(meeting, run), { mark } = seat;
    if (seat.copy && (seat.state === "none" || seat.state === "pending")) {
      const { patch, files } = await changesOf(seat.copy, seat.copy.base, []);
      writeFileSync(this.patchOf(meeting, seat), patch, "utf8");
      Object.assign(seat, { files: readPatch(patch, files), mark: patch && hash(patch), state: files.length ? "pending" : "none" } satisfies Partial<Seat>);
      if (seat.mark !== mark) Object.assign(seat, { rev: seat.rev + 1, authorOk: answered, truncated: readOut(patch).truncated } satisfies Partial<Seat>);
    }
    meeting.beat++;
    if (seat.mark !== mark) seat.touched = meeting.beat;
    if (stance) Object.assign(seat, { stance, spoke: meeting.beat });
    this.save(meeting);
    return seat.mark !== mark;
  }

  /** What the others have changed in their copies, as a model is told. The key is another one after each change. */
  told(id: string, run: string) {
    // A message may be sent again long after the discussion.
    const meeting = this.look(id);
    if (!meeting) return [];
    const others = meeting.seats.filter(seat => seat.run !== run && seat.rev && seat.state !== "discarded");
    if (meeting.conclusion === undefined) {
      this.seat(meeting, run).given = Object.fromEntries(others.map(({ key, rev }) => [key, rev]));
      this.save(meeting);
    }
    return others.map(seat => {
      const list = seat.files.map(file => `- ${file.path}（${file.binary ? "二进制" : `+${file.plus} −${file.minus}`}${file.deleted ? "，删除" : ""}）`);
      return { key: `copy ${id} ${seat.key} ${seat.rev}`, label: `${seat.label} 在自己副本里的改动`,
        text: list.length ? [...list, ...readOut(readFileSync(this.patchOf(meeting, seat), "utf8")).shown].join("\n") : "已撤销副本里的全部改动" };
    });
  }

  /** Ends a discussion. With `settle`, copies nobody used are removed and small changes go into the project, until `cancelled` tells that this is not wanted any more. */
  async finish(id: string, conclusion: string, settle: boolean, cancelled = () => false, review?: Review) {
    const meeting = this.find(id);
    meeting.conclusion = conclusion;
    for (const seat of settle ? meeting.seats : []) if (seat.copy && !seat.files.length) {
      await this.clear(seat);
    }
    this.save(meeting);
    if (!settle || !this.settings().auto_apply_small) return;
    for (const { run } of meeting.seats.filter(({ state }) => state === "pending")) {
      const seat = this.seat(meeting, run);
      let reason = cancelled() ? HALTED : this.obstacle(meeting, seat);
      if (!reason) {
        const patch = readFileSync(this.patchOf(meeting, seat), "utf8");
        // What is reviewed has to be what goes in, which is checked against the same mark.
        if (hash(patch) !== seat.mark) reason = "补丁文件已变化，请重新核对";
        else if (runsItself(seat.files, patch)) reason = review ? await review(run, patch) : "含会自动执行的脚本，没有经过单独审查";
      }
      if (!reason) try {
        await this.apply(id, run, cancelled);
        continue;
      } catch (error) {
        reason = (error as Error).message;
      }
      const now = this.find(id);
      this.seat(now, run).reason = reason;
      this.save(now);
    }
  }

  /** Discussions that were cut off when the office ended. They do not go on, but their copies have to be looked at again. */
  unfinished = () => this.all().filter(({ conclusion, needsRefresh }) => conclusion === undefined || needsRefresh).map(({ id, task }) => ({ id, task }));

  /** Ends a discussion while a model may still be at work in its copy. */
  cutOff(id: string, conclusion: string) {
    const meeting = this.find(id);
    meeting.conclusion ??= conclusion;
    meeting.needsRefresh = true;
    this.save(meeting);
  }

  /** Looks at the copies again, after someone may have worked in them unseen. */
  async refresh(id: string) {
    for (const { run, copy } of this.find(id).seats) if (copy) await this.record(id, run);
    const meeting = this.find(id);
    meeting.needsRefresh = undefined;
    this.save(meeting);
  }

  private async clear(seat: Seat) {
    const { copy } = seat;
    seat.copy = undefined;
    if (copy) await removeCopy(copy).catch(error => console.error(`副本没有清理：${(error as Error).message}`));
  }

  private conflicts(meeting: Meeting, seat: Seat) {
    const own = new Set(seat.files.map(({ path }) => path.toLowerCase()));
    return meeting.seats.filter(other => other !== seat && other.state !== "discarded" && other.files.some(({ path }) => own.has(path.toLowerCase())));
  }

  /** Why changes have to wait for the user, or nothing. */
  private obstacle(meeting: Meeting, seat: Seat) {
    const { small_change: { max_files, max_lines } } = this.settings(), { files } = seat, lines = total(files, "plus") + total(files, "minus");
    const conflicts = this.conflicts(meeting, seat), guarded = files.find(({ path }) => PROTECTED.test(path));
    if (!seat.authorOk) return "产生这份改动的回答没有完成";
    if (conflicts.length) return `与 ${conflicts.map(({ label }) => label).join("、")} 改了同一文件`;
    if (files.length > max_files) return `改动 ${files.length} 个文件，超过 ${max_files} 个`;
    if (lines > max_lines) return `改动 ${lines} 行，超过 ${max_lines} 行`;
    if (files.some(({ deleted }) => deleted)) return "含删除的文件";
    if (files.some(({ binary, special }) => binary || special)) return "含二进制文件、链接或非 UTF-8 文字";
    if (guarded) return `含受保护的文件 ${guarded.path}`;
    if (seat.truncated) return "改动太长，没有完整转给其他模型";
    // Whoever agreed before the last change, or was not told of it, has not seen it.
    if (!meeting.seats.some(other => other !== seat && other.stance.kind === "agree" && other.spoke > seat.touched && other.given[seat.key] === seat.rev)) return "没有其他模型表示一致";
    return "";
  }

  /** Everything that changes a result happens in here: one at a time for each project, on what is noted down at that moment. */
  private write(id: string, run: string, work: (meeting: Meeting, seat: Seat, root: string) => Promise<void>) {
    const { baseline } = this.find(id);
    if (!baseline) throw new Error("这场讨论没有改动");
    return withProjectLock(baseline.root, async () => {
      const meeting = this.find(id);
      await work(meeting, this.seat(meeting, run), baseline.root);
      this.save(meeting);
    });
  }

  /** Takes the changes of one model into the project, or leaves the project as it is and says why. `cancelled` comes with changes that go in by themselves, and tells when they no longer should. */
  async apply(id: string, run: string, cancelled?: () => boolean) {
    const goOn = () => { if (cancelled?.()) throw new Error(HALTED); };
    await this.write(id, run, async (meeting, seat, root) => {
      goOn();
      if (seat.state !== "pending" && seat.state !== "rolled_back") throw new Error("没有可以采纳的改动");
      if (seat.files.some(({ special }) => special)) throw new Error("改动含链接、子仓库或非 UTF-8 文字，请交给主控处理");
      // Read once: what is checked here is what goes in, whatever happens to the file.
      const paths = seat.files.map(({ path }) => path), patch = readFileSync(this.patchOf(meeting, seat), "utf8");
      if (hash(patch) !== seat.mark) throw new Error("补丁文件已变化，请重新核对");
      keepInside(root, paths);
      const moved = await movedOn(meeting.baseline!, paths);
      if (moved.length) throw new Error(`项目里的文件已有新改动，没有写入：${moved.join("、")}`);
      await applyPatch(root, patch, true);
      // Git took its time, so both are looked at once more right before writing.
      goOn();
      keepInside(root, paths);
      const before = this.beforeOf(meeting, seat), made = new Set<string>();
      rmSync(before, { recursive: true, force: true });
      const written = paths.map((path): Written => {
        const from = join(root, path), to = join(before, path);
        if (existsSync(from)) {
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(from, to);
        }
        for (let folder = dirname(from); !existsSync(folder); folder = dirname(folder)) made.add(folder);
        return { path, beforeHash: hashOf(to) };
      });
      // The deepest folders first, as they have to be removed.
      Object.assign(seat, { written, made: [...made].sort((a, b) => b.length - a.length), was: seat.state, state: "applying", reason: undefined } satisfies Partial<Seat>);
      this.save(meeting);
      try {
        await applyPatch(root, patch);
        for (const [index, file] of written.entries()) {
          file.after = hashOf(join(root, file.path));
          if (!seat.files[index].deleted && file.after === null) throw new Error(`git apply 失败：未能写入 ${file.path}`);
        }
      } catch (error) {
        await this.takeOut(meeting, seat, root, patch).catch(problem => console.error(problem));
        throw this.broken(meeting, seat, error as Error);
      }
      seat.state = cancelled ? "auto_applied" : "applied";
    });
  }

  /** Takes out what git has written before it failed. A file that is neither as before nor as the patch makes it may be the user's own work, and stays. */
  private async takeOut(meeting: Meeting, seat: Seat, root: string, patch: string) {
    const before = this.beforeOf(meeting, seat), blobs = sections(patch).map(({ head }) => head.map(line => /^index \w+\.\.(\w+)/.exec(line)?.[1]).find(Boolean));
    for (const [index, file] of seat.written!.entries()) {
      const at = join(root, file.path), now = hashOf(at);
      if (now === file.beforeHash) continue;
      // Git removes a file before it writes it anew.
      if (now === null || blobs[index] && (await blobOf(root, file.path)).startsWith(blobs[index]) && hashOf(at) === now) this.restore(root, before, [file], []);
    }
    this.restore(root, before, [], seat.made!);
  }

  /** Where writing that did not come to its end has left the project, by the files themselves. What is not plain is left for the user to look at. */
  private judge(meeting: Meeting, seat: Seat) {
    const other = (than: "beforeHash" | "after") => seat.written!.filter(file => hashOf(join(meeting.baseline!.root, file.path)) !== file[than]).map(({ path }) => path);
    const changed = other("beforeHash");
    seat.reason = undefined;
    if (!changed.length) seat.state = seat.state === "applying" ? seat.was! : "rolled_back";
    else if (seat.state === "rolling_back" && !other("after").length) seat.state = seat.was!;
    else seat.reason = `${seat.state === "applying" ? "写入" : "撤回"}没有完成，请人工核对：${changed.join("、")}。原文件备份在 ${this.beforeOf(meeting, seat)}`;
  }

  /** Notes down how far it came, and returns what to tell the user. */
  private broken(meeting: Meeting, seat: Seat, error: Error) {
    this.judge(meeting, seat);
    this.save(meeting);
    return seat.reason ? new Error(`${error.message}。${seat.reason}`) : error;
  }

  private restore(root: string, before: string, written: readonly Written[], made: readonly string[]) {
    for (const { path, beforeHash } of written) {
      const to = join(root, path);
      if (beforeHash === null) {
        rmSync(to, { force: true });
        continue;
      }
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(join(before, path), to);
    }
    for (const folder of made) try {
      rmdirSync(folder);
    } catch {
      // Something else is in there by now, or it never came to be.
    }
  }

  /** Puts the files back as they were, unless someone has worked on them since. */
  async rollback(id: string, run: string) {
    await this.write(id, run, async (meeting, seat, root) => {
      if (!applied(seat)) throw new Error("没有可以撤回的改动");
      keepInside(root, seat.written!.map(({ path }) => path));
      const later = seat.written!.filter(({ path, after }) => hashOf(join(root, path)) !== after).map(({ path }) => path);
      if (later.length) throw new Error(`这些文件在采纳之后又改过，没有撤回：${later.join("、")}`);
      Object.assign(seat, { was: seat.state, state: "rolling_back" } satisfies Partial<Seat>);
      this.save(meeting);
      try {
        this.restore(root, this.beforeOf(meeting, seat), seat.written!, seat.made!);
      } catch (error) {
        throw this.broken(meeting, seat, error as Error);
      }
      seat.state = "rolled_back";
    });
  }

  /** Also how the user puts an end to writing that was cut off, once the files have been looked at. The project stays as it is. */
  async discard(id: string, run: string) {
    await this.write(id, run, async (meeting, seat) => {
      if (applied(seat)) throw new Error("改动已在项目里，请先撤回");
      await this.clear(seat);
      rmSync(this.patchOf(meeting, seat), { force: true });
      Object.assign(seat, { state: "discarded", reason: undefined } satisfies Partial<Seat>);
    });
  }

  patch(id: string, run: string) {
    const meeting = this.find(id), path = this.patchOf(meeting, this.seat(meeting, run));
    if (!existsSync(path)) return { patch: "" };
    const large = statSync(path).size > LARGE;
    return { patch: large ? "" : readFileSync(path, "utf8"), large };
  }

  belongs(id: string, task: string) {
    if (this.find(id).task !== task) throw new Error("这场讨论不属于该任务");
  }

  private show = (meeting: Meeting): WorkshopView => ({ id: meeting.id, words: meeting.words, running: meeting.conclusion === undefined, conclusion: meeting.conclusion ?? "", note: meeting.note ?? null,
    seats: meeting.seats.filter(({ files }) => files.length).map(seat => ({ seat: seat.run, label: seat.label, state: seat.state, files: seat.files, plus: total(seat.files, "plus"), minus: total(seat.files, "minus"),
      conflicts: this.conflicts(meeting, seat).map(({ label }) => label), reason: seat.reason ?? null })) });

  /** The latest discussion of a task, if there is something to say about it. */
  view(task: string): WorkshopView | undefined {
    const all = this.of(task).filter(({ rounds, note, seats }) => rounds > 1 || note || seats.some(({ files }) => files.length)), last = all.pop();
    const earlier = all.filter(({ seats }) => seats.some(({ state }) => state !== "none" && state !== "discarded")).map(this.show).reverse();
    return last && { ...this.show(last), ...(earlier.length ? { earlier } : {}) };
  }

  /** Writes down what the host needs to go on with, and returns what to tell it. The next discussion of the task replaces the document, unless it has a `name` of its own. */
  handoff(id: string, name = "conference-handoff") {
    const meeting = this.find(id), states: Record<SeatState, string> = { none: "", pending: "待采纳", applying: "写入未完成", auto_applied: "已自动写入项目", applied: "已写入项目", rolling_back: "撤回未完成", rolled_back: "已撤回", discarded: "已丢弃" };
    const stood = (kind: Stance["kind"]) => meeting.seats.filter(({ stance }) => stance.kind === kind).map(({ label, stance }) => `- ${label}${stance.text ? `：${stance.text}` : ""}`);
    const list = (lines: string[]) => lines.length ? lines.join("\n") : "无";
    const changes = meeting.seats.filter(({ files }) => files.length).map(seat => [`### ${seat.label}（${states[seat.state]}）`,
      seat.files.map(file => `- \`${file.path}\`（+${file.plus} −${file.minus}${file.deleted ? "，删除" : ""}）`).join("\n"),
      ...(seat.state === "discarded" ? [] : [`patch：\`${this.patchOf(meeting, seat)}\``]),
      ...(this.conflicts(meeting, seat).length ? [`与 ${this.conflicts(meeting, seat).map(({ label }) => label).join("、")} 改了同一文件，需要合并`] : []), ...(seat.reason ? [unsettled(seat) ? seat.reason : `未自动写入：${seat.reason}`] : [])].join("\n\n"));
    const folder = join(this.workDir, "tasks", meeting.task), path = join(folder, `${name}.md`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, `${["# 会议交接", `用户的问题：${meeting.words}`, `结果：${meeting.conclusion ?? "进行中"}`, "## 共识", list(stood("agree")), "## 分歧", list(stood("differ")),
      "## 各席改动", changes.join("\n\n") || "无", "## 未决项", `需要用户决定：\n\n${list(stood("user"))}`, `还有补充：\n\n${list(stood("more"))}`, `没有表态：\n\n${list(stood("none"))}`,
      ...(meeting.baseline ? [`项目：\`${meeting.baseline.root}\`。patch 相对于讨论开始时的项目，用 git apply 合入前先检查。`] : []),
      `各席原话在 \`${join(this.workDir, "runs")}\` 下：${meeting.seats.map(({ run }) => `\`${run}\``).join("、")}，见 turns.jsonl。`].join("\n\n")}\n`, "utf8");
    return { path, text: `请读 ${path}，按会议结果继续：先检查待采纳的 patch，合格的合入项目；未决项先问我。` };
  }

  /**
   * Copies and results are kept for some days after the last change. Changes that the user has neither taken in nor discarded, and those that can still
   * be taken back, never go by age: only copies nobody needs any more are removed then. The copy of a waiting change stays, as it keeps alive in git what the change is compared with.
   */
  async tidy() {
    const before = new Date(Date.now() - this.settings().copy_keep_days * 24 * 60 * 60_000).toISOString();
    for (const { meeting_json } of this.db.all<{ meeting_json: string }>("SELECT meeting_json FROM conference_meetings WHERE at < ?", before)) {
      const candidate = JSON.parse(meeting_json) as Meeting;
      if (candidate.needsRefresh || candidate.seats.some(unsettled)) continue;
      const drop = async () => {
        const now = this.look(candidate.id);
        if (!now || now.needsRefresh || now.seats.some(unsettled)) return;
        if (now.seats.some(seat => seat.state === "pending" || applied(seat))) {
          const idle = now.seats.filter(({ copy, state }) => copy && state !== "pending");
          for (const seat of idle) await this.clear(seat);
          // Not a change of the discussion, so its time stays.
          if (idle.length) this.db.run("UPDATE conference_meetings SET meeting_json = ? WHERE id = ?", JSON.stringify(now), now.id);
          return;
        }
        for (const seat of now.seats) await this.clear(seat);
        rmSync(this.home(now.id), { recursive: true, force: true });
        this.db.run("DELETE FROM conference_meetings WHERE id = ?", now.id);
      };
      if (candidate.baseline && existsSync(candidate.baseline.root)) await withProjectLock(candidate.baseline.root, drop);
      else await drop();
    }
  }
}
