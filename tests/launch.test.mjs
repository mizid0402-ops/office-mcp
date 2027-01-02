import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { launchService, serviceTask } from "../dist/server/launch.js";
import { cleanup, folder, until } from "./office-sample.mjs";

const windows = process.platform === "win32";
const alive = pid => { try { return process.kill(pid, 0); } catch (e) { return e.code === "EPERM"; } };

/** A service that only notes that it was started directly. */
function service(t) {
  const root = folder(t, "launch"), dataDir = join(root, "data"), entry = join(root, "entry.mjs"), direct = join(root, "direct"), pidFile = join(root, "pid");
  mkdirSync(dataDir);
  writeFileSync(entry, `import { writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); writeFileSync(${JSON.stringify(direct)}, process.argv.slice(2).join(" ")); process.chdir(tmpdir()); process.send("ready", () => process.exit(0));`);
  cleanup(t, async () => {
    if (!existsSync(pidFile)) return;
    const pid = Number(readFileSync(pidFile, "utf8"));
    if (pid) await until(() => !alive(pid), "entry exited");
  });
  return { root, dataDir, host: join(dataDir, "office.host.json"), direct, launch: timeoutMs => launchService(entry, dataDir, ["--x"], timeoutMs) };
}

/** Another program in the place of schtasks: Node under that name, which does what `act` says instead. Returns where it notes what it was asked. */
function schtasks(t, root, act) {
  const bin = join(root, "bin"), preload = join(root, "schtasks.cjs"), asked = join(root, "asked"), { PATH, NODE_OPTIONS } = process.env;
  mkdirSync(bin);
  copyFileSync(process.execPath, join(bin, "schtasks.exe"));
  writeFileSync(preload, `const { writeFileSync } = require("node:fs"), { basename } = require("node:path");
if (basename(process.execPath).toLowerCase() === "schtasks.exe") { writeFileSync(${JSON.stringify(asked)}, process.argv.slice(2).join(" ")); ${act}; process.exit(0); }`);
  cleanup(t, () => {
    process.env.PATH = PATH;
    if (NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = NODE_OPTIONS;
  });
  process.env.PATH = `${bin}${delimiter}${PATH}`;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  return asked;
}

test("计划任务按数据目录命名，不分大小写，不同目录不同名", () => {
  assert.match(serviceTask("x/data"), /^OfficeMCP-[0-9a-f]{16}$/);
  assert.equal(serviceTask("x/data"), serviceTask("X/other/../Data"));
  assert.notEqual(serviceTask("x/data"), serviceTask("x/data2"));
});

test("没有计划任务时直接启动服务", async t => {
  const { launch, direct } = service(t);
  await launch();
  assert.equal(readFileSync(direct, "utf8"), "--x --service");
});

test("有计划任务时由它启动，不再另开一个", async t => {
  const { root, dataDir, host, launch, direct } = service(t);
  writeFileSync(host, JSON.stringify({ secret: "上次留下的" }));
  const asked = schtasks(t, root, `writeFileSync(${JSON.stringify(host)}, JSON.stringify({ secret: "新的" }))`);
  await launch();
  assert.equal(existsSync(direct), !windows);
  if (windows) assert.equal(readFileSync(asked, "utf8"), `/tn ${serviceTask(dataDir)}`);
});

test("计划任务触发后办公室没有打开时直接启动，不把上次留下的文件当作已打开", async t => {
  const { root, host, launch, direct } = service(t);
  writeFileSync(host, JSON.stringify({ secret: "上次留下的" }));
  const asked = schtasks(t, root, "");
  await launch(5000);
  assert.equal(existsSync(asked), windows);
  assert.equal(readFileSync(direct, "utf8"), "--x --service");
});

test("计划任务和直接启动共用一份等待时间，都没有结果时按时返回", async t => {
  const { root, launch, direct } = service(t);
  // Starts, but never says that it is ready; ends once nobody waits for it any more.
  writeFileSync(join(root, "entry.mjs"), `import { writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; writeFileSync(${JSON.stringify(join(root, "pid"))}, String(process.pid)); writeFileSync(${JSON.stringify(direct)}, ""); process.chdir(tmpdir()); process.on("disconnect", () => process.exit(0));`);
  schtasks(t, root, "");
  const start = Date.now();
  await launch(4000);
  assert.ok(Date.now() - start < 5500, `等了 ${Date.now() - start} 毫秒`);
  assert.ok(existsSync(direct));
});
