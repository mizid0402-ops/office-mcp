import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** A file that only the user has, and that looks like it holds a secret, is not handed to another provider. */
const SECRETS = [".env*", "*.pem", "*.key", "*.pfx", "*.p12", "id_rsa*", "id_ed25519*", ".npmrc", ".pypirc", ".netrc", ".git-credentials"].map(name => `:(top,exclude,glob,icase)**/${name}`);
const AS_OFFICE = { GIT_AUTHOR_NAME: "office", GIT_AUTHOR_EMAIL: "office@localhost", GIT_COMMITTER_NAME: "office", GIT_COMMITTER_EMAIL: "office@localhost" };

export interface Copy {
  /** The user's repository. */
  root: string;
  /** The copy, and the folder in it that stands for the project. */
  folder: string; cwd: string;
  /** Where git keeps what belongs to the copy. Noted in the beginning, since a model could write another place into the copy. */
  git: string;
  /** What the copy looked like in the beginning. */
  base: string;
}
export interface Changes { patch: string; files: string[]; /** Changed although it was not allowed, and therefore not in the patch. */ outside: string[] }

function git(cwd: string, args: readonly string[], env: Record<string, string> = {}, input?: string): Promise<string> {
  // A program that runs the office for a hook of git would otherwise point git at its own repository.
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY)$/i.test(name)));
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-c", "core.hooksPath=.office-no-hooks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "-c", "core.longpaths=true", ...args],
      { cwd, windowsHide: true, maxBuffer: 256_000_000, env: { ...own, ...env } },
      (error, out, problem) => error ? reject(new Error(`git ${args[0]} 失败：${problem.trim().split("\n").at(-1) || error.message}`)) : resolve(out));
    if (input === undefined) return;
    // Git may end before it has read everything; what it says then counts.
    child.stdin!.on("error", () => {});
    child.stdin!.end(input, "utf8");
  });
}

/** Everything in a working folder as a tree of git, without touching the index or the files there. */
async function tree(root: string, folder: string, exclude: readonly string[] = []) {
  const index = join(folder, "index"), place = { GIT_DIR: folder, GIT_WORK_TREE: root }, own = `${index}.office-${randomBytes(4).toString("hex")}`;
  try {
    if (existsSync(index)) copyFileSync(index, own);
    await git(root, ["add", "-A", "--", ":/", ...exclude], { ...place, GIT_INDEX_FILE: own });
    return (await git(root, ["write-tree"], { ...place, GIT_INDEX_FILE: own })).trim();
  } finally {
    rmSync(own, { force: true });
    rmSync(`${own}.lock`, { force: true });
  }
}

const gitFolder = (root: string) => git(root, ["rev-parse", "--absolute-git-dir"]).then(text => text.trim());

/** A project as it was at one moment, from which several copies can be made. */
export interface Baseline {
  root: string;
  /** Where the project is within the repository. */
  inside: string;
  base: string;
}

/** Keeps a project as it is now, including what has not been committed. */
export async function createBaseline(project: string): Promise<Baseline> {
  const root = await git(project, ["rev-parse", "--show-toplevel"]).then(text => text.trim(), () => { throw new Error("项目不在 git 仓库中，无法建立副本"); });
  const inside = await git(project, ["rev-parse", "--show-prefix"]).then(text => text.trim());
  const head = await git(root, ["rev-parse", "--verify", "HEAD"]).then(text => text.trim(), () => { throw new Error("项目还没有提交，无法建立副本"); });
  const base = (await git(root, ["commit-tree", await tree(root, await gitFolder(root), SECRETS), "-p", head, "-m", "office"], AS_OFFICE)).trim();
  return { root, inside, base };
}

export async function makeCopyFromBaseline({ root, inside, base }: Baseline, folder: string): Promise<Copy> {
  mkdirSync(dirname(folder), { recursive: true });
  await git(root, ["worktree", "add", "--detach", folder, base]);
  const cwd = join(folder, inside);
  mkdirSync(cwd, { recursive: true });
  return { root, folder, cwd, base, git: await gitFolder(folder) };
}

/** Copies a project as it is now into a folder of its own. */
export const makeCopy = async (project: string, folder: string) => makeCopyFromBaseline(await createBaseline(project), folder);

/** Which of these files are not in the project any more as they were in the beginning. Paths are relative to the repository. */
export async function movedOn({ root, base }: Pick<Baseline, "root" | "base">, files: readonly string[]) {
  const names = async (...args: string[]) => new Set((await git(root, args)).split("\0"));
  const changed = await names("diff", "--name-only", "--no-renames", "-z", base, await tree(root, await gitFolder(root), SECRETS)), known = await names("ls-tree", "-r", "-z", "--name-only", base);
  // A file that git ignores is in neither, but it is there all the same.
  return files.filter(file => changed.has(file) || !known.has(file) && existsSync(join(root, file)));
}

/** Writes the text of a patch into the working files only; the index stays as the user left it. With `check` nothing is written. */
export const applyPatch = (root: string, patch: string, check = false) => git(root, ["apply", "--whitespace=nowarn", ...check ? ["--check"] : [], "-"], {}, patch);

/** What git calls the content of a working file, as it also stands in the heading of a patch. */
export const blobOf = (root: string, file: string) => git(root, ["hash-object", "--", file]).then(text => text.trim());

/** What the copy looks like right now, to compare with later. */
export const markCopy = ({ folder, git }: Pick<Copy, "folder" | "git">) => tree(folder, git);

const within = (file: string, path: string) => path === "" || file === path || file.startsWith(`${path}/`);

/** `paths` are relative to the project. Without any, every file may change. */
export async function changesOf({ folder, cwd, git: place }: Pick<Copy, "folder" | "cwd" | "git">, from: string, paths: readonly string[]): Promise<Changes> {
  const now = await tree(folder, place), where = { GIT_DIR: place, GIT_WORK_TREE: folder }, prefix = relative(folder, cwd).replaceAll("\\", "/");
  const allowed = paths.map(path => [prefix, path].filter(Boolean).join("/"));
  const all = (await git(folder, ["diff", "--name-only", "--no-renames", "-z", from, now], where)).split("\0").filter(Boolean);
  const files = all.filter(file => !allowed.length || allowed.some(path => within(file, path)));
  const patch = files.length ? await git(folder, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color",
    // The user's own settings may leave these out, and the patch would then go to other files.
    "--src-prefix=a/", "--dst-prefix=b/", from, now,
    ...(allowed.length ? ["--", ...allowed.map(path => `:(top,literal)${path}`)] : [])], where) : "";
  return { patch, files, outside: all.filter(file => !files.includes(file)) };
}

export async function removeCopy({ root, folder }: Pick<Copy, "root" | "folder">) {
  await git(root, ["worktree", "remove", "--force", folder]);
}

/** A folder or file below the project, written the way git does. */
export function pathInside(path: string) {
  const plain = path.trim().replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/+(\*\*?)?$/, "");
  if (!plain || plain === ".") return "";
  if (/^(\/|[a-z]:)/i.test(plain) || plain.split("/").some(part => part === ".." || part.toLowerCase() === ".git") || /[*?\[\]\0]/.test(plain)) throw new Error(`范围只能写项目内的文件夹或文件：${path}`);
  return plain;
}
