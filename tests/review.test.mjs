import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Workshop } from "../dist/server/workshop.js";
import { Asks } from "../dist/server/asks.js";
import { limitsOf } from "../dist/server/supply.js";
import { ago, office } from "./conference-sample.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
function repo(root) {
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  git(project, "init", "-q");
  writeFileSync(join(project, "a.txt"), "1\n");
  git(project, "add", ".");
  git(project, "commit", "-qm", "x");
  return project;
}
const files = (given, base) => { for (const [path, text] of Object.entries(given)) { mkdirSync(dirname(join(base, path)), { recursive: true }); writeFileSync(join(base, path), text); } };
function bench(t) {
  const root = mkdtempSync(resolve("tests", ".review-")), project = repo(root), sqlite = new DatabaseSync(join(root, "db"));
  t.after(() => { sqlite.close(); rmSync(root, { recursive: true, force: true }); });
  const db = { sqlite, dataDir: join(root, "data"), run: (q, ...a) => sqlite.prepare(q).run(...a), one: (q, ...a) => sqlite.prepare(q).get(...a), all: (q, ...a) => sqlite.prepare(q).all(...a) };
  const shop = new Workshop(db, join(root, "work"), () => ({ auto_apply_small: true, copy_keep_days: 7, small_change: { max_files: 3, max_lines: 80 } }));
  const meet = async (given, review) => {
    const id = shop.open("a", "话", [{ id: "1", label: "甲" }, { id: "2", label: "乙" }], 2, true);
    files(given, await shop.desk(id, "1", project));
    await shop.desk(id, "2", project);
    await shop.record(id, "1", { kind: "agree", text: "" });
    shop.told(id, "2");
    await shop.record(id, "2", { kind: "agree", text: "" });
    await shop.finish(id, "完", true, () => false, review);
    return id;
  };
  const age = () => db.run("UPDATE conference_meetings SET at = '2020-01-01T00:00:00.000Z'");
  const state = id => JSON.parse(db.one("SELECT meeting_json FROM conference_meetings WHERE id = ?", id)?.meeting_json ?? "null")?.seats[0];
  return { root, project, shop, meet, age, state };
}

test("过期清理不碰待采纳的改动和可撤回的备份", async t => {
  const { project, shop, meet, age, state } = bench(t);
  const waiting = await meet({ "package.json": "{}\n" }), done = await meet({ "b.txt": "2\n" }), dropped = await meet({ "package.json": "{\"a\":1}\n" });
  assert.deepEqual([state(waiting).state, state(done).state], ["pending", "auto_applied"]);
  await shop.discard(dropped, "1");
  age();
  await shop.tidy();
  assert.equal(state(dropped), undefined);
  assert.equal(state(waiting)?.state, "pending");
  assert.equal(state(done)?.copy, undefined);
  git(project, "reflog", "expire", "--expire=now", "--all");
  git(project, "gc", "-q", "--prune=now");
  await shop.apply(waiting, "1");
  assert.equal(readFileSync(join(project, "package.json"), "utf8").replaceAll("\r\n", "\n"), "{}\n");
  await shop.rollback(done, "1");
  assert.equal(existsSync(join(project, "b.txt")), false);
});

test("会自动执行的脚本先单独审查；普通小改动不用", async t => {
  const { project, meet, state } = bench(t), asked = [];
  const review = verdict => async (author, patch) => { asked.push([author, patch]); return verdict; };
  const plain = await meet({ "src/x.py": "x = 1\n" }, review("不行"));
  assert.deepEqual([state(plain).state, asked.length], ["auto_applied", 0]);
  const no = await meet({ "scripts/clean.py": "y\n" }, review("乙 审查脚本未通过：会误删"));
  assert.deepEqual([state(no).state, state(no).reason], ["pending", "乙 审查脚本未通过：会误删"]);
  const yes = await meet({ "run.ps1": "echo 1\n" }, review(""));
  assert.equal(state(yes).state, "auto_applied");
  assert.match(asked[1][1], /\+echo 1/);
  for (const path of ["vite.config.ts", ".husky/pre-commit", "Makefile", "tool"]) await meet({ [path]: "#!/bin/sh\n" }, review("x"));
  assert.equal(asked.length, 6);
  const secret = await meet({ ".npmrc": "a=b\n" }, review(""));
  assert.match(state(secret).reason, /受保护的文件/);
  const big = await meet({ "big.ps1": "echo\n".repeat(81) }, review(""));
  assert.match(state(big).reason, /超过 80 行/);
  assert.equal(asked.length, 6);
  assert.ok(existsSync(join(project, "run.ps1")));
});

for (const [verdict, state] of [["【审查】通过", "auto_applied"], ["【审查】不通过：会误删", "pending"], ["看起来没问题，同意", "pending"]])
  test(`会议里由没写脚本的模型审查：${verdict}`, async t => {
    const { root, work, run, dirs, told, call, read, toggle, idle } = await office(t), project = repo(root);
    const script = join(work, "skills", "sample", "scripts", "dispatch.py");
    writeFileSync(join(root, "verdict"), verdict);
    writeFileSync(script, readFileSync(script, "utf8").replace(`    now = datetime`, `    say = "好的\\n【表态】一致"
    if note["text"].startswith("脚本审查"): say = open(${JSON.stringify(join(root, "verdict"))}, encoding="utf-8").read()
    elif note.get("workspace") and run.endswith("1"): open(os.path.join(note["workspace"], "go.ps1"), "w").write("echo 1\\n")
    now = datetime`).replace(`"已收到：" + note["text"]`, "say"));
    run("1", "codex", "gpt-6.3-astra", { project }, { answer: "x" });
    run("2", "claude", "opus", { project, ended: ago(7) }, { answer: "y" });
    await toggle();
    await call("ui_conference_say", { task_id: "a", to: "all", text: "加个脚本", rounds: 2, hands_on: true });
    const talk = await idle(), seat = talk.place.workshop.seats[0];
    assert.equal(seat.state, state, seat.reason);
    assert.equal(existsSync(join(project, "go.ps1")), state === "auto_applied");
    const asked = told(dirs.c).filter(({ text }) => text.startsWith("脚本审查"));
    assert.equal(asked.length, 1);
    assert.match(asked[0].text, /\+echo 1/);
    assert.equal(told(dirs.g).some(({ text }) => text.startsWith("脚本审查")), false);
    if (state === "pending") assert.match(seat.reason, /审查脚本未通过：(会误删|没有写明结论)/);
  });

test("单次输出不超过剩余金额", () => {
  const left = 0.1, { output } = limitsOf({ id: "own-1", listed: [] }, "x", left);
  assert.ok(output * 100 / 1e6 <= left, `${output} token，最多花 ¥${output * 100 / 1e6}`);
  assert.equal(limitsOf({ id: "own-1", listed: [] }, "x", -1).output, 0);
});

test("等待计数用完即删", async t => {
  const { root } = bench(t), sqlite = new DatabaseSync(join(root, "asks"));
  const asks = new Asks({ sqlite, run: (q, ...a) => sqlite.prepare(q).run(...a), one: (q, ...a) => sqlite.prepare(q).get(...a), all: (q, ...a) => sqlite.prepare(q).all(...a) });
  const id = asks.put({ question: "?", options: [{ text: "a" }, { text: "b" }], host: null });
  await asks.wait([id], 0);
  // Windows 上数据库没关，临时目录删不掉。
  sqlite.close();
  assert.equal(asks.waiting.size, 0);
});
