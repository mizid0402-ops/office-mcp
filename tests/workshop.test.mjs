import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { OfficeDb } from "../dist/server/db.js";
import { lockOf, readPatch, withProjectLock, Workshop } from "../dist/server/workshop.js";

const AGREE = { kind: "agree", text: "" }, MORE = { kind: "more", text: "再看看" };
const limits = { default_rounds: 3, max_rounds: 5, stop_on_consensus: true, hands_on: true, auto_apply_small: true, small_change: { max_files: 3, max_lines: 80 }, copy_keep_days: 7 };

/** A project with two models that each have a copy of it. */
async function shop(t, { crlf = false, settings = {} } = {}) {
  const root = mkdtempSync(resolve("tests", ".workshop-")), home = join(root, "project"), db = new OfficeDb(join(root, "data"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: home, encoding: "utf8" });
  const put = (base, files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(base, name)), { recursive: true });
      writeFileSync(join(base, name), text);
    }
  };
  mkdirSync(home);
  git("init", "-q");
  git("config", "core.autocrlf", String(crlf));
  const eol = crlf ? "\r\n" : "\n";
  put(home, { "a.txt": `一${eol}二${eol}三${eol}`, "b.txt": `乙${eol}`, "package.json": `{}${eol}` });
  git("add", ".");
  git("commit", "-qm", "first");
  // Not committed, but part of what the models see.
  put(home, { "draft.txt": `草稿${eol}` });
  const all = { ...limits, ...settings }, it = new Workshop(db, join(root, "work"), () => all);
  const id = it.open("task", "要上队列吗？", [{ id: "1", label: "GPT" }, { id: "2", label: "Claude" }], 2, true);
  const desks = { 1: await it.desk(id, "1", home), 2: await it.desk(id, "2", home) };
  /** As in a conference: a model is told what the others have changed, works, and answers. */
  const work = (run, files, stance = AGREE, answered = true) => {
    it.told(id, run);
    put(desks[run], files);
    return it.record(id, run, stance, answered);
  };
  const seat = run => it.view("task").seats.find(({ seat }) => seat === run);
  const text = name => readFileSync(join(home, name), "utf8");
  return { root, home, db, git, it, id, desks, work, seat, text, all, put };
}

test("每人一份副本，从同一个状态开始；没改文件的副本在结束时清掉", async t => {
  const { home, git, it, id, desks, work, root, text } = await shop(t);
  const before = git("status", "--porcelain");
  assert.notEqual(desks[1], desks[2]);
  for (const desk of Object.values(desks)) {
    assert.ok(desk.startsWith(join(root, "data", "workshop", id)));
    assert.equal(readFileSync(join(desk, "draft.txt"), "utf8"), "草稿\n");
  }
  assert.equal(await work("1", { "a.txt": "一\n二\n" }), true);
  assert.equal(await it.record(id, "1", AGREE), false);
  assert.equal(await work("2", {}), false);
  assert.deepEqual([text("a.txt"), git("status", "--porcelain")], ["一\n二\n三\n", before]);
  await it.finish(id, "完", true);
  assert.deepEqual([existsSync(desks[1]), existsSync(desks[2])], [true, false]);
  assert.ok(existsSync(home));
});

test("改动转给其他人时附清单和差异，改过以后才算新内容", async t => {
  const { it, id, work } = await shop(t);
  await work("1", { "a.txt": "一\n二\n三\n四\n", "long.txt": "长\n".repeat(300) });
  const [told] = it.told(id, "2");
  assert.match(told.text, /- a\.txt（\+1 −0）/);
  assert.match(told.text, /\n\+四\n/);
  assert.match(told.text, /还有 \d+ 行没有列出/);
  assert.ok(told.text.split("\n").length < 210);
  assert.deepEqual(it.told(id, "1"), []);
  assert.equal(it.told(id, "2")[0].key, told.key);
  await work("1", { "a.txt": "一\n" });
  assert.notEqual(it.told(id, "2")[0].key, told.key);
});

