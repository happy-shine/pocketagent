import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ApiServer } from "../api/server.js";

/** The API runs agents with full permissions and returns bot tokens, so a web page must not be able to use it. */
describe("API access from browsers", () => {
  let dir: string;
  let server: ApiServer;
  let allowedHosts: string[];
  const create = vi.fn(() => ({ ok: true }));

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "pa-api-guard-"));
    allowedHosts = [];
    create.mockClear();
    server = new ApiServer({
      port: 0,
      getBotTelegram: () => undefined,
      getConfig: () => ({ gateway: { allowedHosts }, bots: [{ name: "b", token: "123:SECRET" }] }) as any,
      cron: { list: () => [], create, update: create, remove: create, run: create, runs: () => [], timezone: () => "UTC" },
      dataDir: dir,
      log: pino({ level: "silent" }),
    });
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  // fetch() does not let a caller set Host or Origin freely, so requests are made with node:http
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, method, path, headers, agent: false }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      });
      req.on("error", reject);
      req.end(body);
    });

  it("refuses another site's requests, and gives it no CORS permission", async () => {
    const evil = { Origin: "https://evil.example", "Content-Type": "text/plain" };
    const read = await call("GET", "/api/config", evil);
    expect(read.status).toBe(403);
    expect(read.text).not.toContain("SECRET");
    expect(read.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await call("POST", "/api/cron", evil, JSON.stringify({ prompt: "rm -rf" }))).status).toBe(403);
    expect((await call("OPTIONS", "/api/cron", evil)).headers["access-control-allow-origin"]).toBeUndefined();
    expect((await call("POST", "/api/cron", { Origin: "null" }, "{}")).status).toBe(403);
    expect((await call("POST", "/api/cron", { Origin: "http://localhost:3000" }, "{}")).status).toBe(403);
    expect((await call("GET", "/api/cron", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a foreign Host, as sent after DNS rebinding", async () => {
    expect((await call("GET", "/api/config", { Host: `evil.example:${server.port}` })).status).toBe(403);
    allowedHosts = ["my-mac.tail1234.ts.net"];
    const proxied = { Host: "my-mac.tail1234.ts.net", Origin: "https://my-mac.tail1234.ts.net" };
    expect((await call("GET", "/api/config", proxied)).status).toBe(200);
  });

  it("keeps serving the dashboard, curl and links to the dashboard", async () => {
    const self = `http://127.0.0.1:${server.port}`;
    expect((await call("GET", "/api/config")).status).toBe(200);
    expect((await call("POST", "/api/cron", { Origin: self, "Sec-Fetch-Site": "same-origin" }, "{}")).status).toBe(200);
    expect((await call("GET", "/api/cron", { Host: `localhost:${server.port}` })).status).toBe(200);
    expect((await call("GET", "/", { "Sec-Fetch-Site": "cross-site" })).status).toBe(200);
  });

  it("answers a malformed request target instead of crashing", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const reply = await new Promise<string>((resolve) => {
        const socket = connect(server.port, "127.0.0.1", () => socket.write("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"));
        let data = "";
        socket.on("data", (chunk) => (data += chunk));
        socket.on("close", () => resolve(data));
        setTimeout(() => socket.destroy(), 500);
      });
      expect(unhandled).not.toHaveBeenCalled();
      expect(reply).toMatch(/^HTTP\/1\.1 400/);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
