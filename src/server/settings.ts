import { readFileSync } from "node:fs";
import { join } from "node:path";

/** How a conference runs unless the user chooses otherwise. Shared with the skill's own script, which reads the same file. */
export interface ConferenceSettings {
  default_rounds: number;
  max_rounds: number;
  stop_on_consensus: boolean;
  /** Each model may work in a copy of the project of its own. */
  hands_on: boolean;
  /** Small changes that another model agreed to go into the project by themselves. */
  auto_apply_small: boolean;
  /** Once all agree, the host's own maker is started to go on with the work, without asking. */
  auto_handoff: boolean;
  small_change: { max_files: number; max_lines: number };
  copy_keep_days: number;
  /** The file cannot be understood. Nobody may change files then, whatever the page asks for. */
  broken: boolean;
}

const MOST_ROUNDS = 5;
const DEFAULTS: Omit<ConferenceSettings, "broken"> = { default_rounds: 3, max_rounds: MOST_ROUNDS, stop_on_consensus: true, hands_on: true, auto_apply_small: true, auto_handoff: false,
  small_change: { max_files: 3, max_lines: 80 }, copy_keep_days: 7 };

type Given = { [K in keyof typeof DEFAULTS]?: unknown };
/** Whoever wrote one of these wanted to decide what may happen to files, so a guess will not do. */
const FLAGS = ["hands_on", "auto_apply_small", "stop_on_consensus", "auto_handoff"] as const;
const whole = (value: unknown, fallback: number, least: number, most = Infinity) =>
  Math.min(most, Math.max(least, typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback));
const plain = (value: unknown): value is object => !!value && typeof value === "object" && !Array.isArray(value);

function settle(given: Given, broken = false): ConferenceSettings {
  const flag = (name: typeof FLAGS[number]) => (given[name] ?? DEFAULTS[name]) as boolean;
  const small = (given.small_change ?? {}) as { max_files?: unknown; max_lines?: unknown }, max_rounds = whole(given.max_rounds, DEFAULTS.max_rounds, 1, MOST_ROUNDS);
  return { broken, max_rounds, default_rounds: whole(given.default_rounds, DEFAULTS.default_rounds, 1, max_rounds),
    stop_on_consensus: flag("stop_on_consensus"), hands_on: flag("hands_on"), auto_apply_small: flag("auto_apply_small"), auto_handoff: flag("auto_handoff"),
    small_change: { max_files: whole(small.max_files, DEFAULTS.small_change.max_files, 0), max_lines: whole(small.max_lines, DEFAULTS.small_change.max_lines, 0) },
    copy_keep_days: whole(given.copy_keep_days, DEFAULTS.copy_keep_days, 1) };
}

/** Read again each time an open page asks, so the same problem is only told once. */
let told = "";

/** A file that cannot be understood is left alone, and nothing is written anywhere until it is mended. */
export function conferenceSettings(workDir: string): ConferenceSettings {
  const path = join(workDir, "settings.json");
  try {
    const file = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as Given & { conference?: Given };
    if (!plain(file)) throw new Error("内容不是一个对象");
    const given: Given | undefined = file.conference === undefined ? file : file.conference;
    if (!plain(given)) throw new Error("conference 不是一个对象");
    const wrong = FLAGS.find(name => given[name] !== undefined && typeof given[name] !== "boolean");
    if (wrong) throw new Error(`${wrong} 只能是 true 或 false`);
    if (given.small_change !== undefined) {
      if (!plain(given.small_change)) throw new Error("small_change 不是一个对象");
      const sc = given.small_change as { max_files?: unknown; max_lines?: unknown };
      for (const k of ["max_files", "max_lines"] as const) {
        if (sc[k] !== undefined && (typeof sc[k] !== "number" || !Number.isFinite(sc[k]) || sc[k] < 0)) throw new Error(`small_change.${k} 必须是非负数字`);
      }
    }
    told = "";
    return settle(given);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return settle({});
    const { message } = error as Error;
    if (told !== message) console.error(`会议设置无法读取，暂时只讨论、不动手：${path}：${message}`);
    told = message;
    return settle({ hands_on: false, auto_apply_small: false }, true);
  }
}
