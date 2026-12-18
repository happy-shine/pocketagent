import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, it, vi } from "vitest";
import * as parser from "../engines/codex/parser.js";
import { CodexEngineAdapter } from "../engines/codex/adapter.js";
import type { EngineEvent } from "../engines/types.js";
import type { Session } from "../sessions/types.js";

const retry = { type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: websocket closed by server before response.completed)" };
const answer = { type: "item.completed", item: { type: "agent_message", text: "OK" } };
const done = { type: "turn.completed" };

async function run(events: object[], code = 0) {
  const dir = mkdtempSync(join(tmpdir(), "pa-codex-"));
  const binary = join(dir, "fake.cjs");
  writeFileSync(binary, `
    require("node:fs").readFileSync(0);
    for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
    process.exitCode = ${code};
  `);
  // Launch the fixture through Node so Windows needs no shebang support.
  const spawnArgs = vi.spyOn(parser, "buildCodexSpawnArgs").mockImplementation(({ prompt }) => ({
    cmd: process.execPath, args: [binary], stdin: prompt,
  }));
  const adapter = new CodexEngineAdapter({
    type: "codex", binary, extraArgs: [], agentsDir: dir, workspaceDir: dir,
    apiPort: 0, maxProcesses: 1, idleTimeoutMs: 60000,
  }, pino({ level: "silent" }));
  const session = { sessionId: "s", chatId: "c", channelType: "telegram" } as Session;
  const output: EngineEvent[] = [];
  try {
    for await (const event of adapter.sendMessage(session, "test", "bot")) output.push(event);
    return output;
  } finally {
    spawnArgs.mockRestore();
    await adapter.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}

it("delivers exactly the normal answer after transient retries", async () => {
  const normal = await run([answer, done]);
  expect(normal).toMatchObject([{ type: "text", text: "OK" }, { type: "result", isError: false }]);
  expect(await run([retry, retry, answer, done])).toEqual(normal);
});

it("reports the terminal failure after retries", async () => {
  const failure = { type: "turn.failed", error: { message: "retries exhausted" } };
  expect(await run([retry, failure], 1)).toMatchObject([
    { type: "error", message: "retries exhausted" },
    { type: "result", isError: true, result: "retries exhausted" },
  ]);
});

it("rejects truncated output even on a clean exit", async () => {
  expect((await run([answer, retry])).at(-1)).toMatchObject({
    type: "result", isError: true, result: expect.stringContaining("without a terminal event"),
  });
});

it("rejects nonzero exits even after completion", async () => {
  expect((await run([answer, done], 7)).at(-1)).toMatchObject({
    type: "result", isError: true, result: expect.stringContaining("code 7"),
  });
});

it("keeps unrelated errors visible", async () => {
  const error = { type: "error", message: "authentication failed" };
  expect(await run([retry, error], 1)).toMatchObject([error, { type: "result", isError: true, result: error.message }]);
  // An error Codex got past is none: only `turn.failed` and the exit code fail a turn that has its result
  expect(await run([retry, error, answer, done])).toEqual(await run([answer, done]));
});
