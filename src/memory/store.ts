import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Long-term memory shared by every engine: plain Markdown files the agent reads and writes with its own file tools.
 * Each store has an index, MEMORY.md, which goes into the system prompt, and one file per memory with YAML
 * frontmatter (name, description, type) that the agent opens when its index line looks relevant.
 *
 * Two stores per bot: chat memory, private to one chat, and bot memory, shared by all of the bot's chats.
 */

export const MEMORY_INDEX = "MEMORY.md";
// Deleted memories are kept here for a while, as <YYYY-MM-DD>-<file>: an unattended merge can be wrong
export const MEMORY_TRASH = ".trash";
export const TRASH_KEEP_DAYS = 30;
// The index is part of every system prompt; past these limits only its newest part is loaded
export const MAX_INDEX_LINES = 200;
export const MAX_INDEX_BYTES = 25_000;
// Total body bytes of memory files inlined directly into a store snapshot so the agent does not have to open each file
export const MAX_INLINED_MEMORY_BYTES = 20_000;
// Frontmatter is read from the top of a file only
const FRONTMATTER_SCAN_BYTES = 4096;

export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type MemoryScope = "chat" | "bot";

export interface MemoryFileInfo {
  file: string;
  name?: string;
  description?: string;
  type?: string;
  size: number;
  mtime: number;
}

export interface MemoryIndex {
  // As loaded into the prompt: truncated past the limits, credentials redacted
  text: string;
  truncated: boolean;
  lines: number;
  bytes: number;
}

export interface MemoryLoadedFile extends MemoryFileInfo {
  body: string;
}

export interface MemoryStoreSnapshot {
  scope: MemoryScope;
  dir: string;
  index: MemoryIndex;
  files?: MemoryLoadedFile[];
  omittedFiles?: string[];
}

/** The memory a session sees: both stores' indexes as they are now. */
export interface MemorySnapshot {
  chat: MemoryStoreSnapshot;
  bot: MemoryStoreSnapshot;
  isGroup: boolean;
  // Changes when either index changes, so a running conversation can be told
  fingerprint: string;
}

export interface MemoryOwner {
  botId: string;
  chatId: string;
  channelType: string;
  isGroup?: boolean;
}

const safeSegment = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");

export function botMemoryDir(rootDir: string, botId: string): string {
  return join(rootDir, safeSegment(botId), "bot");
}

export function chatMemoryDir(rootDir: string, botId: string, channelType: string, chatId: string): string {
  return join(rootDir, safeSegment(botId), "chats", `${safeSegment(channelType || "chat")}-${safeSegment(chatId)}`);
}

export function memoryDirFor(rootDir: string, owner: MemoryOwner, scope: MemoryScope): string {
  return scope === "bot" ? botMemoryDir(rootDir, owner.botId) : chatMemoryDir(rootDir, owner.botId, owner.channelType, owner.chatId);
}

/** A memory file name the gateway will touch: a plain `.md` name in the store's own directory. */
export function isMemoryFileName(file: string): boolean {
  // NFKC folds look-alikes such as fullwidth dots and slashes into the characters they imitate
  const normalized = file.normalize("NFKC");
  // On a case-insensitive disk (macOS) memory.md is the index
  if (file.toLowerCase() === MEMORY_INDEX.toLowerCase()) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/.test(file) && normalized === file && !file.includes("..");
}

// High-confidence credential shapes. The prompt already forbids saving secrets; this keeps one that slipped into an
// index out of every later prompt.
const SECRET_PATTERNS: RegExp[] = [
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, // Telegram bot token
  /\b[MNO][A-Za-z0-9_-]{23,25}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}(?![A-Za-z0-9_-])/g, // Discord bot token
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/g, // OpenAI
  /\bxai-[A-Za-z0-9]{40,}/g, // xAI
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{60,}/g,
  /\b(?:AKIA|ASIA)[A-Z2-7]{16}\b/g, // AWS access key id
  /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, // Google API key
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** Replaces credentials in memory text; `found` counts them. */
export function redactSecrets(text: string): { text: string; found: number } {
  let found = 0;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      found++;
      return "[REDACTED]";
    });
  }
  return { text: out, found };
}

