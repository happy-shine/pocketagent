import { randomBytes } from "node:crypto";
import { basename, extname, join } from "node:path";

/**
 * Where to save a file someone sent. Its name comes from the sender: only the last part of it is used, so that
 * "../../x" stays in the folder, and it gets a suffix, so that two files of the same name do not overwrite each other.
 */
export function downloadPath(dir: string, fileName: string): string {
  const name = basename(fileName.replace(/\\/g, "/")).replace(/[\x00-\x1f]/g, "").replace(/^\.+/, "") || "file";
  const ext = extname(name).slice(0, 20);
  // File systems allow 255 bytes
  const stem = [...name.slice(0, name.length - extname(name).length)].slice(0, 60).join("");
  return join(dir, `${stem}_${Date.now()}_${randomBytes(3).toString("hex")}${ext}`);
}