test("小改在有其他人一致时自动写入，可一键撤回到原样，暂存区不受影响", async t => {
  for (const crlf of [false, true]) await t.test(crlf ? "CRLF" : "LF", async t => {
    const { home, git, it, id, work, seat, text } = await shop(t, { crlf }), before = git("status", "--porcelain"), raw = readFileSync(join(home, "a.txt"));
    await work("1", { "a.txt": crlf ? "一\r\n改\r\n三\r\n" : "一\n改\n三\n", "new/deep/c.txt": "新\n" });
    await work("2", {});
    await it.finish(id, "第 1 轮达成共识", true);
    assert.equal(seat("1").state, "auto_applied");
    assert.equal(text("a.txt"), crlf ? "一\r\n改\r\n三\r\n" : "一\n改\n三\n");
    assert.match(text("new/deep/c.txt"), /^新\r?\n$/);
    assert.equal(git("diff", "--cached", "--name-only"), "");
    await it.rollback(id, "1");
    assert.equal(seat("1").state, "rolled_back");
    assert.deepEqual(readFileSync(join(home, "a.txt")), raw);
    assert.equal(existsSync(join(home, "new")), false);
    assert.equal(git("status", "--porcelain"), before);
    // The user may change their mind once more.
    await it.apply(id, "1");
    assert.equal(seat("1").state, "applied");
    await assert.rejects(it.discard(id, "1"), /先撤回/);
  });
});

test("不够小、不安全或没人同意的改动不自动写入，并说明原因", async t => {
  const cases = [
    ["文件太多", { "1.txt": "1\n", "2.txt": "2\n", "3.txt": "3\n", "4.txt": "4\n" }, /4 个文件/],
    ["行数太多", { "1.txt": "行\n".repeat(81) }, /81 行/],
    ["二进制", { "1.bin": Buffer.from([0, 1, 2, 0]) }, /二进制/],
    ["受保护", { "package.json": "{ }\n" }, /package\.json/],
    ["受保护的目录", { "app/.Claude/x.md": "x\n" }, /受保护/],
    ["说明文件不分大小写", { "sub/agents.md": "x\n" }, /受保护/],
    ["编码不是 UTF-8", { "gbk.txt": Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 10]) }, /UTF-8/],
  ];
  for (const [name, files, reason] of cases) await t.test(name, async t => {
    const { it, id, git, work, seat } = await shop(t), before = git("status", "--porcelain");
    await work("1", files);
    await work("2", {});
    await it.finish(id, "完", true);
    assert.equal(seat("1").state, "pending");
    assert.match(seat("1").reason, reason);
    assert.equal(git("status", "--porcelain"), before);
  });
  await t.test("删除文件", async t => {
    const { it, id, desks, work, seat, home } = await shop(t);
    rmSync(join(desks[1], "b.txt"));
    await work("1", {});
    await work("2", {});
    await it.finish(id, "完", true);
    assert.match(seat("1").reason, /删除/);
    // The user may still want it, and take it back.
    await it.apply(id, "1");
    assert.equal(existsSync(join(home, "b.txt")), false);
    await it.rollback(id, "1");
    assert.equal(readFileSync(join(home, "b.txt"), "utf8"), "乙\n");
  });
  await t.test("只有自己同意，或同意之后又改了", async t => {
    const { it, id, work, seat } = await shop(t);
    await work("2", {});
    await work("1", { "a.txt": "一\n" });
    await it.finish(id, "完", true);
    assert.match(seat("1").reason, /没有其他模型/);
  });
  await t.test("设置里关闭，或中途停止", async t => {
    const { it, id, work, seat, all } = await shop(t);
    await work("1", { "a.txt": "一\n" });
    await work("2", {});
    await it.finish(id, "中止", false);
    assert.equal(seat("1").state, "pending");
    all.auto_apply_small = false;
    await it.finish(id, "完", true);
    assert.equal(seat("1").state, "pending");
  });
});

test("两人改了同一文件时都不自动写入；采纳一份后另一份被挡住", async t => {
  const { it, id, work, seat, text } = await shop(t);
  await work("1", { "a.txt": "甲\n" });
  await work("2", { "a.txt": "乙\n" });
  await it.record(id, "1", AGREE);
  await it.finish(id, "完", true);
  assert.deepEqual([seat("1").state, seat("2").state], ["pending", "pending"]);
  assert.deepEqual([seat("1").conflicts, seat("2").conflicts], [["Claude"], ["GPT"]]);
  await it.apply(id, "1");
  await assert.rejects(it.apply(id, "2"), /已有新改动.*a\.txt/);
  assert.equal(text("a.txt"), "甲\n");
});

