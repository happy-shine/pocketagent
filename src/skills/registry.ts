import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  lstatSync,
  symlinkSync,
  rmSync,
  cpSync,
  readlinkSync,
} from "node:fs";
import { join, basename, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface SkillInfo {
  name: string;
  description: string;
  dir: string;
  skillMdPath: string;
  scripts: string[];
  synced: {
    agy: boolean;
    claude: boolean;
    codex: boolean;
    grok: boolean;
  };
}

export interface SkillRegistryOptions {
  hubDir?: string;
  agySkillsDir?: string;
  claudeSkillsDir?: string;
  codexSkillsDir?: string;
  grokSkillsDir?: string;
}

/** Directories (or links to some) directly in `dir` that hold a SKILL.md. */
function skillNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => !name.startsWith(".") && existsSync(join(dir, name, "SKILL.md")));
  } catch {
    return [];
  }
}

function realPathOf(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function moveDir(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    // On another disk
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Puts a link to the directory `target` at `path`, after `clear` has made room there. The link is made first, under
 * another name: where links cannot be made (Windows without Developer Mode), what is at `path` stays.
 */
function linkDir(target: string, path: string, clear?: () => void): void {
  const pending = join(dirname(path), `.linking-${basename(path)}`);
  rmSync(pending, { force: true });
  // A junction needs no privilege on Windows
  symlinkSync(target, pending, process.platform === "win32" ? "junction" : "dir");
  try {
    clear?.();
    renameSync(pending, path);
  } catch (err) {
    rmSync(pending, { force: true });
    throw err;
  }
}

/** Directory name for a skill: lower case, with letters and digits of any script. */
function toSkillDirName(name: string): string {
  return name.trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
}

export class SkillRegistry {
  private static instance?: SkillRegistry;

  readonly hubDir: string;
  readonly agySkillsDir: string;
  readonly claudeSkillsDir: string;
  readonly codexSkillsDir: string;
  readonly grokSkillsDir: string;
  // Links of the user's that sync has already said it leaves alone
  private warned = new Set<string>();

  constructor(opts?: SkillRegistryOptions) {
    const home = homedir();
    this.hubDir = opts?.hubDir ?? join(home, ".pocketagent", "skills");
    this.agySkillsDir = opts?.agySkillsDir ?? join(home, ".gemini", "config", "skills");
    this.claudeSkillsDir = opts?.claudeSkillsDir ?? join(home, ".claude", "skills");
    this.codexSkillsDir = opts?.codexSkillsDir ?? join(home, ".codex", "skills");
    this.grokSkillsDir = opts?.grokSkillsDir ?? join(process.env.GROK_HOME || join(home, ".grok"), "skills");
  }

  static getInstance(opts?: SkillRegistryOptions): SkillRegistry {
    if (!SkillRegistry.instance || opts) {
      SkillRegistry.instance = new SkillRegistry(opts);
    }
    return SkillRegistry.instance;
  }

  /**
   * Parse YAML frontmatter metadata from SKILL.md
   */
  parseSkillMd(skillMdPath: string): { name: string; description: string } {
    try {
      const content = readFileSync(skillMdPath, "utf-8");
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (fmMatch) {
        const parsed = parseYaml(fmMatch[1]);
        if (parsed && typeof parsed === "object") {
          return {
            name: String(parsed.name || basename(dirname(skillMdPath))),
            description: String(parsed.description || "").trim(),
          };
        }
      }
    } catch {}
    return {
      name: basename(dirname(skillMdPath)),
      description: "",
    };
  }

  /**
   * Consolidate skills from all 4 CLI directories into Hub,
   * and ensure symlinks are created in all CLI directories.
   */
  sync(): SkillInfo[] {
    mkdirSync(this.hubDir, { recursive: true });
    const hubReal = realpathSync.native(this.hubDir);
    const cliDirs = [
      { type: "claude", dir: this.claudeSkillsDir },
      { type: "agy", dir: this.agySkillsDir },
      { type: "codex", dir: this.codexSkillsDir },
      { type: "grok", dir: this.grokSkillsDir },
    ].filter(({ dir }) => {
      try {
        mkdirSync(dir, { recursive: true });
        // A CLI folder that is itself a link to the hub has every skill already
        return realpathSync.native(dir) !== hubReal;
      } catch {
        return false;
      }
    });

    // 1. Ingest real skill directories or external symlinks from CLI folders into Hub if missing
    for (const { type, dir } of cliDirs) {
      for (const name of skillNames(dir)) {
        const src = join(dir, name);
        const hubSkillDir = join(this.hubDir, name);
        try {
          const inHub = realPathOf(hubSkillDir);
          // Linked to the hub, or the hub links here
          if (inHub && inHub === realPathOf(src)) continue;
          const isLink = lstatSync(src).isSymbolicLink();
          if (isLink) {
            // The user's own link, e.g. to a checkout they keep working in: it stays, and the hub links to the same
            // place instead of holding a copy that would go stale
            if (!inHub) linkDir(realpathSync.native(src), hubSkillDir, () => rmSync(hubSkillDir, { force: true }));
            // The hub has another skill of this name: the other CLIs get that one, this CLI keeps the user's.
            // A link into the hub is ours and is put right below
            else if (!this.linksIntoHub(src, hubReal) && !this.warned.has(src)) {
              this.warned.add(src);
              console.warn(`Skill "${name}" of ${type} is your own link to another skill than "${name}" in the hub. It is left as it is, so ${type} does not get the hub's`);
            }
            continue;
          }
          if (!inHub) {
            // Copied under another name first: a copy that fails halfway must not pass for the skill
            const partial = join(this.hubDir, `.partial-${name}`);
            rmSync(partial, { recursive: true, force: true });
            try {
              cpSync(src, partial, { recursive: true, dereference: true });
              rmSync(hubSkillDir, { force: true });
              renameSync(partial, hubSkillDir);
            } catch (err) {
              rmSync(partial, { recursive: true, force: true });
              throw err;
            }
            linkDir(hubSkillDir, src, () => rmSync(src, { recursive: true, force: true }));
          } else {
            // Another skill of the same name: the hub's is used, this one is kept aside
            const backups = join(this.hubDir, ".replaced");
            mkdirSync(backups, { recursive: true });
            const kept = join(backups, `${name}-${type}-${Date.now()}`);
            linkDir(hubSkillDir, src, () => moveDir(src, kept));
            console.warn(`Skill "${name}" of ${type} differs from the one in the hub, which is used instead. The replaced copy is in ${kept}`);
          }
        } catch (err) {
          console.warn(`Could not sync skill ${src}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 2. Ensure all skills in hubDir are symlinked into all 4 CLI directories
    for (const name of skillNames(this.hubDir)) {
      const hubSkillDir = join(this.hubDir, name);
      for (const { dir } of cliDirs) {
        const link = join(dir, name);
        try {
          const stat = lstatSync(link, { throwIfNoEntry: false });
          if (stat) {
            // A real directory left here could not be ingested (see above); it stays as it is
            if (!stat.isSymbolicLink() || realPathOf(link) === realPathOf(hubSkillDir)) continue;
            // So does a link to somewhere else, also one whose target is missing: it is the user's (see 3)
            if (!this.linksIntoHub(link, hubReal)) continue;
          }
          linkDir(hubSkillDir, link, () => rmSync(link, { force: true }));
        } catch (err) {
          console.warn(`Could not link skill ${name} into ${dir}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 3. Clean up links to skills that are no longer in the hub. Links elsewhere are the user's: their target may
    // only be missing for now, e.g. on a disk that is not mounted.
    for (const { dir } of cliDirs) {
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const link = join(dir, entry.name);
          if (!entry.isSymbolicLink() || existsSync(link)) continue;
          if (this.linksIntoHub(link, hubReal)) rmSync(link, { force: true });
        }
      } catch {}
    }

    return this.list();
  }

  /** Whether a link in a CLI folder is one of ours, pointing at an entry of the hub (which may be gone). */
  private linksIntoHub(link: string, hubReal: string): boolean {
    const parent = dirname(resolve(dirname(link), readlinkSync(link)));
    return parent === resolve(this.hubDir) || parent === hubReal;
  }

  /**
   * List all skills in hubDir and their sync status across CLIs.
   */
  list(): SkillInfo[] {
    if (!existsSync(this.hubDir)) return [];

    const skills: SkillInfo[] = [];
    let entries;
    try {
      entries = readdirSync(this.hubDir, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const skillDir = join(this.hubDir, entry.name);
      const skillMdPath = join(skillDir, "SKILL.md");
      if (!existsSync(skillMdPath)) continue;

      const meta = this.parseSkillMd(skillMdPath);

      // Find scripts in scripts/
      const scripts: string[] = [];
      const scriptsDir = join(skillDir, "scripts");
      if (existsSync(scriptsDir)) {
        try {
          const scriptEntries = readdirSync(scriptsDir, { withFileTypes: true });
          for (const se of scriptEntries) {
            if (!se.name.startsWith(".")) scripts.push(se.name);
          }
        } catch {}
      }

      const checkSynced = (cliDir: string) => {
        const target = join(cliDir, entry.name);
        return existsSync(target) && existsSync(join(target, "SKILL.md"));
      };

      skills.push({
        name: meta.name || entry.name,
        description: meta.description,
        dir: skillDir,
        skillMdPath,
        scripts,
        synced: {
          agy: checkSynced(this.agySkillsDir),
          claude: checkSynced(this.claudeSkillsDir),
          codex: checkSynced(this.codexSkillsDir),
          grok: checkSynced(this.grokSkillsDir),
        },
      });
    }

    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Generate markdown prompt catalog describing all available skills
   */
  generateSkillsPrompt(): string {
    const skills = this.list();
    if (skills.length === 0) return "";

    const lines: string[] = [
      "## Available Custom Skills",
      "",
      "The following custom skills are installed and available. When a user request matches a skill's description, read its `SKILL.md` instructions using your file viewing tool and execute its helper scripts or commands:",
      "",
    ];

    for (const skill of skills) {
      lines.push(`- **${skill.name}** (\`file://${skill.skillMdPath}\`):`);
      if (skill.description) {
        lines.push(`  ${skill.description}`);
      }
      if (skill.scripts.length > 0) {
        lines.push(`  *Scripts*: ${skill.scripts.map((s) => `\`${join(skill.dir, "scripts", s)}\``).join(", ")}`);
      }
      lines.push("");
    }

    return lines.join("\n").trim();
  }

  /**
   * Create a new skill in hub and immediately sync to all CLIs
   */
  createSkill(name: string, description: string, opts?: { scriptName?: string; scriptContent?: string }): SkillInfo {
    const safeName = toSkillDirName(name);
    if (!safeName) throw new Error("A skill name needs at least one letter or digit");
    const skillDir = join(this.hubDir, safeName);
    if (existsSync(skillDir)) throw new Error(`Skill "${safeName}" already exists`);
    mkdirSync(skillDir, { recursive: true });

    const scriptsDir = join(skillDir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });

    const scriptName = basename(opts?.scriptName ?? "run.py");
    const scriptPath = join(scriptsDir, scriptName);
    const defaultScriptContent =
      opts?.scriptContent ??
      `#!/usr/bin/env python3
import sys

def main():
    print(f"Executing skill: {safeName}")

if __name__ == "__main__":
    main()
`;
    writeFileSync(scriptPath, defaultScriptContent);

    const desc = description.trim() || `Custom skill: ${safeName}`;
    const skillMdContent = `---
${stringifyYaml({ name: safeName, description: desc }, { lineWidth: 0 }).trim()}
---

# ${safeName}

${desc}

## Usage

\`\`\`bash
python3 ${scriptPath} [options]
\`\`\`
`;
    writeFileSync(join(skillDir, "SKILL.md"), skillMdContent);

    this.sync();
    const skills = this.list();
    const created = skills.find((s) => s.name === safeName);
    if (!created) {
      throw new Error(`Failed to create skill ${safeName}`);
    }
    return created;
  }

  /**
   * Get skill details including SKILL.md raw content and list of files
   */
  getSkill(name: string): {
    skill: SkillInfo;
    skillMd: string;
    files: Array<{ name: string; relPath: string; isDir: boolean; size: number }>;
  } | null {
    const skill = this.find(name);
    if (!skill) return null;

    const skillMdPath = join(skill.dir, "SKILL.md");
    const skillMd = existsSync(skillMdPath) ? readFileSync(skillMdPath, "utf-8") : "";

    const files: Array<{ name: string; relPath: string; isDir: boolean; size: number }> = [];
    const scanDir = (dir: string, baseRel = "") => {
      try {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith(".")) continue;
          const fullPath = join(dir, entry.name);
          const relPath = baseRel ? `${baseRel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            files.push({ name: entry.name, relPath, isDir: true, size: 0 });
            scanDir(fullPath, relPath);
          } else {
            const stat = lstatSync(fullPath);
            files.push({ name: entry.name, relPath, isDir: false, size: stat.size });
          }
        }
      } catch {}
    };
    scanDir(skill.dir);

    return { skill, skillMd, files };
  }

  /**
   * Update SKILL.md content of a skill and re-sync across CLIs
   */
  updateSkill(name: string, skillMd: string): SkillInfo {
    const skill = this.find(name);
    if (!skill) {
      throw new Error(`Skill "${name}" not found in hub`);
    }

    writeFileSync(skill.skillMdPath, skillMd, "utf-8");

    this.sync();
    const updated = this.list().find((s) => s.dir === skill.dir);
    if (!updated) {
      throw new Error(`Failed to update skill "${name}"`);
    }
    return updated;
  }

  /**
   * Permanently delete a skill from Hub and remove symlinks across all 4 CLIs
   */
  deleteSkill(name: string): boolean {
    const skill = this.find(name);
    if (!skill) return false;

    // Links first, while they can still be told from other skills of the same name
    const real = realPathOf(skill.dir);
    for (const dir of [this.claudeSkillsDir, this.agySkillsDir, this.codexSkillsDir, this.grokSkillsDir]) {
      const target = join(dir, basename(skill.dir));
      try {
        if (lstatSync(target).isSymbolicLink() && realPathOf(target) === real) rmSync(target, { force: true });
      } catch {}
    }
    rmSync(skill.dir, { recursive: true, force: true });
    return true;
  }

  /** A skill of the hub by its directory name or by the name in its SKILL.md. */
  private find(name: string): SkillInfo | undefined {
    const skills = this.list();
    const dirName = toSkillDirName(name);
    return (
      skills.find((s) => basename(s.dir) === name) ??
      skills.find((s) => basename(s.dir) === dirName) ??
      skills.find((s) => s.name === name || s.name === dirName)
    );
  }
}
