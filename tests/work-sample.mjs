import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Records as a skill's script leaves them. */
export function writeRun(folder, id, run, { task = "任务", brief, answer, turns = [], notes = {} } = {}) {
  const dir = join(folder, "runs", id);
  mkdirSync(join(dir, "inbox"), { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ version: 1, run_id: id, status: "done", can_reply: true, changed: [], pid: process.pid, ...run }));
  writeFileSync(join(dir, "task.md"), task);
  writeFileSync(join(dir, "brief.md"), brief ?? task);
  if (answer !== undefined) writeFileSync(join(dir, "answer.md"), answer);
  if (turns.length) writeFileSync(join(dir, "turns.jsonl"), turns.map(turn => JSON.stringify(turn)).join("\n") + "\n");
  for (const [name, note] of Object.entries(notes)) writeFileSync(join(dir, "inbox", `${name}.json`), JSON.stringify(note));
  return dir;
}

export function writeResult(folder, task, text) {
  mkdirSync(join(folder, "tasks", task), { recursive: true });
  writeFileSync(join(folder, "tasks", task, "result.md"), text);
}

/** Stands for the skill's script: takes what is waiting, answers it and notes both down. */
export function writeScript(folder, { delay = 0, fail = false } = {}) {
  const dir = join(folder, "skills", "sample", "scripts"), path = join(dir, "dispatch.py");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `import json, os, sys, time, glob, datetime
sys.stderr.reconfigure(encoding="utf-8")
run = os.path.join(${JSON.stringify(folder)}, "runs", sys.argv[sys.argv.index("--reply") + 1])
with open(os.path.join(run, "calls"), "a") as f: f.write(" ".join(sys.argv[1:]) + "\\n")
if os.path.exists(os.path.join(run, "refuse")): print("额度已用完", file=sys.stderr); sys.exit(2)
${fail ? 'print("续接失败：会话不存在", file=sys.stderr); sys.exit(2)' : ""}
for path in sorted(glob.glob(os.path.join(run, "inbox", "*.json"))):
    if path.count(".") - run.count(".") != 1: continue
    taken = path[:-5] + ".sending.json"
    os.rename(path, taken)
    note = json.load(open(taken, encoding="utf-8"))
    with open(os.path.join(run, "told"), "a", encoding="utf-8") as f: f.write(json.dumps({"text": note["text"], "context": note.get("context")}, ensure_ascii=False) + "\\n")
    halted, until = False, time.time() + ${delay}
    while time.time() < until and not halted:
        time.sleep(0.05)
        halted = os.path.exists(os.path.join(run, "stop"))
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(os.path.join(run, "turns.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"id": note["id"], "time": note["time"], "role": "user", "text": note["text"]}, ensure_ascii=False) + "\\n")
        f.write(json.dumps({"id": note["id"], "time": now, "role": "model", "text": "" if halted else "已收到：" + note["text"], "seconds": ${delay}, **({"error": "用户已停止"} if halted else {})}, ensure_ascii=False) + "\\n")
    os.rename(taken, path[:-5] + ".sent.json")
`);
  return path;
}