test("原项目在讨论期间改过时不写入；采纳后又改过时不撤回", async t => {
  const { home, it, id, work, seat, text, put } = await shop(t);
  await work("1", { "a.txt": "一\n二\n三\n四\n", "c.txt": "新\n" });
  await work("2", {});
  put(home, { "a.txt": "用户\n二\n三\n" });
  await it.finish(id, "完", true);
  assert.match(seat("1").reason, /已有新改动.*a\.txt/);
  assert.deepEqual([text("a.txt"), existsSync(join(home, "c.txt"))], ["用户\n二\n三\n", false]);
  // A new file is not written over either.
  put(home, { "a.txt": "一\n二\n三\n", "c.txt": "用户的\n" });
  await assert.rejects(it.apply(id, "1"), /c\.txt/);
  rmSync(join(home, "c.txt"));
  // What lies beside the changes may move on.
  put(home, { "b.txt": "用户改了别处\n" });
  await it.apply(id, "1");
  put(home, { "c.txt": "用户又改\n" });
  await assert.rejects(it.rollback(id, "1"), /又改过.*c\.txt/);
  assert.deepEqual([text("a.txt"), text("c.txt"), seat("1").state], ["一\n二\n三\n四\n", "用户又改\n", "applied"]);
  put(home, { "c.txt": "新\n" });
  await it.rollback(id, "1");
  assert.deepEqual([text("a.txt"), text("b.txt"), existsSync(join(home, "c.txt"))], ["一\n二\n三\n", "用户改了别处\n", false]);
});

test("同一项目一次只有一处写入；留下的旧锁会清掉", async t => {
  const { home } = await shop(t), path = lockOf(home), order = [];
  const step = name => withProjectLock(home, async () => {
    order.push(`${name} 开始`);
    await new Promise(done => setTimeout(done, 150));
    order.push(`${name} 结束`);
  });
  await Promise.all([step("甲"), step("乙")]);
  assert.deepEqual(order, ["甲 开始", "甲 结束", "乙 开始", "乙 结束"]);
  await assert.rejects(withProjectLock(home, async () => { throw new Error("写坏了"); }), /写坏了/);
  assert.equal(existsSync(path), false);
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  writeFileSync(path, JSON.stringify({ pid, token: "旧" }));
  assert.equal(await withProjectLock(home, async () => "写入"), "写入");
  // Nothing of it is left beside the lock either.
  assert.deepEqual(readdirSync(dirname(path)).filter(name => join(dirname(path), name).startsWith(path)), []);
});

