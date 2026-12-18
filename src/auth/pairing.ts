import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { PairingRequest } from "./types.js";

const EXPIRY_MS = 3600_000;
const MAX_PENDING = 20;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

export class PairingManager {
  private requests: PairingRequest[] = [];
  private storePath?: string;

  constructor(storePath?: string) {
    this.storePath = storePath;
    this.load();
  }

  private load(): void {
    if (this.storePath && existsSync(this.storePath)) {
      try {
        const data = JSON.parse(readFileSync(this.storePath, "utf-8"));
        this.requests = data.requests ?? [];
      } catch {
        this.requests = [];
      }
    }
  }

  challenge(senderId: string, senderName: string, channelType: string, chatId: string, isGroup?: boolean): PairingRequest {
    this.load();
    this.cleanup();
    // Per chat: approving a code also opens its chat, so a group must not answer with the code of a direct chat
    const existing = this.requests.find((r) => r.senderId === senderId && r.channelType === channelType && r.chatId === chatId);
    if (existing) return existing;
    if (this.requests.length >= MAX_PENDING) {
      this.requests.sort((a, b) => a.createdAt - b.createdAt);
      this.requests.shift();
    }
    const req: PairingRequest = {
      senderId,
      senderName,
      channelType,
      chatId,
      isGroup,
      code: generateCode(),
      createdAt: Date.now(),
      expiresAt: Date.now() + EXPIRY_MS,
    };
    this.requests.push(req);
    this.persist();
    return req;
  }

  /**
   * Takes a pending request. `groupId` is the chat to open along with the sender: set when the code was asked for
   * in a group, not for a direct chat (whose id differs from the user's on Discord).
   */
  approve(code: string): { senderId: string; chatId?: string; channelType: string; groupId?: string } | null {
    this.load();
    this.cleanup();
    const idx = this.requests.findIndex((r) => r.code === code.toUpperCase());
    if (idx === -1) return null;
    const req = this.requests[idx];
    this.requests.splice(idx, 1);
    this.persist();
    const inGroup = req.isGroup ?? Boolean(req.chatId && req.chatId !== req.senderId);
    return { senderId: req.senderId, chatId: req.chatId, channelType: req.channelType, groupId: inGroup ? req.chatId : undefined };
  }

  listPending(): PairingRequest[] {
    this.load();
    this.cleanup();
    return [...this.requests];
  }

  cleanup(): void {
    const now = Date.now();
    this.requests = this.requests.filter((r) => r.expiresAt > now);
  }

  private persist(): void {
    if (!this.storePath) return;
    mkdirSync(dirname(this.storePath), { recursive: true });
    const tmp = this.storePath + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, requests: this.requests }, null, 2));
    renameSync(tmp, this.storePath);
  }
}