/**
 * Cuts an index to the prompt limits: whole lines first, then bytes at a line break, with a warning. New memories
 * are added at the end, so the end is what is kept, below whatever stands above the first entry (a heading, a
 * standing note).
 */
export function truncateIndex(raw: string): MemoryIndex {
  const trimmed = raw.trim();
  const allLines = trimmed ? trimmed.split("\n") : [];
  const bytes = Buffer.byteLength(trimmed, "utf-8");
  const firstEntry = allLines.findIndex((line) => /^\s*[-*]\s*\[/.test(line));
  // A long text without entries is no head to keep
  const head = firstEntry > 0 && firstEntry <= 20 ? allLines.slice(0, firstEntry) : [];
  const headText = head.length > 0 ? `${head.join("\n")}\n` : "";
  const entries = allLines.slice(head.length);
  const room = Math.max(1, MAX_INDEX_LINES - head.length);
  let tail = entries.slice(-room).join("\n");
  let truncated = entries.length > room;
  const tailBytes = Math.max(1024, MAX_INDEX_BYTES - Buffer.byteLength(headText, "utf-8"));
  if (Buffer.byteLength(tail, "utf-8") > tailBytes) {
    const whole = Buffer.from(tail, "utf-8");
    const cut = whole.subarray(whole.length - tailBytes).toString("utf-8");
    const firstBreak = cut.indexOf("\n");
    tail = firstBreak >= 0 ? cut.slice(firstBreak + 1) : cut;
    truncated = true;
  }
  let text = truncated ? headText + tail : trimmed;
  if (truncated) {
    const left = allLines.length - text.split("\n").length;
    text +=
      `\n\n> WARNING: ${MEMORY_INDEX} is ${allLines.length} lines / ${bytes} bytes (limit: ${MAX_INDEX_LINES} lines, ` +
      `${MAX_INDEX_BYTES} bytes). Only its newest part was loaded` +
      (left > 0 ? `: the ${left} oldest lines were left out` : "") +
      ". Keep index entries to one short line each and move detail into topic files.";
  }
  return { text, truncated, lines: allLines.length, bytes };
}

/** Reads a file unless it is a symlink, which could point the gateway at files outside the store. */
function readRegularFile(path: string, maxBytes?: number): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return null;
    if (maxBytes === undefined || stat.size <= maxBytes) return readFileSync(path, "utf-8");
    const buf = Buffer.alloc(maxBytes);
    const fd = openSync(path, "r");
    try {
      const n = readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString("utf-8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function readIndex(dir: string): MemoryIndex {
  const raw = readRegularFile(join(dir, MEMORY_INDEX)) ?? "";
  return truncateIndex(redactSecrets(raw).text);
}

/** `name`, `description` and `type` from a file's frontmatter, if it starts with one. */
export function parseFrontmatter(content: string): { name?: string; description?: string; type?: string } {
  const match = content.replace(/^﻿/, "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/);
    if (kv && kv[2]) fields[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, "");
  }
  return { name: fields.name, description: fields.description, type: fields.type };
}

/** The store's memory files (not the index), newest first. */
export function listMemoryFiles(dir: string): MemoryFileInfo[] {
  if (!existsSync(dir)) return [];
  const files: MemoryFileInfo[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === MEMORY_INDEX || !isMemoryFileName(entry.name)) continue;
    const path = join(dir, entry.name);
    try {
      const stat = lstatSync(path);
      // Names and descriptions go into prompts too
      const head = redactSecrets(readRegularFile(path, FRONTMATTER_SCAN_BYTES) ?? "").text;
      files.push({ file: entry.name, ...parseFrontmatter(head), size: stat.size, mtime: stat.mtimeMs });
    } catch {
      // Removed while listing
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

export function readMemoryFile(dir: string, file: string): string | null {
  if (file !== MEMORY_INDEX && !isMemoryFileName(file)) return null;
  const content = readRegularFile(join(dir, file));
  return content === null ? null : redactSecrets(content).text;
}

/**
 * Deletes a memory file and the index lines that link to it. False if there was no such file. With `keep` the file
 * goes to the store's trash, from where it can be put back by hand; that is for tidying up, not for something that
 * was deleted because it must be gone.
 */
export function deleteMemoryFile(dir: string, file: string, now = Date.now(), keep = true): boolean {
  if (!isMemoryFileName(file)) return false;
  const path = join(dir, file);
  try {
    if (!lstatSync(path).isFile()) return false;
  } catch {
    return false;
  }
  if (keep) moveToTrash(dir, file, now);
  else rmSync(path, { force: true });
  // Here too, so that the trash empties in stores no review ever runs for
  pruneMemoryTrash(dir, now);
  const indexPath = join(dir, MEMORY_INDEX);
  const index = readRegularFile(indexPath);
  if (index !== null) {
    const link = `](${file})`;
    const kept = index.split("\n").filter((line) => !line.includes(link) && !line.includes(`](./${file})`));
    writeFileSync(indexPath, kept.join("\n"));
  }
  return true;
}

function moveToTrash(dir: string, file: string, now: number): void {
  const path = join(dir, file);
  const trash = join(dir, MEMORY_TRASH);
  try {
    mkdirSync(trash, { recursive: true });
    // A link here would move the file out of the store
    if (!lstatSync(trash).isDirectory()) throw new Error("not a directory");
    const day = new Date(now).toISOString().slice(0, 10);
    // An earlier version deleted the same day is kept too
    let kept = join(trash, `${day}-${file}`);
    for (let n = 2; existsSync(kept); n++) kept = join(trash, `${day}-${n}-${file}`);
    renameSync(path, kept);
  } catch {
    rmSync(path, { force: true });
  }
}

/** Removes what has been in a store's trash for longer than `keepDays`; returns the names removed. */
export function pruneMemoryTrash(dir: string, now = Date.now(), keepDays = TRASH_KEEP_DAYS): string[] {
  const trash = join(dir, MEMORY_TRASH);
  const cutoff = new Date(now - keepDays * 86_400_000).toISOString().slice(0, 10);
  const removed: string[] = [];
  let names: string[];
  try {
    if (!lstatSync(trash).isDirectory()) return removed;
    names = readdirSync(trash);
  } catch {
    return removed;
  }
  for (const name of names) {
    const day = /^(\d{4}-\d{2}-\d{2})-/.exec(name)?.[1];
    if (!day || day >= cutoff) continue;
    try {
      rmSync(join(trash, name), { force: true });
      removed.push(name);
    } catch {
      // Tried again on the next run
    }
  }
  return removed;
}

/** The index line of a memory, in the format the agents write. */
export function indexLineFor(file: string, name?: string, description?: string): string {
  return `- [${name || file.replace(/\.md$/, "")}](${file}) — ${description ?? ""}`.trimEnd();
}

/**
 * Makes the index agree with the files: drops lines that link to a memory which is no longer there and adds a line
 * for each memory that has none. Other lines stay as they are.
 */
export function repairIndex(dir: string): { dropped: string[]; added: string[] } {
  const result = { dropped: [] as string[], added: [] as string[] };
  const indexPath = join(dir, MEMORY_INDEX);
  const index = readRegularFile(indexPath);
  // No index yet is fine; one that is not a plain file is not ours to write
  if (index === null && lstatSync(indexPath, { throwIfNoEntry: false })) return result;
  const files = listMemoryFiles(dir);
  const present = new Set(files.map((f) => f.file.toLowerCase()));
  const linked = new Set<string>();
  const indexText = (index ?? "").toLowerCase();
  const lines = (index ?? "").split("\n").filter((line) => {
    // Only a line that is one entry and nothing else is ours to drop: "- [name](file.md) — description". A link
    // in running text, or to a file that is no memory (a guide, a linked file), is the writer's business.
    const entry = /^\s*[-*]\s*\[[^\]]*\]\((?:\.\/)?([^)\s]+)\)/.exec(line);
    const target = entry && isMemoryFileName(entry[1]) ? entry[1] : undefined;
    if (target && !present.has(target.toLowerCase()) && !lstatSync(join(dir, target), { throwIfNoEntry: false })) {
      result.dropped.push(target);
      return false;
    }
    if (target) linked.add(target.toLowerCase());
    return true;
  });
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  // Oldest first: the newest memory ends up last, where a new one would have been written
  for (const f of files.reverse()) {
    // Mentioned in any form (an absolute path, a titled link, [[name]]) counts as indexed; a file without a name
    // in its frontmatter is not a memory an agent wrote
    const stem = f.file.replace(/\.md$/, "").toLowerCase();
    if (linked.has(f.file.toLowerCase()) || indexText.includes(f.file.toLowerCase()) || indexText.includes(`[[${stem}]]`) || !f.name) continue;
    lines.push(indexLineFor(f.file, f.name, f.description));
    result.added.push(f.file);
  }
  if (result.dropped.length > 0 || result.added.length > 0) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(indexPath, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf-8");
  }
  return result;
}

/** Creates both stores' directories, so the prompt can tell the agent to write there without checking. */
export function ensureMemoryDirs(rootDir: string, owner: MemoryOwner): { chatDir: string; botDir: string } {
  const chatDir = memoryDirFor(rootDir, owner, "chat");
  const botDir = memoryDirFor(rootDir, owner, "bot");
  mkdirSync(chatDir, { recursive: true });
  mkdirSync(botDir, { recursive: true });
  return { chatDir, botDir };
}

/** Body of a memory file without its leading YAML frontmatter block. */
export function stripFrontmatter(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
}

const TYPE_PRIORITY: Record<string, number> = {
  feedback: 0,
  user: 1,
  reference: 2,
  project: 3,
};

/**
 * Loads the store's memory files in priority order (feedback and user rules first, then reference and project,
 * newest first within each tier) up to `maxBytes` so standing rules and context are already in the prompt without
 * depending on the model proactively calling a file-read tool.
 */
export function loadInlinedMemories(
  dir: string,
  maxBytes = MAX_INLINED_MEMORY_BYTES,
): { files: MemoryLoadedFile[]; omittedFiles: string[] } {
  const infos = listMemoryFiles(dir).sort((a, b) => {
    const pa = TYPE_PRIORITY[a.type ?? ""] ?? 4;
    const pb = TYPE_PRIORITY[b.type ?? ""] ?? 4;
    return pa !== pb ? pa - pb : b.mtime - a.mtime;
  });
  const files: MemoryLoadedFile[] = [];
  const omittedFiles: string[] = [];
  let usedBytes = 0;
  for (const info of infos) {
    const raw = readMemoryFile(dir, info.file);
    if (!raw) continue;
    const body = stripFrontmatter(raw);
    if (!body) continue;
    const bytes = Buffer.byteLength(body, "utf-8");
    if (usedBytes + bytes <= maxBytes) {
      files.push({ ...info, body });
      usedBytes += bytes;
    } else {
      omittedFiles.push(info.file);
    }
  }
  return { files, omittedFiles };
}

export function loadMemorySnapshot(rootDir: string, owner: MemoryOwner): MemorySnapshot {
  const { chatDir, botDir } = ensureMemoryDirs(rootDir, owner);
  const chatInlined = loadInlinedMemories(chatDir);
  const botInlined = loadInlinedMemories(botDir);
  const chat: MemoryStoreSnapshot = {
    scope: "chat",
    dir: chatDir,
    index: readIndex(chatDir),
    files: chatInlined.files,
    omittedFiles: chatInlined.omittedFiles,
  };
  const bot: MemoryStoreSnapshot = {
    scope: "bot",
    dir: botDir,
    index: readIndex(botDir),
    files: botInlined.files,
    omittedFiles: botInlined.omittedFiles,
  };
  const hash = createHash("sha1").update(chat.index.text).update("\0").update(bot.index.text);
  for (const f of [...chatInlined.files, ...botInlined.files]) {
    hash.update("\0").update(`${f.file}:${f.type ?? ""}:${f.body}`);
  }
  const fingerprint = hash.digest("hex").slice(0, 16);
  return { chat, bot, isGroup: Boolean(owner.isGroup), fingerprint };
}
