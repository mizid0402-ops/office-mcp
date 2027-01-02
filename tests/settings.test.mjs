import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { conferenceSettings } from "../dist/server/settings.js";
import { folder } from "./office-sample.mjs";

const defaults = { default_rounds: 3, max_rounds: 5, stop_on_consensus: true, hands_on: true, auto_apply_small: true, auto_handoff: false, small_change: { max_files: 3, max_lines: 80 }, copy_keep_days: 7, broken: false };

test("没有设置文件或缺少某项时用默认值，超出范围的轮数收回到范围内", t => {
  const root = folder(t), put = value => writeFileSync(join(root, "settings.json"), JSON.stringify(value));
  assert.deepEqual(conferenceSettings(root), defaults);
  put({ default_rounds: 2, small_change: { max_files: 1 }, max_subagents: 5 });
  assert.deepEqual(conferenceSettings(root), { ...defaults, default_rounds: 2, small_change: { max_files: 1, max_lines: 80 } });
  put({ conference: { default_rounds: 9, max_rounds: 4, hands_on: false, auto_apply_small: false, stop_on_consensus: false, copy_keep_days: 1 } });
  assert.deepEqual(conferenceSettings(root), { ...defaults, default_rounds: 4, max_rounds: 4, hands_on: false, auto_apply_small: false, stop_on_consensus: false, copy_keep_days: 1 });
  put({ default_rounds: 0, max_rounds: 50 });
  const { default_rounds, max_rounds } = conferenceSettings(root);
  assert.deepEqual([default_rounds, max_rounds], [1, 5]);
});

test("设置文件损坏时只讨论、不动手，也不改写文件", t => {
  const root = folder(t), path = join(root, "settings.json"), told = t.mock.method(console, "error", () => {});
  for (const text of ["{ 坏的", "[]", "null", '{"conference":null}', '{"conference":[]}', '{"conference":"x"}', '{"hands_on":"false"}', '{"conference":{"auto_apply_small":0}}', '{"stop_on_consensus":null}', '{"conference":{"small_change":[]}}', '{"conference":{"small_change":null}}', '{"conference":{"small_change":{"max_lines":"0"}}}', '{"conference":{"small_change":{"max_files":false}}}']) {
    writeFileSync(path, text);
    const { hands_on, auto_apply_small, default_rounds, broken } = conferenceSettings(root);
    assert.deepEqual([hands_on, auto_apply_small, default_rounds, broken], [false, false, 3, true], text);
    assert.equal(readFileSync(path, "utf8"), text);
  }
  const { length } = told.mock.calls;
  assert.ok(length >= 1);
  // An open page asks every moment.
  conferenceSettings(root);
  assert.equal(told.mock.calls.length, length);
});

test("自动唤起主控默认关闭，只认 true 和 false", t => {
  const root = folder(t), put = value => writeFileSync(join(root, "settings.json"), JSON.stringify(value));
  t.mock.method(console, "error", () => {});
  assert.equal(conferenceSettings(root).auto_handoff, false);
  put({ conference: { auto_handoff: true } });
  assert.deepEqual(conferenceSettings(root), { ...defaults, auto_handoff: true });
  for (const auto_handoff of ["true", 1, null]) {
    put({ auto_handoff });
    const { auto_handoff: on, hands_on, broken } = conferenceSettings(root);
    assert.deepEqual([on, hands_on, broken], [false, false, true], String(auto_handoff));
  }
});

test("在被派活的模型里不能启动办公室", t => {
  const root = folder(t), data = join(root, "data");
  mkdirSync(root, { recursive: true });
  for (const more of [[], ["--service"], ["--web"]]) {
    const { status, stderr } = spawnSync(process.execPath, [resolve("dist/server/index.js"), "--data-dir", data, "--work-dir", join(root, "work"), "--no-web", ...more],
      { encoding: "utf8", input: "", timeout: 20_000, env: { ...process.env, MULTI_MODEL_ACTIVE: "1" } });
    assert.equal(status, 1);
    assert.match(stderr, /MULTI_MODEL_ACTIVE/);
  }
  assert.equal(existsSync(data), false);
});
