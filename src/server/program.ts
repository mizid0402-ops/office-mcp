import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const windows = process.platform === "win32";

/** Where a program is, by its name alone. */
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env) {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  for (const folder of path.split(delimiter).filter(Boolean)) for (const file of windows ? [`${name}.cmd`, `${name}.exe`] : [name]) if (existsSync(join(folder, file))) return join(folder, file);
}
