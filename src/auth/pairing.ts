import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { ApprovedPairing, PairingRequest } from "./types.js";

const EXPIRY_MS = 3600_000;
const MAX_PENDING = 20;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function isGroupPairingRequest(
  req: Pick<PairingRequest, "isGroup" | "senderId" | "chatId" | "channelType">,
): boolean {
  if (typeof req.isGroup === "boolean") return req.isGroup;
  if (req.senderId.startsWith("group:")) return true;
  if (req.channelType === "telegram") return Boolean(req.chatId && req.chatId !== req.senderId);
  return false;
}

function generateCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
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

  challenge(senderId: string, senderName: string, channelType: string, chatId: string, isGroup = false): PairingRequest {
    this.load();
    this.cleanup();
    const existing = this.requests.find((r) => {
      const rGroup = isGroupPairingRequest(r);
      if (rGroup !== isGroup || r.channelType !== channelType) return false;
      return isGroup ? r.chatId === chatId : r.senderId === senderId;
    });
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

  approve(code: string): ApprovedPairing | null {
    this.load();
    this.cleanup();
    const idx = this.requests.findIndex((r) => r.code === code.toUpperCase());
    if (idx === -1) return null;
    const req = this.requests[idx];
    this.requests.splice(idx, 1);
    this.persist();
    return {
      senderId: req.senderId,
      chatId: req.chatId,
      channelType: req.channelType,
      isGroup: isGroupPairingRequest(req),
    };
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
