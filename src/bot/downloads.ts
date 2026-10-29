import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export interface PruneDownloadsOptions {
  maxMb?: number;
  maxAgeDays?: number;
  keepPaths?: Set<string>;
  nowMs?: number;
}

export interface PruneDownloadsResult {
  removedFiles: number;
  removedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
}

interface FileEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * Prunes `<dataDir>/downloads` according to `maxAgeDays` (0 = disabled) and `maxMb` (0 = disabled).
 * Files listed in `keepPaths` (e.g. attachments just downloaded for the current turn) are never deleted.
 */
export function pruneDownloadsDir(
  downloadsRoot: string,
  opts: PruneDownloadsOptions = {},
): PruneDownloadsResult {
  const maxMb = opts.maxMb ?? 0;
  const maxAgeDays = opts.maxAgeDays ?? 0;
  const keepPaths = opts.keepPaths ?? new Set<string>();
  const nowMs = opts.nowMs ?? Date.now();

  if (!existsSync(downloadsRoot) || (maxMb <= 0 && maxAgeDays <= 0)) {
    return { removedFiles: 0, removedBytes: 0, remainingFiles: 0, remainingBytes: 0 };
  }

  const files: FileEntry[] = [];
  const walk = (dir: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
  };
  walk(downloadsRoot);

  let removedFiles = 0;
  let removedBytes = 0;
  const survivors: FileEntry[] = [];

  const maxAgeMs = maxAgeDays > 0 ? maxAgeDays * 86_400_000 : 0;

  for (const f of files) {
    if (!keepPaths.has(f.path) && maxAgeMs > 0 && nowMs - f.mtimeMs > maxAgeMs) {
      try {
        rmSync(f.path, { force: true });
        removedFiles++;
        removedBytes += f.size;
        continue;
      } catch {}
    }
    survivors.push(f);
  }

  let totalBytes = survivors.reduce((sum, f) => sum + f.size, 0);
  const maxBytes = maxMb > 0 ? maxMb * 1024 * 1024 : 0;

  if (maxBytes > 0 && totalBytes > maxBytes) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const kept: FileEntry[] = [];
    for (const f of survivors) {
      if (totalBytes > maxBytes && !keepPaths.has(f.path)) {
        try {
          rmSync(f.path, { force: true });
          totalBytes -= f.size;
          removedFiles++;
          removedBytes += f.size;
          continue;
        } catch {}
      }
      kept.push(f);
    }
    return {
      removedFiles,
      removedBytes,
      remainingFiles: kept.length,
      remainingBytes: totalBytes,
    };
  }

  return {
    removedFiles,
    removedBytes,
    remainingFiles: survivors.length,
    remainingBytes: totalBytes,
  };
}
