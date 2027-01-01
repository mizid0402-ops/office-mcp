import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Undone last first: Windows does not let go of a folder whose database is still open. */
const undo = new WeakMap();
export function cleanup(t, step) {
  if (!undo.has(t)) {
    undo.set(t, []);
    t.after(async () => { for (const step of undo.get(t).reverse()) await step(); });
  }
  undo.get(t).push(step);
}

export function folder(t, name = "office") {
  const root = mkdtempSync(resolve("tests", `.${name}-`));
  cleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return root;
}

export const pipeName = root => process.platform === "win32" ? `\\\\.\\pipe\\office-mcp-test-${randomUUID()}` : join(root, `p${randomUUID().slice(0, 8)}`);
export const appHtml = resolve("dist/app/window.html");

export async function until(check, label) {
  for (const end = Date.now() + 5000; Date.now() < end; await delay(15)) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`等待超时：${label}`);
}

/** Calls a tool the way a program does, and throws what went wrong. */
export const caller = client => async (name, input = {}) => {
  const answer = await client.callTool({ name, arguments: input });
  if (answer.isError) throw new Error(answer.content[0].text);
  return answer.structuredContent;
};
export const question = text => ({ question: text, urgency: "normal", wait_sec: 0, options: ["甲", "乙"].map(text => ({ text, effect: `选${text}` })) });
