import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { loadConfig } from "../config/loader.js";
import { Gateway } from "../gateway/gateway.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Config hot reload", () => {
  let dataDir: string;
  let configPath: string;
  let gateway: Gateway;
  const savedHome = process.env.HOME;

  // Bots without a token connect nowhere
  const yaml = (names: string[], extra = "") =>
    `gateway:\n  port: ${port}\n  dataDir: "${dataDir}"\nbots:\n${names.map((n) => `  - name: ${n}\n${extra}`).join("")}`;
  let port = 0;
  const names = () => gateway.getBotsInfo().map((b) => b.name).sort();

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "pa-reload-"));
    process.env.HOME = dataDir; // a reload syncs skills into the home directory
    configPath = join(dataDir, "config.yaml");
    port = 20000 + Math.floor(Math.random() * 20000);
    writeFileSync(configPath, yaml(["one", "two"]));
    gateway = new Gateway(loadConfig(configPath), pino({ level: "silent" }), configPath);
    await gateway.start();
    await wait(150);
  });

  afterEach(async () => {
    await gateway.stop();
    process.env.HOME = savedHome;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("does not drop the bots when it sees the file while it is being rewritten", async () => {
    const bot = (gateway as any).bots.get("one");
    writeFileSync(configPath, "");
    await wait(60);
    writeFileSync(configPath, yaml(["one", "two", "three"]));
    await wait(1200);
    expect(names()).toEqual(["one", "three", "two"]);
    expect((gateway as any).bots.get("one")).toBe(bot);
  });

  it("keeps watching after editors replace the file", async () => {
    for (const list of [["one", "two", "three"], ["one"]]) {
      writeFileSync(`${configPath}.tmp`, yaml(list));
      renameSync(`${configPath}.tmp`, configPath);
      await wait(1000);
      expect(names()).toEqual([...list].sort());
    }
  });

  it("keeps ${ENV} references when the dashboard saves the expanded config", async () => {
    process.env.PA_TEST_SOUL = "expanded-secret";
    try {
      writeFileSync(configPath, yaml(["one"], `    soul: "\${PA_TEST_SOUL}"\n`));
      const config = loadConfig(configPath);
      expect(config.bots![0].soul).toBe("expanded-secret");
      config.bots![0].model = "opus";
      const res = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config }),
      });
      expect(res.status).toBe(200);
      const saved = readFileSync(configPath, "utf-8");
      expect(saved).toContain("${PA_TEST_SOUL}");
      expect(saved).not.toContain("expanded-secret");
      expect(saved).toContain("opus");
    } finally {
      delete process.env.PA_TEST_SOUL;
    }
  });

  it("shows an approved pairing in the config at once, so a dashboard save keeps it", async () => {
    const bot = [...(gateway as any).bots.values()].find((b: any) => b.name === "one");
    const { code } = bot.pairingManager.challenge("777", "Ann", "telegram", "777");
    const api = (path: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined).then((r) => r.json() as Promise<any>);
    expect(await api("/api/pairings/approve", { code })).toMatchObject({ ok: true, senderId: "777" });
    // What the dashboard loads right after, and sends back whole with its next save
    const { config } = await api("/api/config");
    expect(config.bots.find((b: any) => b.name === "one").allowFrom).toContain("777");
    config.bots.find((b: any) => b.name === "two").model = "opus";
    expect(await api("/api/config", { config })).toMatchObject({ ok: true });
    expect(bot.allowFrom.has("777")).toBe(true);
  });

  it("serves workspace files only from below the workspaces folder", () => {
    const root = join(dataDir, "workspaces");
    const ws = join(root, "one", "chat_s1");
    mkdirSync(join(ws, "sub"), { recursive: true });
    writeFileSync(join(ws, "sub", "a.txt"), "hello");
    writeFileSync(join(dataDir, "secret.txt"), "secret");
    // A sibling whose name merely starts with the workspace's
    mkdirSync(join(root, "one", "chat_s1-other"), { recursive: true });
    writeFileSync(join(root, "one", "chat_s1-other", "b.txt"), "other");

    expect(gateway.getWorkspaceFiles(ws, "sub").map((f) => f.relPath)).toEqual([join("sub", "a.txt")]);
    expect(gateway.readWorkspaceFile(ws, join("sub", "a.txt")).content).toBe("hello");
    expect(() => gateway.getWorkspaceFiles(dataDir)).toThrow(/outside/);
    expect(() => gateway.getWorkspaceFiles(ws, "..")).toThrow(/traversal/);
    expect(() => gateway.readWorkspaceFile(ws, join("..", "chat_s1-other", "b.txt"))).toThrow(/traversal/);
    expect(() => gateway.readWorkspaceFile(ws, join("..", "..", "..", "secret.txt"))).toThrow(/traversal/);
    expect(() => gateway.readWorkspaceFile(root, "x")).toThrow(/outside/);
    expect(() => gateway.deleteWorkspace(root)).toThrow(/root/);
    expect(() => gateway.deleteWorkspace(dataDir)).toThrow(/outside/);
    expect(gateway.deleteWorkspace(ws)).toBe(true);
    expect(existsSync(ws)).toBe(false);
    expect(existsSync(join(dataDir, "secret.txt"))).toBe(true);
  });
});