test("数据目录不同的办公室对同一项目也互斥；还在运行的锁再旧也不清，别人的锁不误删", async t => {
  const { root, home, id, it, work, text } = await shop(t), path = lockOf(home), apart = mkdtempSync(resolve("tests", ".workshop-"));
  const db = new OfficeDb(apart), other = new Workshop(db, join(root, "work"), () => limits);
  t.after(() => {
    db.close();
    rmSync(apart, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const second = other.open("task", "问", [{ id: "1", label: "GPT" }], 1, true), desk = await other.desk(second, "1", home);
  writeFileSync(join(desk, "b.txt"), "另一处\n");
  await other.record(second, "1", AGREE);
  await work("1", { "a.txt": "甲\n" });
  let done = false, waiting;
  await withProjectLock(home, async () => {
    utimesSync(path, new Date(0), new Date(0));
    waiting = Promise.all([it.apply(id, "1"), other.apply(second, "1")]).then(() => { done = true; });
    await new Promise(done => setTimeout(done, 600));
    assert.deepEqual([done, existsSync(path), text("a.txt"), text("b.txt")], [false, true, "一\n二\n三\n", "乙\n"]);
  });
  await waiting;
  assert.deepEqual([text("a.txt"), text("b.txt")], ["甲\n", "另一处\n"]);
  await withProjectLock(home, async () => writeFileSync(path, JSON.stringify({ pid: process.pid, token: "后来者" })));
  assert.equal(JSON.parse(readFileSync(path, "utf8")).token, "后来者");
  rmSync(path);
});

test("改回原样也算新版本，没看到当前完整版本的一致不算数", async t => {
  await t.test("A→B→A 与全部撤销", async t => {
    const { it, id, work, seat } = await shop(t), key = () => it.told(id, "2")[0].key;
    await work("1", { "a.txt": "甲\n" });
    const first = key();
    await work("2", {});
    await work("1", { "a.txt": "乙\n" });
    await work("1", { "a.txt": "甲\n" });
    assert.notEqual(key(), first);
    await work("1", { "a.txt": "一\n二\n三\n" });
    const [gone] = it.told(id, "2");
    assert.equal(gone.text, "已撤销副本里的全部改动");
    await work("1", { "a.txt": "甲\n" });
    assert.notEqual(key(), gone.key);
    await it.finish(id, "完", true);
    assert.deepEqual([seat("1").state, seat("1").reason], ["pending", "没有其他模型表示一致"]);
  });
  await t.test("表态时没有收到这一版", async t => {
    const { it, id, work, seat } = await shop(t);
    await work("1", { "a.txt": "甲\n" });
    await it.record(id, "2", AGREE);
    await it.finish(id, "完", true);
    assert.equal(seat("1").reason, "没有其他模型表示一致");
  });
  await t.test("超长行没有列全", async t => {
    const { it, id, work, seat, text } = await shop(t);
    await work("1", { "a.txt": `${"长".repeat(500)}\n` });
    assert.match(it.told(id, "2")[0].text, /本行还有 101 个字符没有列出/);
    await work("2", {});
    await it.finish(id, "完", true);
    assert.deepEqual([seat("1").state, seat("1").reason, text("a.txt")], ["pending", "改动太长，没有完整转给其他模型", "一\n二\n三\n"]);
    await it.apply(id, "1");
    assert.equal(seat("1").state, "applied");
  });
});

test("没有答完的改动、整理期间停止的改动都不自动写入", async t => {
  await t.test("作者失败", async t => {
    const { it, id, work, seat, text } = await shop(t);
    await work("1", { "a.txt": "甲\n" }, { kind: "none", text: "" }, false);
    await work("2", {});
    await it.finish(id, "完", true);
    assert.deepEqual([seat("1").state, seat("1").reason, text("a.txt")], ["pending", "产生这份改动的回答没有完成", "一\n二\n三\n"]);
  });
  // Looked at before each seat, with the lock in hand, and right before writing.
  for (const passed of [0, 1, 2]) await t.test(`第 ${passed + 1} 次检查时已停止`, async t => {
    const { it, id, work, seat, text } = await shop(t);
    await work("1", { "a.txt": "甲\n" });
    await work("2", {});
    let looks = 0;
    await it.finish(id, "完", true, () => looks++ >= passed);
    assert.equal(looks, passed + 1);
    assert.deepEqual([seat("1").state, text("a.txt")], ["pending", "一\n二\n三\n"]);
    assert.match(seat("1").reason, /已停止/);
  });
});

test("补丁文件被改过时拒绝写入", async t => {
  const { root, it, id, work, seat, text } = await shop(t), path = join(root, "data", "workshop", id, "seat-1.patch");
  await work("1", { "a.txt": "甲\n" });
  const patch = readFileSync(path, "utf8");
  writeFileSync(path, patch.replace("+甲", "+坏"));
  await assert.rejects(it.apply(id, "1"), /补丁文件已变化，请重新核对/);
  assert.deepEqual([seat("1").state, text("a.txt")], ["pending", "一\n二\n三\n"]);
  writeFileSync(path, patch);
  await it.apply(id, "1");
  assert.equal(text("a.txt"), "甲\n");
});

/** Git checks that all will fit and still fails at the last file, since a file stands where its folder should be. */
async function failing(t) {
  const it = await shop(t);
  await it.work("1", { "a.txt": "甲\n", "mid.txt": "中\n", "new/c.txt": "新\n" });
  it.put(it.home, { new: "用户的文件\n" });
  return it;
}

test("写到一半失败时只退回 git 写过的文件，用户刚保存的留着", async t => {
  await t.test("没有别人改过", async t => {
    const { home, it, id, seat, text } = await failing(t);
    await assert.rejects(it.apply(id, "1"), /git apply 失败/);
    assert.deepEqual([seat("1").state, text("a.txt"), text("new"), existsSync(join(home, "mid.txt"))], ["pending", "一\n二\n三\n", "用户的文件\n", false]);
  });
  await t.test("用户正好在此时保存", async t => {
    const { root, home, db, git, it, id, seat, text, desks, put } = await failing(t), script = join(root, "save.mjs");
    // Git runs this for the second file, after it has written the first.
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(home, "a.txt"))}, "用户刚保存\\n"); process.stdin.pipe(process.stdout);`);
    put(home, { ".git/info/attributes": "mid.txt filter=save\n" });
    git("config", "filter.save.smudge", `"${process.execPath.replaceAll("\\", "/")}" "${script.replaceAll("\\", "/")}"`);
    await assert.rejects(it.apply(id, "1"), /请人工核对：a\.txt/);
    assert.deepEqual([seat("1").state, text("a.txt")], ["applying", "用户刚保存\n"]);
    assert.equal(readFileSync(join(root, "data", "workshop", id, "seat-1.before", "a.txt"), "utf8"), "一\n二\n三\n");
    // Kept until the user has looked at it.
    db.run("UPDATE conference_meetings SET at = ?", new Date(0).toISOString());
    await it.tidy();
    assert.ok(existsSync(desks[1]));
    await it.discard(id, "1");
    assert.deepEqual([seat("1").state, text("a.txt")], ["discarded", "用户刚保存\n"]);
  });
});

test("写入和撤回先记下来再动文件；中断后按文件现状判断，说不清的交给用户", async t => {
  const { root, home, db, it, id, work, text, put } = await shop(t), { run } = db, seen = [];
  const row = () => JSON.parse(db.one("SELECT meeting_json FROM conference_meetings").meeting_json), now = () => row().seats[0];
  await work("1", { "a.txt": "甲\n" });
  t.mock.method(db, "run", function (...args) {
    const done = run.apply(this, args);
    seen.push([now().state, text("a.txt")]);
    return done;
  });
  await it.apply(id, "1");
  const applying = { ...now(), state: "applying", was: "pending", written: now().written.map(({ after, ...file }) => file) };
  await it.rollback(id, "1");
  const rolling = { ...now(), state: "rolling_back" };
  assert.deepEqual(seen, [["applying", "一\n二\n三\n"], ["applied", "甲\n"], ["rolling_back", "甲\n"], ["rolled_back", "一\n二\n三\n"]]);
  /** The office opens again after it ended while this was noted down. */
  const reopened = (seat, content) => {
    const meeting = row();
    meeting.seats[0] = seat;
    run.call(db, "UPDATE conference_meetings SET meeting_json = ?", JSON.stringify(meeting));
    put(home, { "a.txt": content });
    new Workshop(db, join(root, "work"), () => limits);
    assert.equal(text("a.txt"), content);
    return [now().state, now().reason];
  };
  assert.deepEqual(reopened(applying, "一\n二\n三\n"), ["pending", undefined]);
  assert.deepEqual(reopened(rolling, "一\n二\n三\n"), ["rolled_back", undefined]);
  assert.deepEqual(reopened(rolling, "甲\n"), ["applied", undefined]);
  for (const [seat, content] of [[applying, "甲\n"], [rolling, "半\n"]]) {
    const [state, reason] = reopened(seat, content);
    assert.equal(state, seat.state);
    assert.match(reason, /请人工核对：a\.txt/);
  }
});

test("经过目录联接的路径不写入也不撤回", async t => {
  const { root, home, it, id, work, seat } = await shop(t), away = join(root, "away"), moved = join(root, "moved");
  mkdirSync(away);
  await work("1", { "sub/c.txt": "新\n" });
  symlinkSync(away, join(home, "sub"), "junction");
  await assert.rejects(it.apply(id, "1"), /目录联接/);
  assert.deepEqual([readdirSync(away), seat("1").state], [[], "pending"]);
  rmSync(join(home, "sub"));
  await it.apply(id, "1");
  renameSync(join(home, "sub"), moved);
  symlinkSync(moved, join(home, "sub"), "junction");
  await assert.rejects(it.rollback(id, "1"), /目录联接/);
  assert.deepEqual([readdirSync(moved), seat("1").state], [["c.txt"], "applied"]);
  rmSync(join(home, "sub"));
});

test("丢弃时清掉副本；交接文档写明共识、分歧、改动和未决项", async t => {
  const { root, it, id, desks, work, seat, home } = await shop(t);
  await work("1", { "a.txt": "甲\n" }, { kind: "user", text: "要不要兼容旧版" });
  await work("2", { "b.txt": "乙二\n" }, MORE);
  await it.finish(id, "2 轮结束，未达成共识", true);
  const { path, text } = it.handoff(id), doc = readFileSync(path, "utf8");
  assert.equal(path, join(root, "work", "tasks", "task", "conference-handoff.md"));
  assert.ok(text.includes(path));
  for (const part of ["要上队列吗？", "未达成共识", "## 共识\n\n无", "GPT：要不要兼容旧版", "Claude：再看看", "`a.txt`（+1 −3）", "seat-1.patch"]) assert.ok(doc.includes(part), part);
  await it.discard(id, "1");
  assert.deepEqual([seat("1").state, existsSync(desks[1]), it.patch(id, "1").patch], ["discarded", false, ""]);
  await assert.rejects(it.apply(id, "1"), /没有可以采纳/);
  assert.equal(readFileSync(join(home, "a.txt"), "utf8"), "一\n二\n三\n");
  assert.throws(() => it.belongs(id, "other"), /不属于/);
});

test("较早的讨论仍可采纳和撤回，过了保留天数才清理", async t => {
  const { db, it, id, desks, work, git } = await shop(t);
  await work("1", { "a.txt": "甲\n" }, MORE);
  await it.finish(id, "完", true);
  const next = it.open("task", "再问", [{ id: "1", label: "GPT" }, { id: "2", label: "Claude" }], 2, false);
  await it.finish(next, "第 1 轮达成共识", true);
  assert.deepEqual([it.view("task").id, it.view("task").earlier.map(({ id }) => id)], [next, [id]]);
  // Taken back, it can still be taken in again.
  await it.apply(id, "1");
  await it.rollback(id, "1");
  assert.deepEqual(it.view("task").earlier.map(({ id, seats }) => [id, seats[0].state]), [[id, "rolled_back"]]);
  await it.tidy();
  assert.ok(existsSync(desks[1]));
  db.run("UPDATE conference_meetings SET at = ? WHERE id = ?", new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(), id);
  await it.tidy();
  assert.deepEqual([existsSync(desks[1]), it.view("task").earlier], [false, undefined]);
  assert.equal(git("worktree", "list").trim().split("\n").length, 1);
});

test("不是 git 仓库的项目只讨论，并说明原因", async t => {
  const { root, it } = await shop(t), id = it.open("other", "问", [{ id: "1", label: "GPT" }, { id: "2", label: "Claude" }], 1, true);
  const plain = mkdtempSync(join(root, "plain-"));
  // Above it, git would find the repository of the office itself.
  writeFileSync(join(plain, ".git"), "gitdir: nowhere");
  assert.equal(await it.desk(id, "1", plain), undefined);
  await it.record(id, "1", AGREE);
  await it.finish(id, "已答完", true);
  assert.match(it.view("other").note, /只讨论/);
});

test("文件内容里像补丁标题的行不会被当成标题", () => {
  const patch = ["diff --git a/x.txt b/x.txt", "index 1..2 100644", "--- a/x.txt", "+++ b/x.txt", "@@ -1 +1,3 @@", "-旧", "+deleted file mode 100644", "+\rdiff --git a/y b/y", "+++ 三", ""].join("\n");
  assert.deepEqual(readPatch(patch, ["x.txt"]), [{ path: "x.txt", plus: 3, minus: 1 }]);
});
