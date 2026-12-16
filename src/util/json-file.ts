import { existsSync, readFileSync, renameSync } from "node:fs";

/**
 * Parses a state file; undefined if there is none. A damaged file (power loss, a slip while editing by hand) is moved
 * aside rather than treated as empty, because the next save would replace it and lose everything in it.
 */
export function readJsonFile<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf-8");
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    const kept = `${path}.corrupt-${Date.now()}`;
    renameSync(path, kept);
    console.error(`${path} is damaged (${err instanceof Error ? err.message : String(err)}). Kept it as ${kept} and starting without it.`);
    return undefined;
  }
}
