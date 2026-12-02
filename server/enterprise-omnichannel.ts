import { createCipheriv, createDecipheriv, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";
import { matchesZone } from "./enterprise-brain.ts";
import { autoProposeDecisionFromBotReply, autoProposeKnowledgeFromBotReply } from "./enterprise-runtime-hooks.ts";
import { getEnterpriseTeamOrchestrator } from "./enterprise-team.ts";
import { scanAndRedactText, scanPromptInjection } from "./enterprise-dlp.ts";
import {
  DATA_TIER_RANK,
  getEnterpriseGovernanceStore,
  type DataClassificationTier,
} from "./enterprise-governance.ts";

export type ChannelPlatform = "zalo" | "telegram" | "whatsapp" | "discord";

export interface OmnichannelGroupConfig {
  id: string;
  platform: ChannelPlatform;
  name: string;
  groupId: string;
  botId: string;
  botName: string;
  scopeZone: string;
  maxChannelTier: DataClassificationTier;
  allowExternalGuests: boolean;
  topicId?: string;
  replyMode?: "always" | "mention_only";
  botMentions?: string[];
  pairingMode?: "strict_block" | "admin_approve";
  telegramBotToken?: string;
  discordWebhookUrl?: string;
  webhookSecret?: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface BindingOtpChallenge {
  code: string;
  employeeEmail: string;
  platform: ChannelPlatform;
  expiresAt: number;
  createdBy: string;
  failedAttempts?: number;
}

export interface VerifiedIdentityBinding {
  id: string;
  employeeEmail: string;
  platform: ChannelPlatform;
  externalUserId: string;
  externalDisplayName: string;
  status: "active" | "revoked";
  verifiedAt: number;
  revokedAt?: number;
}

export interface OmnichannelSyncEvent {
  id: string;
  platform: ChannelPlatform;
  channelConfigId: string;
  groupId: string;
  scopeZone: string;
  senderExternalId: string;
  senderEmail?: string;
  isGuestMode: boolean;
  effectiveTier: DataClassificationTier;
  inboundText: string;
  outboundReply: string;
  replyToExternalId?: string;
  blocked: boolean;
  blockReason?: string;
  createdAt: number;
}

export interface OmnichannelPairingRequest {
  id: string;
  platform: ChannelPlatform;
  groupId: string;
  topicId?: string;
  externalUserId: string;
  displayName: string;
  firstMessage: string;
  status: "pending" | "approved" | "rejected";
  createdAt: number;
  resolvedBy?: string;
  resolvedAt?: number;
}

export interface OmnichannelContactRecord {
  key: string;
  platform: ChannelPlatform;
  externalUserId: string;
  displayName: string;
  role: "internal" | "approved" | "pending" | "blocked";
  lastGroupId?: string;
  approvedGroupIds?: string[];
  updatedAt: number;
}

export interface OmnichannelState {
  channels: Record<string, OmnichannelGroupConfig>;
  otps: Record<string, BindingOtpChallenge>;
  bindings: Record<string, VerifiedIdentityBinding>;
  syncEvents: OmnichannelSyncEvent[];
  pairingRequests?: Record<string, OmnichannelPairingRequest>;
  channelContacts?: Record<string, OmnichannelContactRecord>;
  sessionEpochs?: Record<string, number>;
  updatedAt: number;
}

function deriveOmniKey(filePath: string): Buffer {
  const secret = process.env.RAI2_VAULT_KEY || process.env.OMB_SESSION_SECRET || process.env.RAI2_CUSTOM_LICENSE_PUBLIC_KEY || `${filePath}:rai2-omni-v1`;
  return scryptSync(secret, "rai2-omni-salt", 32);
}

function sealSecret(plain: string | undefined, key: Buffer): string | undefined {
  if (!plain || !plain.trim()) return undefined;
  const s = plain.trim();
  if (s.startsWith("enc:v1:")) return s;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(s, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function unsealSecret(sealed: string | undefined, key: Buffer): string | undefined {
  if (!sealed || !sealed.trim()) return undefined;
  if (!sealed.startsWith("enc:v1:")) return sealed;
  try {
    const parts = sealed.split(":");
    if (parts.length !== 5) return undefined;
    const iv = Buffer.from(parts[2]!, "hex");
    const tag = Buffer.from(parts[3]!, "hex");
    const data = Buffer.from(parts[4]!, "hex");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

function isSafeDiscordWebhook(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === "https:" && (u.hostname === "discord.com" || u.hostname === "discordapp.com") && u.pathname.startsWith("/api/webhooks/");
  } catch {
    return false;
  }
}

const VALID_PLATFORMS: readonly ChannelPlatform[] = ["zalo", "telegram", "whatsapp", "discord"];

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function bindingKey(platform: ChannelPlatform, externalUserId: string): string {
  return `${platform}:${externalUserId.trim()}`;
}

function maskSecret(val?: string): string | undefined {
  if (!val || !val.trim()) return undefined;
  const s = val.trim();
  if (s.length <= 6) return "***";
  return `***${s.slice(-4)}`;
}

function minTier(a: DataClassificationTier, b: DataClassificationTier, c: DataClassificationTier): DataClassificationTier {
  const rankA = DATA_TIER_RANK[a] ?? 0;
  const rankB = DATA_TIER_RANK[b] ?? 0;
  const rankC = DATA_TIER_RANK[c] ?? 0;
  const minRank = Math.min(rankA, rankB, rankC);
  const found = (Object.entries(DATA_TIER_RANK) as Array<[DataClassificationTier, number]>).find(
    ([, r]) => r === minRank,
  );
  return found ? found[0] : "public";
}

export class EnterpriseOmnichannelGateway {
  private webhookRateBuckets = new Map<string, { count: number; resetAt: number }>();
  private readonly filePath: string;
  private readonly encKey: Buffer;
  private state: OmnichannelState;
  private readonly processedUpdateIds = new Set<string>();

  constructor(dataDir?: string) {
    const baseDir =
      dataDir ||
      process.env.RAI2_DATA_DIR ||
      process.env.OMB_DATA_DIR ||
      process.env.DATA_DIR ||
      "/tmp";
    this.filePath = join(baseDir, "enterprise-omnichannel.json");
    this.encKey = deriveOmniKey(this.filePath);
    this.state = this.loadFromDisk();
    this.state.pairingRequests ??= {};
    this.state.channelContacts ??= {};
    this.state.sessionEpochs ??= {};
  }

  private loadFromDisk(): OmnichannelState {
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<OmnichannelState>;
        return {
          channels: parsed.channels ?? {},
          otps: parsed.otps ?? {},
          bindings: parsed.bindings ?? {},
          syncEvents: Array.isArray(parsed.syncEvents) ? parsed.syncEvents : [],
          updatedAt: parsed.updatedAt ?? Date.now(),
        };
      } catch {
        // Fallback on corrupt file
      }
    }
    return { channels: {}, otps: {}, bindings: {}, syncEvents: [], updatedAt: Date.now() };
  }

  private saveToDisk(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const toWrite = structuredClone(this.state);
    for (const ch of Object.values(toWrite.channels)) {
      if (ch.telegramBotToken) ch.telegramBotToken = sealSecret(ch.telegramBotToken, this.encKey);
      if (ch.discordWebhookUrl) ch.discordWebhookUrl = sealSecret(ch.discordWebhookUrl, this.encKey);
      if (ch.webhookSecret) ch.webhookSecret = sealSecret(ch.webhookSecret, this.encKey);
    }
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(toWrite, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  public verifyTelegramWebhookSecret(groupId: string, providedSecret: string, topicId?: string): { ok: boolean; telegramBotToken?: string } {
    const ch = this.findChannelConfig("telegram", groupId, topicId);
    if (!ch) return { ok: false };
    const realSecret = unsealSecret(ch.webhookSecret, this.encKey);
    if (!realSecret) {
      return { ok: false };
    }
    const a = Buffer.from(realSecret, "utf8");
    const b = Buffer.from(providedSecret, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false };
    }
    return { ok: true, telegramBotToken: unsealSecret(ch.telegramBotToken, this.encKey) };
  }

  public verifyZaloWebhookSecret(groupId: string, providedSecret: string): { ok: boolean } {
    const ch = Object.values(this.state.channels).find(
      (c) => c.platform === "zalo" && c.groupId === groupId.trim() && c.enabled,
    );
    if (!ch) return { ok: false };
    const realSecret = unsealSecret(ch.webhookSecret, this.encKey);
    if (!realSecret) return { ok: false };
    const a = Buffer.from(realSecret, "utf8");
    const b = Buffer.from(providedSecret, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false };
    }
    return { ok: true };
  }

  public async dispatchZaloReply(workspaceId: string, toId: string, text: string, threadType: "group" | "user" = "group"): Promise<boolean> {
    if (!toId.trim() || !text.trim()) return false;
    const CHUNK_LIMIT = 1800;
    try {
      for (let offset = 0; offset < text.length; offset += CHUNK_LIMIT) {
        const chunk = text.slice(offset, offset + CHUNK_LIMIT);
        const resp = await fetch("http://127.0.0.1:18789/send-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId: (workspaceId && workspaceId !== "default") ? workspaceId : (process.env.OMB_SIGNIN_TENANT_SLUG || "default"), toId, text: chunk, threadType }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!resp.ok) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  public checkWebhookRateLimit(bucketKey: string, maxPerMinute = 90): boolean {
    const buckets = (this.webhookRateBuckets ??= new Map<string, { count: number; resetAt: number }>());
    const now = Date.now();
    const cur = buckets.get(bucketKey);
    if (!cur || now >= cur.resetAt) {
      if (buckets.size > 2000) buckets.clear();
      buckets.set(bucketKey, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (cur.count >= maxPerMinute) return false;
    cur.count += 1;
    return true;
  }

  public claimWebhookUpdateOnce(updateKey: string | undefined): boolean {
    if (!updateKey) return true;
    if (this.processedUpdateIds.has(updateKey)) return false;
    if (this.processedUpdateIds.size > 2000) {
      const first = this.processedUpdateIds.values().next().value;
      if (first) this.processedUpdateIds.delete(first);
    }
    this.processedUpdateIds.add(updateKey);
    return true;
  }

  public revokeSingleBinding(platform: ChannelPlatform, externalUserId: string, actor = "admin"): boolean {
    const key = bindingKey(platform, externalUserId);
    const b = this.state.bindings[key];
    if (!b || b.status !== "active") return false;
    b.status = "revoked";
    b.revokedAt = Date.now();
    this.state.updatedAt = Date.now();
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.channel_binding_revoked", {
      employeeEmail: b.employeeEmail,
      platform,
      externalUserId,
    });
    return true;
  }

  public async dispatchTelegramReply(token: string, chatId: string, text: string, replyToMessageId?: string, topicId?: string): Promise<void> {
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: text.slice(0, 4000),
          ...(replyToMessageId && /^\d+$/.test(replyToMessageId) ? { reply_to_message_id: Number(replyToMessageId) } : {}),
          ...(topicId && /^\d+$/.test(topicId) ? { message_thread_id: Number(topicId) } : {}),
        }),
      });
    } catch {
      // Non-fatal network dispatch
    }
  }

  public getStateMasked(): OmnichannelState {
    const cloned = structuredClone(this.state);
    for (const ch of Object.values(cloned.channels)) {
      if (ch.telegramBotToken) ch.telegramBotToken = maskSecret(unsealSecret(ch.telegramBotToken, this.encKey));
      if (ch.discordWebhookUrl) ch.discordWebhookUrl = maskSecret(unsealSecret(ch.discordWebhookUrl, this.encKey));
      if (ch.webhookSecret) ch.webhookSecret = maskSecret(unsealSecret(ch.webhookSecret, this.encKey));
    }
    return cloned;
  }

  public getScopedStateMasked(opts: {
    isAdmin: boolean;
    employeeZone?: string;
    employeeEmail?: string;
  }): OmnichannelState {
    const full = this.getStateMasked();
    if (opts.isAdmin) return full;
    const email = opts.employeeEmail?.trim().toLowerCase();
    const zone = opts.employeeZone?.trim();
    const channels: Record<string, OmnichannelGroupConfig> = {};
    for (const [id, ch] of Object.entries(full.channels)) {
      if (matchesZone(ch.scopeZone, zone)) channels[id] = ch;
    }
    const bindings: Record<string, VerifiedIdentityBinding> = {};
    for (const [k, b] of Object.entries(full.bindings)) {
      if (email && b.employeeEmail.toLowerCase() === email) bindings[k] = b;
    }
    const otps: Record<string, BindingOtpChallenge> = {};
    for (const [k, o] of Object.entries(full.otps)) {
      if (email && o.employeeEmail.toLowerCase() === email) otps[k] = o;
    }
    const syncEvents = full.syncEvents.filter((ev) => matchesZone(ev.scopeZone, zone));
    return { channels, otps, bindings, syncEvents, updatedAt: full.updatedAt };
  }

  public upsertChannel(
    input: {
      id?: string;
      platform: ChannelPlatform;
      name: string;
      groupId: string;
      botId?: string;
      botName?: string;
      scopeZone?: string;
      maxChannelTier?: DataClassificationTier;
      allowExternalGuests?: boolean;
      topicId?: string;
      replyMode?: "always" | "mention_only";
      botMentions?: string[];
      pairingMode?: "strict_block" | "admin_approve";
      telegramBotToken?: string;
      discordWebhookUrl?: string;
      webhookSecret?: string;
      enabled?: boolean;
    },
    actor = "admin",
  ): OmnichannelGroupConfig {
    if (!VALID_PLATFORMS.includes(input.platform)) {
      throw new Error(`Unsupported channel platform: ${input.platform}`);
    }
    const name = input.name.trim().slice(0, 120);
    const groupId = input.groupId.trim().slice(0, 120);
    if (!name || !groupId) throw new Error("Channel name and groupId are required");

    const cleanTopicId = input.topicId?.trim() || "";
    const existing = input.id
      ? this.state.channels[input.id]
      : Object.values(this.state.channels).find(
          (c) => c.platform === input.platform && c.groupId === groupId && (c.topicId ?? "") === cleanTopicId,
        );
    const now = Date.now();
    const cfg: OmnichannelGroupConfig = {
      id: existing?.id ?? makeId("ch"),
      platform: input.platform,
      name,
      groupId,
      botId: (input.botId ?? existing?.botId ?? "enterprise-group-bot").trim(),
      botName: (input.botName ?? existing?.botName ?? "Trợ lý Nhóm AI").trim(),
      scopeZone: (input.scopeZone ?? existing?.scopeZone ?? "all").trim() || "all",
      maxChannelTier:
        input.maxChannelTier && input.maxChannelTier in DATA_TIER_RANK
          ? input.maxChannelTier
          : (existing?.maxChannelTier ?? "zone"),
      allowExternalGuests: input.allowExternalGuests ?? existing?.allowExternalGuests ?? false,
      ...(input.topicId?.trim() ? { topicId: input.topicId.trim() } : existing?.topicId ? { topicId: existing.topicId } : {}),
      replyMode: input.replyMode ?? existing?.replyMode ?? "always",
      ...(Array.isArray(input.botMentions) ? { botMentions: input.botMentions.map((m) => m.trim()).filter(Boolean) } : existing?.botMentions ? { botMentions: existing.botMentions } : {}),
      pairingMode: input.pairingMode ?? existing?.pairingMode ?? "strict_block",
      ...(input.telegramBotToken?.trim()
        ? { telegramBotToken: sealSecret(input.telegramBotToken.trim(), this.encKey) }
        : existing?.telegramBotToken
          ? { telegramBotToken: existing.telegramBotToken }
          : {}),
      ...(input.discordWebhookUrl?.trim() && isSafeDiscordWebhook(input.discordWebhookUrl)
        ? { discordWebhookUrl: sealSecret(input.discordWebhookUrl.trim(), this.encKey) }
        : existing?.discordWebhookUrl
          ? { discordWebhookUrl: existing.discordWebhookUrl }
          : {}),
      ...(input.webhookSecret?.trim()
        ? { webhookSecret: sealSecret(input.webhookSecret.trim(), this.encKey) }
        : existing?.webhookSecret
          ? { webhookSecret: existing.webhookSecret }
          : input.platform === "telegram" || input.platform === "zalo"
            ? { webhookSecret: sealSecret(randomBytes(18).toString("hex"), this.encKey) }
            : {}),
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdBy: existing?.createdBy ?? actor,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.state.channels[cfg.id] = cfg;
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.omnichannel_configured", {
      channelId: cfg.id,
      platform: cfg.platform,
      groupId: cfg.groupId,
      scopeZone: cfg.scopeZone,
      maxChannelTier: cfg.maxChannelTier,
      allowExternalGuests: cfg.allowExternalGuests,
    });
    return this.getStateMasked().channels[cfg.id]!;
  }

  public issueBindingOtp(
    employeeEmail: string,
    platform: ChannelPlatform,
    actor = "employee",
  ): BindingOtpChallenge {
    if (!VALID_PLATFORMS.includes(platform)) throw new Error("Invalid platform");
    const email = employeeEmail.trim().toLowerCase();
    if (!email.includes("@")) throw new Error("Valid employeeEmail is required");
    const now = Date.now();
    // Purge expired OTPs
    for (const [k, v] of Object.entries(this.state.otps)) {
      if (v.expiresAt < now) delete this.state.otps[k];
    }
    const code = String(randomInt(100000, 999999));
    const challenge: BindingOtpChallenge = {
      code,
      employeeEmail: email,
      platform,
      expiresAt: now + 10 * 60_000,
      createdBy: actor,
    };
    this.state.otps[code] = challenge;
    this.state.updatedAt = now;
    this.saveToDisk();
    return structuredClone(challenge);
  }

  public verifyBindingOtp(
    code: string,
    externalUserId: string,
    externalDisplayName?: string,
  ): VerifiedIdentityBinding | null {
    const cleanCode = code.trim();
    const challenge = this.state.otps[cleanCode];
    const now = Date.now();
    if (!challenge || challenge.expiresAt < now) {
      if (challenge) {
        delete this.state.otps[cleanCode];
        this.saveToDisk();
      }
      // Increment failed attempt counter on all active OTPs to thwart brute-force guessing
      for (const [k, v] of Object.entries(this.state.otps)) {
        v.failedAttempts = (v.failedAttempts ?? 0) + 1;
        if (v.failedAttempts >= 5) delete this.state.otps[k];
      }
      this.saveToDisk();
      return null;
    }
    const extId = externalUserId.trim();
    if (!extId) return null;
    const key = bindingKey(challenge.platform, extId);
    const binding: VerifiedIdentityBinding = {
      id: makeId("bind"),
      employeeEmail: challenge.employeeEmail,
      platform: challenge.platform,
      externalUserId: extId,
      externalDisplayName: (externalDisplayName ?? extId).trim().slice(0, 120),
      status: "active",
      verifiedAt: now,
    };
    this.state.bindings[key] = binding;
    delete this.state.otps[cleanCode];
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", binding.employeeEmail, "enterprise.channel_identity_bound", {
      platform: binding.platform,
      externalUserId: binding.externalUserId,
    });
    return structuredClone(binding);
  }

  public revokeBindingsForEmployee(employeeEmail: string, actor = "admin"): number {
    const email = employeeEmail.trim().toLowerCase();
    const now = Date.now();
    let count = 0;
    for (const b of Object.values(this.state.bindings)) {
      if (b.employeeEmail.toLowerCase() === email && b.status === "active") {
        b.status = "revoked";
        b.revokedAt = now;
        count += 1;
      }
    }
    if (count > 0) {
      this.state.updatedAt = now;
      this.saveToDisk();
      getWorkspaceAuditLedger().append("default", actor, "enterprise.channel_binding_revoked", {
        employeeEmail: email,
        revokedCount: count,
      });
    }
    return count;
  }

  /**
   * Evaluates an inbound message from Zalo / Telegram / WhatsApp / Discord:
   * - Supports `/bind <OTP>` directly in chat
   * - Computes EffectiveScope = UserScope ∩ BotScope ∩ ChannelScope
   * - Blocks offboarded employees & enforces Confused-Deputy lockdown for external guests
   * - Runs Inbound DLP + Outbound Censorship + records bidirectional sync event
   */

  public approvePairingRequest(
    requestId: string,
    decision: "approved" | "rejected",
    actor = "admin",
  ): OmnichannelPairingRequest | null {
    const req = (this.state.pairingRequests ??= {})[requestId];
    if (!req) return null;
    const now = Date.now();
    req.status = decision;
    req.resolvedBy = actor;
    req.resolvedAt = now;
    const cKey = bindingKey(req.platform, req.externalUserId);
    const prevContact = (this.state.channelContacts ??= {})[cKey];
    const prevApprovedGroups = prevContact?.approvedGroupIds ?? [];
    const nextApprovedGroups =
      decision === "approved"
        ? Array.from(new Set([...prevApprovedGroups, req.groupId]))
        : prevApprovedGroups.filter((g) => g !== req.groupId);
    (this.state.channelContacts ??= {})[cKey] = {
      key: cKey,
      platform: req.platform,
      externalUserId: req.externalUserId,
      displayName: req.displayName,
      role: decision === "approved" ? "approved" : "blocked",
      lastGroupId: req.groupId,
      approvedGroupIds: nextApprovedGroups,
      updatedAt: now,
    };
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, `enterprise.omnichannel_pairing_${decision}`, {
      requestId,
      platform: req.platform,
      externalUserId: req.externalUserId,
    });
    return structuredClone(req);
  }

  public blockChannelContact(
    platform: ChannelPlatform,
    externalUserId: string,
    displayName = "",
    blocked = true,
    actor = "admin",
  ): OmnichannelContactRecord {
    const now = Date.now();
    const cKey = bindingKey(platform, externalUserId);
    const prev = (this.state.channelContacts ??= {})[cKey];
    const rec: OmnichannelContactRecord = {
      key: cKey,
      platform,
      externalUserId: externalUserId.trim(),
      displayName: displayName.trim() || prev?.displayName || externalUserId.trim(),
      role: blocked ? "blocked" : "approved",
      lastGroupId: prev?.lastGroupId,
      updatedAt: now,
    };
    (this.state.channelContacts ??= {})[cKey] = rec;
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, blocked ? "enterprise.omnichannel_contact_blocked" : "enterprise.omnichannel_contact_unblocked", {
      platform,
      externalUserId: rec.externalUserId,
    });
    return structuredClone(rec);
  }

  public findChannelConfig(platform: ChannelPlatform, groupId: string, topicId?: string): OmnichannelGroupConfig | undefined {
    const cleanGroup = groupId.trim();
    const cleanTopic = topicId?.trim();
    return (
      (cleanTopic
        ? Object.values(this.state.channels).find(
            (c) => c.platform === platform && c.groupId === cleanGroup && c.topicId === cleanTopic && c.enabled,
          )
        : undefined) ??
      Object.values(this.state.channels).find(
        (c) => c.platform === platform && c.groupId === cleanGroup && !c.topicId && c.enabled,
      )
    );
  }

  public getSessionEpoch(platform: ChannelPlatform, groupId: string, topicId?: string): number {
    const key = `${platform}:${groupId.trim()}${topicId?.trim() ? ":" + topicId.trim() : ""}`;
    return (this.state.sessionEpochs ?? {})[key] ?? 0;
  }

  public resetChannelSession(platform: ChannelPlatform, groupId: string, topicId?: string, actor = "admin"): number {
    const key = `${platform}:${groupId.trim()}${topicId ? ":" + topicId.trim() : ""}`;
    const nextEpoch = ((this.state.sessionEpochs ??= {})[key] ?? 0) + 1;
    (this.state.sessionEpochs ??= {})[key] = nextEpoch;
    this.state.syncEvents = this.state.syncEvents.filter((e) => !(e.platform === platform && e.groupId === groupId.trim()));
    this.state.updatedAt = Date.now();
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.omnichannel_session_reset", {
      sessionKey: key,
      epoch: nextEpoch,
    });
    return nextEpoch;
  }

  public processInboundMessage(input: {
    platform: ChannelPlatform;
    channelGroupId: string;
    topicId?: string;
    isReplyToBot?: boolean;
    externalUserId: string;
    externalDisplayName?: string;
    messageText: string;
    botMaxTier?: DataClassificationTier;
    replyToExternalId?: string;
    simulatedReply?: string;
  }): {
    allowed: boolean;
    reason: string;
    effectiveTier: DataClassificationTier;
    isGuestMode: boolean;
    senderEmail?: string;
    sanitizedInboundText: string;
    outboundReply: string;
    syncEvent?: OmnichannelSyncEvent;
  } {
    const rawText = input.messageText.trim();
    const cleanTopic = input.topicId?.trim();
    const channel = this.findChannelConfig(input.platform, input.channelGroupId, cleanTopic);
    if (!channel) {
      return {
        allowed: false,
        reason: "channel_not_configured",
        effectiveTier: "public",
        isGuestMode: true,
        sanitizedInboundText: "",
        outboundReply: "",
      };
    }

    // Handle `/bind <6-digit-OTP>` directly inside Telegram / Zalo / WhatsApp / Discord
    const bindMatch = rawText.match(/^\/bind\s+(\d{6})$/i);
    if (bindMatch) {
      const bound = this.verifyBindingOtp(bindMatch[1]!, input.externalUserId, input.externalDisplayName);
      const reply = bound
        ? `✅ Đã xác thực định danh ${bound.employeeEmail} trên ${input.platform.toUpperCase()}!`
        : "❌ Mã OTP không hợp lệ hoặc đã hết hạn. Vui lòng tạo mã mới trên Dashboard rai2.si.";
      return {
        allowed: Boolean(bound),
        reason: bound ? "identity_bound" : "invalid_otp",
        effectiveTier: "public",
        isGuestMode: !bound,
        senderEmail: bound?.employeeEmail,
        sanitizedInboundText: rawText,
        outboundReply: reply,
      };
    }

    this.state.pairingRequests ??= {};
    this.state.channelContacts ??= {};
    this.state.sessionEpochs ??= {};
    const cKey = bindingKey(input.platform, input.externalUserId);
    const contactRec = (this.state.channelContacts ??= {})[cKey];
    if (contactRec?.role === "blocked") {
      return {
        allowed: false,
        reason: "contact_blocked",
        effectiveTier: "public",
        isGuestMode: true,
        sanitizedInboundText: "",
        outboundReply: "",
      };
    }

    if (channel.replyMode === "mention_only" && !input.isReplyToBot) {
      const mentions = (channel.botMentions && channel.botMentions.length > 0) ? channel.botMentions : [`@${channel.botName}`];
      const mentioned = mentions.some((m) => {
        const clean = m.trim();
        if (!clean) return false;
        const esc = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|[\\s,:(])${esc}(?:$|[\\s,:)!?.])`, "i").test(rawText);
      });
      if (!mentioned) {
        return {
          allowed: false,
          reason: "mention_required",
          effectiveTier: "public",
          isGuestMode: true,
          sanitizedInboundText: "",
          outboundReply: "",
        };
      }
    }

    const gov = getEnterpriseGovernanceStore().getState();
    const bKey = bindingKey(input.platform, input.externalUserId);
    const binding = this.state.bindings[bKey];
    const emp = binding && binding.status === "active" ? gov.employees[binding.employeeEmail] : undefined;

    if (binding && binding.status === "revoked") {
      getWorkspaceAuditLedger().append("default", binding.employeeEmail, "enterprise.omnichannel_revoked_blocked", {
        platform: input.platform,
        groupId: channel.groupId,
      });
      return {
        allowed: false,
        reason: "binding_revoked",
        effectiveTier: "public",
        isGuestMode: false,
        senderEmail: binding.employeeEmail,
        sanitizedInboundText: "",
        outboundReply: "",
      };
    }

    if (emp && emp.status === "offboarded") {
      getWorkspaceAuditLedger().append("default", emp.email, "enterprise.omnichannel_offboarded_blocked", {
        platform: input.platform,
        groupId: channel.groupId,
      });
      return {
        allowed: false,
        reason: "employee_offboarded",
        effectiveTier: "public",
        isGuestMode: false,
        senderEmail: emp.email,
        sanitizedInboundText: "",
        outboundReply: "",
      };
    }

    const inj = scanPromptInjection(rawText, {
      mode: !emp ? "block" : "warn",
      isExternalGuest: !emp,
      auditActor: emp?.email || input.externalUserId,
    });
    if (inj.blocked) {
      return {
        allowed: false,
        reason: "prompt_injection_blocked",
        effectiveTier: "public",
        isGuestMode: true,
        sanitizedInboundText: "",
        outboundReply: "⚠️ Tin nhắn chứa mẫu lệnh không hợp lệ nên đã bị hệ thống bảo mật chặn.",
      };
    }

    const isGuestMode = !emp;
    const isApprovedPairingContact =
      channel.pairingMode === "admin_approve" &&
      contactRec?.role === "approved" &&
      (contactRec.approvedGroupIds ? contactRec.approvedGroupIds.includes(channel.groupId) : contactRec.lastGroupId === channel.groupId);
    if (isGuestMode && !channel.allowExternalGuests && !isApprovedPairingContact) {
      if (channel.pairingMode === "admin_approve") {
        const nowTs = Date.now();
        const existingReq = Object.values(this.state.pairingRequests).find(
          (r) => r.platform === input.platform && r.externalUserId === input.externalUserId && r.status === "pending",
        );
        if (!existingReq) {
          const allReqs = Object.values(this.state.pairingRequests);
          const pendingCount = allReqs.filter((r) => r.status === "pending").length;
          if (pendingCount >= 200) {
            return {
              allowed: false,
              reason: "pairing_queue_full",
              effectiveTier: "public",
              isGuestMode: true,
              sanitizedInboundText: "",
              outboundReply: "⏳ Hàng đợi phê duyệt đang đầy, vui lòng liên hệ Quản trị viên.",
            };
          }
          // Prune oldest resolved requests if total exceeds 400
          if (allReqs.length > 400) {
            allReqs
              .filter((r) => r.status !== "pending")
              .sort((a, b) => a.createdAt - b.createdAt)
              .slice(0, allReqs.length - 300)
              .forEach((r) => {
                delete this.state.pairingRequests![r.id];
              });
          }
          const reqId = makeId("pair");
          (this.state.pairingRequests ??= {})[reqId] = {
            id: reqId,
            platform: input.platform,
            groupId: channel.groupId,
            ...(cleanTopic ? { topicId: cleanTopic } : {}),
            externalUserId: input.externalUserId,
            displayName: input.externalDisplayName?.trim() || input.externalUserId,
            firstMessage: rawText.slice(0, 300),
            status: "pending",
            createdAt: nowTs,
          };
          const contacts = (this.state.channelContacts ??= {});
          const contactList = Object.values(contacts);
          if (contactList.length >= 2000) {
            contactList
              .filter((c) => c.role === "pending")
              .sort((a, b) => a.updatedAt - b.updatedAt)
              .slice(0, 200)
              .forEach((c) => {
                delete contacts[c.key];
              });
          }
          contacts[cKey] = {
            key: cKey,
            platform: input.platform,
            externalUserId: input.externalUserId,
            displayName: input.externalDisplayName?.trim() || contactRec?.displayName || input.externalUserId,
            role: "pending",
            lastGroupId: channel.groupId,
            updatedAt: nowTs,
          };
          this.saveToDisk();
        }
        return {
          allowed: false,
          reason: "pairing_pending",
          effectiveTier: "public",
          isGuestMode: true,
          sanitizedInboundText: "",
          outboundReply: "⏳ Tài khoản của bạn đang chờ Quản trị viên phê duyệt để trò chuyện với Trợ lý AI.",
        };
      }
      getWorkspaceAuditLedger().append("default", input.externalUserId, "enterprise.omnichannel_guest_blocked", {
        platform: input.platform,
        groupId: channel.groupId,
      });
      return {
        allowed: false,
        reason: "unverified_guest_blocked",
        effectiveTier: "public",
        isGuestMode: true,
        sanitizedInboundText: "",
        outboundReply: "",
      };
    }

    (this.state.channelContacts ??= {})[cKey] = {
      key: cKey,
      platform: input.platform,
      externalUserId: input.externalUserId,
      displayName: input.externalDisplayName?.trim() || emp?.name || contactRec?.displayName || input.externalUserId,
      role: emp ? "internal" : isApprovedPairingContact ? "approved" : "pending",
      lastGroupId: channel.groupId,
      updatedAt: Date.now(),
    };

    if (
      emp &&
      emp.role !== "owner" &&
      emp.role !== "admin" &&
      channel.scopeZone !== "all" &&
      !matchesZone(channel.scopeZone, emp.zone)
    ) {
      return {
        allowed: false,
        reason: `cross_zone_denied:${emp.zone}_ne_${channel.scopeZone}`,
        effectiveTier: "public",
        isGuestMode: false,
        senderEmail: emp.email,
        sanitizedInboundText: "",
        outboundReply: "",
      };
    }

    const botTier = input.botMaxTier ?? "zone";
    const effectiveTier: DataClassificationTier =
      isGuestMode || channel.allowExternalGuests
        ? "public"
        : minTier(emp.maxDataTier, botTier, channel.maxChannelTier);

    const actor = emp?.email ?? `guest:${input.platform}:${input.externalUserId}`;
    const inboundDlp = scanAndRedactText(rawText, {
      dlpEnabled: gov.constitution.dlpEnabled,
      censorshipEnabled: false,
      blockOnForbiddenTopic: false,
      auditActor: actor,
      auditAction: "enterprise.omnichannel_inbound_dlp",
    });

    const draftReply =
      input.simulatedReply?.trim() ||
      `[${channel.botName} · ${effectiveTier.toUpperCase()}${isGuestMode ? " · GUEST LOCKDOWN" : ""}] Đã tiếp nhận từ ${emp ? emp.name : input.externalDisplayName || input.externalUserId}: "${inboundDlp.sanitizedText.slice(0, 140)}"`;

    const outboundDlp = scanAndRedactText(draftReply, {
      dlpEnabled: gov.constitution.dlpEnabled,
      censorshipEnabled: gov.constitution.censorshipEnabled,
      forbiddenTopics: gov.constitution.forbiddenTopics,
      blockOnForbiddenTopic: false,
      auditActor: channel.botName,
      auditAction: "enterprise.omnichannel_outbound_dlp",
    });

    if (!isGuestMode && emp && !channel.allowExternalGuests) {
      try {
        autoProposeDecisionFromBotReply(inboundDlp.sanitizedText, channel.scopeZone, emp.email, `omni:${channel.platform}:${channel.groupId}`);
        autoProposeKnowledgeFromBotReply(inboundDlp.sanitizedText, channel.scopeZone, emp.email, `omni:${channel.platform}:${channel.groupId}`);
        const taskAssignMatch = inboundDlp.sanitizedText.match(/(?:@\S+\s+)?giao\s+việc\s*[:=]?\s*(.{5,160})/i);
        if (taskAssignMatch?.[1]) {
          getEnterpriseTeamOrchestrator().createTask(
            {
              title: taskAssignMatch[1].trim(),
              zone: channel.scopeZone,
              assignedBotId: channel.botId,
              assignedBotName: channel.botName,
            },
            emp.email,
          );
        }
      } catch {}
    }

    const event: OmnichannelSyncEvent = {
      id: makeId("omni"),
      platform: input.platform,
      channelConfigId: channel.id,
      groupId: channel.groupId,
      scopeZone: channel.scopeZone,
      senderExternalId: input.externalUserId,
      ...(emp ? { senderEmail: emp.email } : {}),
      isGuestMode,
      effectiveTier,
      inboundText: inboundDlp.sanitizedText.slice(0, 1500),
      outboundReply: outboundDlp.sanitizedText.slice(0, 2000),
      ...(input.replyToExternalId ? { replyToExternalId: input.replyToExternalId } : {}),
      blocked: false,
      createdAt: Date.now(),
    };
    this.state.syncEvents.unshift(event);
    if (this.state.syncEvents.length > 200) {
      this.state.syncEvents = this.state.syncEvents.slice(0, 200);
    }
    this.state.updatedAt = Date.now();
    this.saveToDisk();

    return {
      allowed: true,
      reason: isGuestMode ? "guest_public_lockdown" : "authorized",
      effectiveTier,
      isGuestMode,
      senderEmail: emp?.email,
      sanitizedInboundText: inboundDlp.sanitizedText,
      outboundReply: outboundDlp.sanitizedText,
      syncEvent: structuredClone(event),
    };
  }
}

let globalOmnichannelGateway: EnterpriseOmnichannelGateway | null = null;
export function getEnterpriseOmnichannelGateway(): EnterpriseOmnichannelGateway {
  if (!globalOmnichannelGateway) {
    globalOmnichannelGateway = new EnterpriseOmnichannelGateway();
  }
  return globalOmnichannelGateway;
}

export function resetEnterpriseOmnichannelGatewayForTest(): void {
  globalOmnichannelGateway = null;
}
