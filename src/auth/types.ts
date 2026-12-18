export interface AccessCheckInput {
  senderId: string;
  chatId: string;
  isGroup: boolean;
  dmPolicy: "open" | "pairing" | "allowlist" | "disabled";
  groupPolicy: "open" | "pairing" | "allowlist" | "disabled";
  guildPolicy?: "open" | "pairing" | "allowlist" | "disabled";
  allowFrom: string[];
  groups: Record<string, { enabled: boolean; allowFrom?: string[] }>;
  guilds?: Record<string, { enabled: boolean; allowedChannels?: string[]; allowFrom?: string[] }>;
}

export interface AccessCheckResult {
  allowed: boolean;
  reason?:
    | "dm_disabled"
    | "not_in_allowlist"
    | "needs_pairing"
    | "group_disabled"
    | "group_not_configured"
    | "group_sender_blocked"
    | "needs_group_pairing"
    | "guild_disabled"
    | "guild_channel_not_allowed";
}

export interface PairingRequest {
  senderId: string;
  senderName: string;
  channelType: string;
  chatId: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  // Whether the code was asked for in a group; absent in requests stored by older versions
  isGroup?: boolean;
}
