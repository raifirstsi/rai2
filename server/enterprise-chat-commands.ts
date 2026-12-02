import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";
import {
  getEnterpriseGovernanceStore,
  ROLE_DEFAULT_MAX_TIER,
  type EmployeeRole,
} from "./enterprise-governance.ts";
import { getEnterpriseOmnichannelGateway, type ChannelPlatform } from "./enterprise-omnichannel.ts";
import { getEnterpriseTeamOrchestrator, type WorkPriority } from "./enterprise-team.ts";
import { getEnterpriseBrainStore } from "./enterprise-brain.ts";
import { getEnterpriseMemoryIndex } from "./enterprise-memory-index.ts";
import { getEnterpriseStateStore } from "./enterprise-state.ts";
import { getBusinessPulseEngine } from "./business-pulse.ts";
import {
  applyIndustryBlueprint,
  normalizeZoneName,
  resolveBlueprintByText,
  type ApplyBlueprintOptions,
  type BlueprintId,
} from "./enterprise-blueprints.ts";

export type CommandChannel = "web" | "zalo_personal" | "zalo_group" | "telegram_group";

export interface ChatCommandActor {
  channel: CommandChannel;
  /** Web Admin scope verified by server auth middleware — NEVER derived from client body */
  isWebAdmin?: boolean;
  email?: string;
  /** Verified platform UID from Zalo Gateway or Telegram Webhook */
  externalUserId?: string;
  displayName?: string;
  /** Group ID when invoked inside a Zalo or Telegram group */
  groupId?: string;
  groupName?: string;
  workspaceId?: string;
}

export interface CeoOtpChallenge {
  code: string;
  channel: "zalo" | "telegram";
  createdByEmail: string;
  createdAt: number;
  expiresAt: number;
}

export interface CeoOwnerState {
  ceoEmail?: string;
  ceoName?: string;
  ceoZaloUid?: string;
  ceoZaloPhone?: string;
  ceoTelegramUid?: string;
  updatedAt: number;
  pendingOtps: CeoOtpChallenge[];
}

export type PendingActionKind =
  | "bind_group"
  | "unbind_group"
  | "provision_employee"
  | "offboard_employee"
  | "update_dlp"
  | "create_task"
  | "create_reminder"
  | "review_decision"
  | "approve_margin"
  | "apply_blueprint";

export interface PendingChatAction {
  id: string;
  kind: PendingActionKind;
  actorKey: string;
  actorLabel: string;
  channel: CommandChannel;
  groupId?: string;
  title: string;
  summaryLines: string[];
  payload: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "confirmed" | "cancelled" | "expired";
}

export interface EnterpriseCommandCallbacks {
  provisionPersonalBot?: (opts: {
    email: string;
    name: string;
    zone?: string;
    botName: string;
    namespace: string;
  }) => { id: string; name: string } | null;
  offboardPersonalBot?: (botId: string) => void;
  defaultBot?: () => { id: string; name: string } | null;
}

export interface ChatCommandHandleResult {
  handled: boolean;
  reply?: string;
  pendingAction?: PendingChatAction;
  executedAction?: PendingChatAction;
  blockedReason?: string;
  data?: Record<string, unknown>;
}

const CONFIRM_TTL_MS = 5 * 60_000; // 5 minutes
const OTP_TTL_MS = 10 * 60_000; // 10 minutes
const OTP_MAX_ATTEMPTS = 5;
const OTP_WINDOW_MS = 10 * 60_000;

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizePhone(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const digits = raw.replace(/\D/g, "");
  if (!digits) return undefined;
  if (digits.startsWith("0") && digits.length === 10) return "84" + digits.slice(1);
  return digits;
}

export function buildActorKey(actor: ChatCommandActor): string {
  if (actor.channel === "web") {
    return `web:${(actor.email || "admin").trim().toLowerCase()}`;
  }
  if (actor.channel === "zalo_personal" || actor.channel === "zalo_group") {
    return `zalo:${(actor.externalUserId || "unknown").trim()}`;
  }
  return `telegram:${(actor.externalUserId || "unknown").trim()}`;
}

export class EnterpriseChatCommandEngine {
  private readonly ownerFile: string;
  private readonly pendingFile: string;
  private ownerState: CeoOwnerState;
  private pendingActions: Map<string, PendingChatAction> = new Map();
  private otpAttempts: Map<string, { count: number; resetAt: number }> = new Map();

  constructor(dataDir = process.env.RAI2_DATA_DIR || process.env.OMB_DATA_DIR || process.env.DATA_DIR || join(homedir(), ".openmausbot")) {
    mkdirSync(dataDir, { recursive: true });
    this.ownerFile = join(dataDir, "enterprise-ceo-owner.json");
    this.pendingFile = join(dataDir, "enterprise-pending-actions.json");
    this.ownerState = this.loadOwner();
    this.loadPending();
  }

  private loadOwner(): CeoOwnerState {
    try {
      if (existsSync(this.ownerFile)) {
        const parsed = JSON.parse(readFileSync(this.ownerFile, "utf8")) as Partial<CeoOwnerState>;
        return {
          ceoEmail: parsed.ceoEmail,
          ceoName: parsed.ceoName,
          ceoZaloUid: parsed.ceoZaloUid,
          ceoZaloPhone: parsed.ceoZaloPhone,
          ceoTelegramUid: parsed.ceoTelegramUid,
          updatedAt: parsed.updatedAt ?? 0,
          pendingOtps: Array.isArray(parsed.pendingOtps) ? parsed.pendingOtps : [],
        };
      }
    } catch {
      // default empty
    }
    return { updatedAt: 0, pendingOtps: [] };
  }

  private saveOwner(): void {
    const tmp = `${this.ownerFile}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.ownerState, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.ownerFile);
  }

  private loadPending(): void {
    try {
      if (existsSync(this.pendingFile)) {
        const parsed = JSON.parse(readFileSync(this.pendingFile, "utf8")) as PendingChatAction[];
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item?.id) this.pendingActions.set(item.id, item);
          }
        }
      }
    } catch {
      // ignore corrupted pending file
    }
  }

  private savePending(): void {
    const now = Date.now();
    for (const [id, act] of this.pendingActions.entries()) {
      if (act.status === "pending" && act.expiresAt < now) {
        act.status = "expired";
      }
      if (now - act.createdAt > 24 * 3600_000) {
        this.pendingActions.delete(id);
      }
    }
    const tmp = `${this.pendingFile}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(Array.from(this.pendingActions.values()), null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, this.pendingFile);
  }

  public getCeoOwnerPublic(): Omit<CeoOwnerState, "pendingOtps"> & {
    hasZaloBound: boolean;
    hasTelegramBound: boolean;
    activeOtpCount: number;
  } {
    const now = Date.now();
    const activeOtps = this.ownerState.pendingOtps.filter((o) => o.expiresAt > now);
    return {
      ceoEmail: this.ownerState.ceoEmail,
      ceoName: this.ownerState.ceoName,
      ceoZaloUid: this.ownerState.ceoZaloUid,
      ceoZaloPhone: this.ownerState.ceoZaloPhone,
      ceoTelegramUid: this.ownerState.ceoTelegramUid,
      updatedAt: this.ownerState.updatedAt,
      hasZaloBound: Boolean(this.ownerState.ceoZaloUid),
      hasTelegramBound: Boolean(this.ownerState.ceoTelegramUid),
      activeOtpCount: activeOtps.length,
    };
  }

  public updateCeoOwner(
    patch: {
      ceoEmail?: string;
      ceoName?: string;
      ceoZaloUid?: string | null;
      ceoZaloPhone?: string | null;
      ceoTelegramUid?: string | null;
    },
    actor = "admin",
  ): CeoOwnerState {
    if (patch.ceoEmail !== undefined) this.ownerState.ceoEmail = patch.ceoEmail.trim().toLowerCase() || undefined;
    if (patch.ceoName !== undefined) this.ownerState.ceoName = patch.ceoName.trim().slice(0, 80) || undefined;
    if (patch.ceoZaloUid !== undefined) this.ownerState.ceoZaloUid = patch.ceoZaloUid?.trim() || undefined;
    if (patch.ceoZaloPhone !== undefined) this.ownerState.ceoZaloPhone = normalizePhone(patch.ceoZaloPhone ?? undefined);
    if (patch.ceoTelegramUid !== undefined) this.ownerState.ceoTelegramUid = patch.ceoTelegramUid?.trim() || undefined;
    this.ownerState.updatedAt = Date.now();
    this.saveOwner();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.ceo_owner_updated", {
      hasZaloUid: Boolean(this.ownerState.ceoZaloUid),
      hasTelegramUid: Boolean(this.ownerState.ceoTelegramUid),
    });
    return this.ownerState;
  }

  public issueCeoOtp(channel: "zalo" | "telegram", createdByEmail: string): CeoOtpChallenge {
    const now = Date.now();
    this.ownerState.pendingOtps = this.ownerState.pendingOtps
      .filter((o) => o.expiresAt > now)
      .slice(-4);
    const code = `CEO-${randomInt(100_000, 999_999)}`;
    const challenge: CeoOtpChallenge = {
      code,
      channel,
      createdByEmail: createdByEmail.trim().toLowerCase() || "admin",
      createdAt: now,
      expiresAt: now + OTP_TTL_MS,
    };
    this.ownerState.pendingOtps.push(challenge);
    this.ownerState.updatedAt = now;
    this.saveOwner();
    getWorkspaceAuditLedger().append("default", challenge.createdByEmail, "enterprise.ceo_otp_issued", {
      channel,
      expiresAt: challenge.expiresAt,
    });
    return challenge;
  }

  public verifyCeoOtp(
    channel: "zalo" | "telegram",
    externalUserId: string,
    rawCode: string,
    displayName?: string,
  ): { ok: boolean; error?: string } {
    const uid = externalUserId.trim();
    const code = rawCode.trim().toUpperCase();
    if (!uid || !code) return { ok: false, error: "missing_code" };

    const now = Date.now();
    const attemptKey = `${channel}:${uid}`;
    const entry = this.otpAttempts.get(attemptKey);
    if (entry && entry.resetAt > now && entry.count >= OTP_MAX_ATTEMPTS) {
      getWorkspaceAuditLedger().append("default", attemptKey, "enterprise.ceo_otp_rate_limited", { channel });
      return { ok: false, error: "rate_limited" };
    }

    const idx = this.ownerState.pendingOtps.findIndex(
      (o) => o.channel === channel && o.expiresAt > now && safeEqual(o.code, code),
    );
    if (idx < 0) {
      const nextCount = entry && entry.resetAt > now ? entry.count + 1 : 1;
      this.otpAttempts.set(attemptKey, { count: nextCount, resetAt: now + OTP_WINDOW_MS });
      getWorkspaceAuditLedger().append("default", attemptKey, "enterprise.ceo_otp_failed", { channel });
      return { ok: false, error: "invalid_or_expired_otp" };
    }

    const matched = this.ownerState.pendingOtps.splice(idx, 1)[0]!;
    this.otpAttempts.delete(attemptKey);
    if (channel === "zalo") {
      this.ownerState.ceoZaloUid = uid;
    } else {
      this.ownerState.ceoTelegramUid = uid;
    }
    if (!this.ownerState.ceoEmail && matched.createdByEmail.includes("@")) {
      this.ownerState.ceoEmail = matched.createdByEmail;
    }
    if (!this.ownerState.ceoName && displayName?.trim()) {
      this.ownerState.ceoName = displayName.trim().slice(0, 80);
    }
    this.ownerState.updatedAt = now;
    this.saveOwner();

    getWorkspaceAuditLedger().append("default", attemptKey, "enterprise.ceo_identity_bound", {
      channel,
      externalUserId: uid,
      issuedBy: matched.createdByEmail,
    });
    return { ok: true };
  }

  public isVerifiedCeo(actor: ChatCommandActor): boolean {
    if (actor.channel === "web") {
      return actor.isWebAdmin === true;
    }
    const uid = (actor.externalUserId || "").trim();
    if (!uid) return false;
    if (actor.channel === "zalo_personal" || actor.channel === "zalo_group") {
      return Boolean(this.ownerState.ceoZaloUid && safeEqual(this.ownerState.ceoZaloUid, uid));
    }
    if (actor.channel === "telegram_group") {
      return Boolean(this.ownerState.ceoTelegramUid && safeEqual(this.ownerState.ceoTelegramUid, uid));
    }
    return false;
  }

  public listPendingActions(actor: ChatCommandActor): PendingChatAction[] {
    if (!this.isVerifiedCeo(actor)) return [];
    const now = Date.now();
    const actorKey = buildActorKey(actor);
    const out: PendingChatAction[] = [];
    for (const act of this.pendingActions.values()) {
      if (act.status === "pending" && act.expiresAt <= now) {
        act.status = "expired";
      }
      if (act.status === "pending" && (actor.channel === "web" || act.actorKey === actorKey)) {
        out.push(act);
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  public createPendingAction(
    actor: ChatCommandActor,
    input: {
      kind: PendingActionKind;
      title: string;
      summaryLines: string[];
      payload: Record<string, unknown>;
    },
  ): PendingChatAction {
    const now = Date.now();
    const actorKey = buildActorKey(actor);
    const action: PendingChatAction = {
      id: `act-${randomBytes(5).toString("hex")}`,
      kind: input.kind,
      actorKey,
      actorLabel: actor.displayName || actor.email || actor.externalUserId || "CEO",
      channel: actor.channel,
      groupId: actor.groupId,
      title: input.title,
      summaryLines: input.summaryLines,
      payload: input.payload,
      createdAt: now,
      expiresAt: now + CONFIRM_TTL_MS,
      status: "pending",
    };
    this.pendingActions.set(action.id, action);
    this.savePending();
    getWorkspaceAuditLedger().append("default", actorKey, "enterprise.chat_command_prepared", {
      actionId: action.id,
      kind: action.kind,
      channel: action.channel,
      groupId: action.groupId || null,
    });
    return action;
  }

  public cancelPendingAction(actionId: string, actor: ChatCommandActor): ChatCommandHandleResult {
    if (!this.isVerifiedCeo(actor)) {
      return { handled: true, blockedReason: "ceo_required", reply: "⛔ Chỉ tài khoản CEO mới có quyền hủy thao tác này." };
    }
    const act = this.pendingActions.get(actionId);
    if (!act) return { handled: true, blockedReason: "not_found", reply: "Không tìm thấy lệnh chờ xác nhận." };
    const actorKey = buildActorKey(actor);
    if (actor.channel !== "web" && act.actorKey !== actorKey) {
      return { handled: true, blockedReason: "actor_mismatch", reply: "⛔ Chỉ chính người tạo lệnh mới được hủy." };
    }
    if (act.status !== "pending") {
      return { handled: true, reply: `Lệnh "${act.title}" đã ở trạng thái ${act.status}.` };
    }
    act.status = "cancelled";
    this.savePending();
    getWorkspaceAuditLedger().append("default", actorKey, "enterprise.chat_command_cancelled", {
      actionId: act.id,
      kind: act.kind,
    });
    return { handled: true, executedAction: act, reply: `❌ Đã hủy lệnh: ${act.title}.` };
  }

  public confirmPendingAction(
    actionId: string,
    actor: ChatCommandActor,
    callbacks: EnterpriseCommandCallbacks = {},
  ): ChatCommandHandleResult {
    if (!this.isVerifiedCeo(actor)) {
      getWorkspaceAuditLedger().append("default", buildActorKey(actor), "enterprise.unauthorized_confirm_attempt", {
        actionId,
        channel: actor.channel,
      });
      return {
        handled: true,
        blockedReason: "ceo_required",
        reply: "⛔ Chỉ tài khoản CEO chính chủ mới có quyền xác nhận thực thi lệnh quản trị.",
      };
    }
    const act = this.pendingActions.get(actionId);
    if (!act) {
      return { handled: true, blockedReason: "not_found", reply: "Không tìm thấy lệnh chờ xác nhận này." };
    }
    const actorKey = buildActorKey(actor);
    if (actor.channel !== "web" && act.actorKey !== actorKey) {
      return {
        handled: true,
        blockedReason: "actor_mismatch",
        reply: "⛔ Lệnh này được khởi tạo từ tài khoản khác, bạn không thể xác nhận hộ.",
      };
    }
    if (act.status !== "pending") {
      return { handled: true, blockedReason: "already_processed", reply: `Lệnh "${act.title}" đã được xử lý (${act.status}).` };
    }
    if (Date.now() > act.expiresAt) {
      act.status = "expired";
      this.savePending();
      return {
        handled: true,
        blockedReason: "expired",
        reply: `⏱️ Lệnh "${act.title}" đã hết hạn (quá 5 phút). Vui lòng ra lệnh lại để tạo xác nhận mới.`,
      };
    }

    // Atomic single-use transition BEFORE executing side effects (prevents replay)
    act.status = "confirmed";
    this.savePending();

    try {
      const resultText = this.executeConfirmedPayload(act, actor, callbacks);
      getWorkspaceAuditLedger().append("default", actorKey, "enterprise.chat_command_executed", {
        actionId: act.id,
        kind: act.kind,
        channel: actor.channel,
      });
      return { handled: true, executedAction: act, reply: resultText };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      getWorkspaceAuditLedger().append("default", actorKey, "enterprise.chat_command_failed", {
        actionId: act.id,
        kind: act.kind,
        error: msg,
      });
      return { handled: true, executedAction: act, reply: `⚠️ Thực thi lệnh "${act.title}" gặp lỗi: ${msg}` };
    }
  }

  private executeConfirmedPayload(
    act: PendingChatAction,
    actor: ChatCommandActor,
    callbacks: EnterpriseCommandCallbacks,
  ): string {
    const actorLabel = actor.email || actor.externalUserId || "ceo";
    const p = act.payload;

    switch (act.kind) {
      case "bind_group": {
        const platform = (p.platform as ChannelPlatform) || "zalo";
        const groupId = String(p.groupId || "");
        const zone = normalizeZoneName(String(p.zone || "sales"));
        const groupName = String(p.groupName || `Nhóm ${zone.toUpperCase()} (${groupId.slice(-6)})`);
        const defaultBot = callbacks.defaultBot?.();
        const gw = getEnterpriseOmnichannelGateway();
        const channel = gw.upsertChannel(
          {
            platform,
            name: groupName,
            groupId,
            botId: String(p.botId || defaultBot?.id || `dept-${zone}`),
            botName: String(p.botName || defaultBot?.name || `Trợ lý ${zone.toUpperCase()}`),
            scopeZone: zone,
            maxChannelTier: zone === "finance" ? "confidential" : "zone",
            allowExternalGuests: false,
            replyMode: "mention_only",
            botMentions: ["@RAI2", "@rai2", "@Bot", "@TroLy"],
            pairingMode: "admin_approve",
          },
          actorLabel,
        );
        return `✅ Đã gắn nhóm "${channel.name}" vào phòng **${zone.toUpperCase()}** thành công!\n• Bot phụ trách: ${channel.botName}\n• Chế độ phản hồi: Gọi @RAI2 để hỏi/ra lệnh trong nhóm.\n• Bảo mật: Chỉ nhân sự đã xác thực mới dùng được dữ liệu nội bộ.`;
      }

      case "unbind_group": {
        const platform = (p.platform as ChannelPlatform) || "zalo";
        const groupId = String(p.groupId || "");
        const gw = getEnterpriseOmnichannelGateway();
        const existing = gw.findChannelConfig(platform, groupId);
        if (!existing) {
          return "ℹ️ Nhóm này hiện chưa được gắn vào hệ thống.";
        }
        gw.upsertChannel(
          {
            id: existing.id,
            platform,
            name: `[Đã gỡ] ${existing.name}`,
            groupId,
            botId: "",
            botName: "Disabled",
            scopeZone: "disabled",
            maxChannelTier: "public",
            allowExternalGuests: false,
            replyMode: "mention_only",
            botMentions: ["__DISABLED__"],
            pairingMode: "strict_block",
          },
          actorLabel,
        );
        return `✅ Đã gỡ kết nối nhóm "${existing.name}" khỏi hệ thống RAI². Bot sẽ không còn phản hồi trong nhóm này.`;
      }

      case "provision_employee": {
        const email = String(p.email || "").trim().toLowerCase();
        const name = String(p.name || email.split("@")[0] || "Nhân viên");
        const zone = normalizeZoneName(String(p.zone || "sales"));
        const role = (String(p.role || "member") in ROLE_DEFAULT_MAX_TIER ? String(p.role) : "member") as EmployeeRole;
        const gov = getEnterpriseGovernanceStore();
        const existing = gov.getState().employees[email];
        let botId = existing?.personalBotId;
        let botName = existing?.personalBotName || `Trợ lý ${name}`;
        if (!botId && callbacks.provisionPersonalBot) {
          const created = callbacks.provisionPersonalBot({
            email,
            name,
            zone,
            botName,
            namespace: `work-context/${email}`,
          });
          if (created) {
            botId = created.id;
            botName = created.name;
          }
        }
        const saved = gov.upsertEmployee(
          {
            email,
            name,
            role,
            zone,
            maxDataTier: ROLE_DEFAULT_MAX_TIER[role],
            personalBotId: botId,
            personalBotName: botName,
          },
          actorLabel,
        );
        return `✅ Đã thêm nhân sự **${saved.name}** (${saved.email})\n• Phòng ban: **${saved.zone}**\n• Vai trò: **${saved.role}** (mức dữ liệu tối đa: ${saved.maxDataTier})\n• Trợ lý riêng: ${saved.personalBotName || "Đã sẵn sàng"}`;
      }

      case "offboard_employee": {
        const email = String(p.email || "").trim().toLowerCase();
        const gov = getEnterpriseGovernanceStore();
        const off = gov.offboardEmployee(email, actorLabel);
        if (!off) {
          return `⚠️ Không tìm thấy nhân sự có email ${email}.`;
        }
        if (off.personalBotId && callbacks.offboardPersonalBot) {
          callbacks.offboardPersonalBot(off.personalBotId);
        }
        getEnterpriseBrainStore().recordOffboardingHandover(
          {
            departedEmail: off.email,
            departedName: off.name,
            zone: off.zone || "all",
            workSummary: "Offboarded via CEO Chat Command",
            preservedWorkNamespace: off.namespaces.workContext,
            purgedPrivateNamespace: off.namespaces.privatePersonal,
          },
          actorLabel,
        );
        const revokedCount = getEnterpriseOmnichannelGateway().revokeBindingsForEmployee(off.email, actorLabel);
        return `✅ Đã khóa quyền khẩn cấp nhân sự **${off.name}** (${off.email}).\n• Đã vô hiệu hóa phiên đăng nhập & thu hồi ${revokedCount} liên kết Zalo/Telegram.\n• Dữ liệu công việc đã được niêm phong bàn giao.`;
      }

      case "update_dlp": {
        const gov = getEnterpriseGovernanceStore();
        const cur = gov.getState().constitution;
        const dlpEnabled = typeof p.dlpEnabled === "boolean" ? p.dlpEnabled : cur.dlpEnabled;
        const censorshipEnabled = typeof p.censorshipEnabled === "boolean" ? p.censorshipEnabled : cur.censorshipEnabled;
        const addTopics = Array.isArray(p.addTopics) ? (p.addTopics as string[]) : [];
        const forbiddenTopics = Array.from(new Set([...(cur.forbiddenTopics || []), ...addTopics])).slice(0, 40);
        gov.updateGovernance(
          {
            constitution: {
              dlpEnabled,
              censorshipEnabled,
              forbiddenTopics,
            },
          },
          actorLabel,
        );
        return `✅ Đã cập nhật chính sách bảo mật DLP:\n• Chống rò rỉ dữ liệu (DLP): **${dlpEnabled ? "ĐANG BẬT" : "ĐÃ TẮT"}**\n• Kiểm duyệt chủ đề nhạy cảm: **${censorshipEnabled ? "ĐANG BẬT" : "ĐÃ TẮT"}**\n• Tổng số chủ đề cấm hiện tại: **${forbiddenTopics.length}**${addTopics.length > 0 ? ` (vừa thêm: ${addTopics.join(", ")})` : ""}`;
      }

      case "create_task": {
        const team = getEnterpriseTeamOrchestrator();
        const zone = normalizeZoneName(String(p.zone || "sales"));
        const title = String(p.title || "Nhiệm vụ mới");
        const priority = (["normal", "high", "urgent"].includes(String(p.priority)) ? String(p.priority) : "normal") as WorkPriority;
        const defaultBot = callbacks.defaultBot?.();
        const task = team.createTask(
          {
            title,
            description: String(p.description || title),
            zone,
            priority,
            assignedBotId: String(p.assignedBotId || defaultBot?.id || `dept-${zone}`),
            assignedBotName: String(p.assignedBotName || defaultBot?.name || `Trợ lý ${zone.toUpperCase()}`),
          },
          actorLabel,
        );
        return `✅ Đã giao việc thành công (#${task.id.slice(0, 8)}):\n• Nội dung: **${task.title}**\n• Phòng ban: **${task.zone}** | Ưu tiên: **${task.priority}**`;
      }

      case "create_reminder": {
        const team = getEnterpriseTeamOrchestrator();
        const title = String(p.title || "Nhắc việc định kỳ");
        const schedule = (["hourly", "daily_0900", "daily_1700", "weekly_mon"].includes(String(p.schedule))
          ? String(p.schedule)
          : "daily_0900") as "hourly" | "daily_0900" | "daily_1700" | "weekly_mon";
        const targetZone = p.targetZone ? normalizeZoneName(String(p.targetZone)) : "all";
        const rem = team.createReminder(
          {
            title,
            schedule,
            targetZone,
            targetChannel: "group_chat",
            ianaTimezone: "Asia/Ho_Chi_Minh",
            workStartHour: 8,
            workEndHour: 19,
            ownerEmail: this.ownerState.ceoEmail,
          },
          actorLabel,
        );
        return `✅ Đã đặt lịch nhắc tự động:\n• Nội dung: **${rem.title}**\n• Tần suất: **${rem.schedule}** (giờ Việt Nam, 08:00–19:00)\n• Phạm vi: **${rem.targetZone}**`;
      }

      case "review_decision": {
        const decision = p.decision === "rejected" ? "rejected" : "approved";
        const targetType = String(p.targetType || "decision");
        const targetId = String(p.targetId || "");
        if (targetType === "approval") {
          const team = getEnterpriseTeamOrchestrator();
          const res = team.resolvePendingApproval(targetId, decision, actorLabel);
          if (!res) return `⚠️ Không tìm thấy yêu cầu duyệt mã ${targetId}.`;
          return `✅ Đã **${decision === "approved" ? "PHÊ DUYỆT" : "TỪ CHỐI"}** yêu cầu "${res.title}".`;
        }
        const brain = getEnterpriseBrainStore();
        const updated = brain.reviewDecision(targetId, decision === "approved" ? "approved" : "deprecated", actorLabel);
        if (!updated) return `⚠️ Không tìm thấy đề xuất quyết định mã ${targetId}.`;
        return `✅ Đã **${decision === "approved" ? "PHÊ DUYỆT" : "TỪ CHỐI"}** đề xuất "${updated.title}".`;
      }

      case "approve_margin": {
        const stateStore = getEnterpriseStateStore();
        const sku = String(p.sku || "GENERAL");
        const discountPct = Number(p.discountPct ?? 15);
        stateStore.recordMarginApproval("default", act.id, {
          approvedAt: new Date().toISOString(),
          approvedBy: actorLabel,
          note: String(p.reason || `CEO duyệt chiết khấu tối đa ${discountPct}% cho ${sku}`),
        });
        return `✅ Đã ghi nhận CEO duyệt ngoại lệ biên lợi nhuận cho **${sku}** (chiết khấu tối đa ${discountPct}%).`;
      }

      case "apply_blueprint": {
        const opts = p as unknown as ApplyBlueprintOptions;
        const result = applyIndustryBlueprint({
          blueprintId: (opts.blueprintId || "sme_standard") as BlueprintId,
          companyName: opts.companyName,
          ceoEmail: opts.ceoEmail || this.ownerState.ceoEmail,
          ceoPhone: opts.ceoPhone || this.ownerState.ceoZaloPhone,
          minMarginPercent: opts.minMarginPercent,
          monthlyBudgetCapUsd: opts.monthlyBudgetCapUsd,
          employees: opts.employees,
          selectedZones: opts.selectedZones,
          setupDocFilename: opts.setupDocFilename,
          setupDocText: opts.setupDocText,
          actor: actorLabel,
          provisionPersonalBot: callbacks.provisionPersonalBot,
        });
        return [
          `🚀 Đã kích hoạt thành công gói thiết lập **${result.blueprintName}**${result.companyName ? ` cho ${result.companyName}` : ""}!`,
          `• Phòng ban hoạt động: **${result.zonesConfigured.join(", ")}**`,
          `• Bảo mật DLP: **Bật** (${result.forbiddenTopicsCount} chủ đề cấm)`,
          `• Ngưỡng bảo vệ lãi ròng: **${result.minMarginPercent}%** | Ngân sách AI: **$${result.monthlyBudgetCapUsd}/tháng**`,
          `• Đã cấu hình: **${result.botProfilesConfigured}** hồ sơ Bot, **${result.remindersCreated}** lịch nhắc tự động, **${result.employeesProvisioned}** nhân sự${result.setupDocumentIndexed ? ", đã nạp hồ sơ công ty vào Trí nhớ Doanh nghiệp" : ""}.`,
        ].join("\n");
      }
    }
  }

  private findLatestPendingForActor(actor: ChatCommandActor): PendingChatAction | undefined {
    const now = Date.now();
    const actorKey = buildActorKey(actor);
    let latest: PendingChatAction | undefined;
    for (const act of this.pendingActions.values()) {
      if (act.status !== "pending") continue;
      if (act.expiresAt <= now) {
        act.status = "expired";
        continue;
      }
      if (act.actorKey === actorKey && (!latest || act.createdAt > latest.createdAt)) {
        latest = act;
      }
    }
    return latest;
  }

  private formatConfirmPrompt(action: PendingChatAction, channel: CommandChannel): string {
    const lines = [
      `🔔 **Xác nhận thao tác quản trị:** ${action.title}`,
      ...action.summaryLines.map((l) => `• ${l}`),
    ];
    if (channel === "web") {
      lines.push(`\nBấm nút **✅ Xác nhận** bên dưới (hoặc nhắn **OK**) trong vòng 5 phút để thực thi, hoặc **Hủy** để bỏ qua.`);
    } else {
      lines.push(`\n👉 Nhắn **OK** trong vòng 5 phút để thực thi ngay, hoặc nhắn **Hủy** để bỏ qua.`);
    }
    return lines.join("\n");
  }

  /**
   * Checks whether an inbound message in an UNBOUND group is a CEO-only command (bind/confirm/OTP).
   * Used by `/api/webhooks/zalo-enterprise` on trusted loopback gateway calls before rejecting unbound groups.
   */
  public looksLikeGroupControlCommand(text: string): boolean {
    const t = text.trim();
    if (/^CEO-\d{6}$/i.test(t)) return true;
    if (/^(?:ok|xác nhận|xac nhan|đồng ý|dong y|hủy|huy|cancel)$/i.test(t)) return true;
    if (/(?:@?rai2\s+)?(?:gắn|gan|kết nối|ket noi|gỡ|go|hủy gắn|huy gan)\s+nhóm\s+này/i.test(t)) return true;
    return false;
  }

  public handleMessage(
    rawText: string,
    actor: ChatCommandActor,
    callbacks: EnterpriseCommandCallbacks = {},
  ): ChatCommandHandleResult {
    const text = rawText.trim();
    if (!text) return { handled: false };

    // 1. CEO Identity OTP Verification (works on Zalo & Telegram from any user holding the valid single-use OTP)
    const otpMatch = /^(CEO-\d{6})$/i.exec(text);
    if (otpMatch && (actor.channel === "zalo_personal" || actor.channel === "zalo_group" || actor.channel === "telegram_group")) {
      const platform = actor.channel === "telegram_group" ? "telegram" : "zalo";
      const uid = (actor.externalUserId || "").trim();
      const res = this.verifyCeoOtp(platform, uid, otpMatch[1]!, actor.displayName);
      if (res.ok) {
        return {
          handled: true,
          reply: `✅ Xác thực **Tài khoản CEO chính chủ** thành công!\nTừ giờ chỉ duy nhất tài khoản ${platform.toUpperCase()} này mới có quyền gắn nhóm và thực thi lệnh quản trị RAI² (mọi thao tác thêm/xóa/thay đổi đều hỏi xác nhận lại 1 bước).`,
        };
      }
      return {
        handled: true,
        blockedReason: res.error,
        reply:
          res.error === "rate_limited"
            ? "⛔ Bạn đã nhập sai mã xác thực quá nhiều lần. Vui lòng thử lại sau 10 phút."
            : "⚠️ Mã xác thực CEO không hợp lệ hoặc đã hết hạn (hiệu lực 10 phút). Vui lòng tạo mã mới trên giao diện Web RAI².",
      };
    }

    // 2. Check Confirm / Cancel reply for actor's latest pending action
    const isConfirmWord = /^(?:ok|xác nhận|xac nhan|đồng ý|dong y|duyệt luôn|có|yes)$/i.test(text);
    const isCancelWord = /^(?:hủy|huy|hủy bỏ|huy bo|không|khong|cancel|no)$/i.test(text);
    if (isConfirmWord || isCancelWord) {
      const pending = this.findLatestPendingForActor(actor);
      if (pending) {
        return isConfirmWord
          ? this.confirmPendingAction(pending.id, actor, callbacks)
          : this.cancelPendingAction(pending.id, actor);
      }
    }

    // 3. STRICT GROUP BINDING / UNBINDING (`@RAI2 gắn nhóm này cho phòng ...` / `@RAI2 gỡ nhóm này`)
    const bindMatch = /^(?:@?rai2\s+)?(?:gắn|gan|kết nối|ket noi)\s+nhóm\s+này(?:\s+(?:cho|vào|vao)\s+(?:phòng|phong|ban|bộ phận|bo phan)?\s*([^\n]+))?$/i.exec(text);
    const unbindMatch = /^(?:@?rai2\s+)?(?:gỡ|go|hủy gắn|huy gan|ngắt kết nối|ngat ket noi)\s+nhóm\s+này$/i.exec(text);
    if (bindMatch || unbindMatch) {
      if (!this.isVerifiedCeo(actor)) {
        getWorkspaceAuditLedger().append("default", buildActorKey(actor), "enterprise.unauthorized_group_bind_attempt", {
          channel: actor.channel,
          groupId: actor.groupId || null,
          text: text.slice(0, 120),
        });
        return {
          handled: true,
          blockedReason: "ceo_only_group_bind",
          reply: "⛔ Chỉ tài khoản Zalo/Telegram chính chủ của CEO (đã xác thực) mới có quyền gắn hoặc gỡ nhóm cho hệ thống RAI².",
        };
      }
      if (!actor.groupId) {
        return {
          handled: true,
          reply: "ℹ️ Lệnh gắn/gỡ nhóm cần được gõ **trực tiếp bên trong Nhóm Zalo hoặc Nhóm Telegram** bạn muốn gắn.",
        };
      }
      const platform: ChannelPlatform = actor.channel === "telegram_group" ? "telegram" : "zalo";
      if (unbindMatch) {
        const action = this.createPendingAction(actor, {
          kind: "unbind_group",
          title: `Gỡ kết nối nhóm ${platform.toUpperCase()} (${actor.groupName || actor.groupId})`,
          summaryLines: [
            `Nền tảng: ${platform.toUpperCase()}`,
            `Mã nhóm: ${actor.groupId}`,
            `Tác động: Bot sẽ ngừng phản hồi trong nhóm này.`,
          ],
          payload: { platform, groupId: actor.groupId },
        });
        return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
      }
      const rawZone = bindMatch?.[1]?.trim() || "sales";
      const zone = normalizeZoneName(rawZone);
      const action = this.createPendingAction(actor, {
        kind: "bind_group",
        title: `Gắn nhóm ${platform.toUpperCase()} cho phòng ${zone.toUpperCase()}`,
        summaryLines: [
          `Nền tảng: ${platform.toUpperCase()} | Mã nhóm: ${actor.groupId}`,
          `Phòng ban phụ trách: ${zone.toUpperCase()}`,
          `Chế độ trả lời: Gọi @RAI2 trong nhóm | Chặn khách ngoài chưa duyệt`,
        ],
        payload: {
          platform,
          groupId: actor.groupId,
          groupName: actor.groupName || `Nhóm ${zone.toUpperCase()}`,
          zone,
        },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 4. ADD EMPLOYEE (`Thêm nhân viên <Tên> phòng <Zone> email <email> [quyền ...]`)
    const addEmpMatch = /^(?:@?rai2\s+)?(?:thêm|them|tạo|tao)\s+(?:nhân viên|nhan vien|nhân sự|nhan su)\s+(.+)$/i.exec(text);
    if (addEmpMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "provision_employee");
      }
      const rest = addEmpMatch[1]!.trim();
      const emailMatch = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.exec(rest);
      if (!emailMatch) {
        return {
          handled: true,
          reply: "ℹ️ Để thêm nhân sự, bạn ghi kèm email nhé. Ví dụ:\n`Thêm nhân viên Nguyễn Văn A phòng Kinh doanh email a@globalpharma.vn`",
        };
      }
      const email = emailMatch[0].toLowerCase();
      const zoneMatch = /(?:phòng|phong|ban|bộ phận|zone)\s+([^,\n@]+?)(?=\s+(?:email|quyền|quyen|vai trò|role)|,|$)/i.exec(rest);
      const zone = normalizeZoneName(zoneMatch?.[1]);
      const roleMatch = /(?:quyền|quyen|vai trò|role)\s+(admin|manager|trưởng phòng|quản lý|member|nhân viên)/i.exec(rest);
      let role: EmployeeRole = "member";
      if (roleMatch?.[1]) {
        const r = roleMatch[1].toLowerCase();
        if (r === "admin") role = "admin";
        else if (r === "manager" || r.includes("trưởng") || r.includes("quản")) role = "manager";
      }
      const nameRaw = rest
        .replace(emailMatch[0], "")
        .replace(/(?:phòng|phong|ban|bộ phận|zone)\s+[^,\n]+/i, "")
        .replace(/(?:quyền|quyen|vai trò|role)\s+\S+(?:\s+\S+)?/i, "")
        .replace(/\bemail\b[:：]?/i, "")
        .replace(/[,|-]+/g, " ")
        .trim();
      const name = nameRaw.length >= 2 ? nameRaw : email.split("@")[0]!;
      const action = this.createPendingAction(actor, {
        kind: "provision_employee",
        title: `Thêm nhân sự ${name} (${email})`,
        summaryLines: [
          `Họ tên: ${name}`,
          `Email: ${email}`,
          `Phòng ban: ${zone.toUpperCase()} | Vai trò: ${role} (mức dữ liệu: ${ROLE_DEFAULT_MAX_TIER[role]})`,
          `Hệ thống sẽ tự cấp trợ lý AI riêng và không gian dữ liệu cô lập.`,
        ],
        payload: { email, name, zone, role },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 5. OFFBOARD EMPLOYEE (`Khóa quyền / Cho nghỉ việc <email hoặc tên>`)
    const offEmpMatch = /^(?:@?rai2\s+)?(?:khóa quyền|khoa quyen|cho nghỉ việc|cho nghi viec|xóa nhân viên|xoa nhan vien|offboard)\s+(.+)$/i.exec(text);
    if (offEmpMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "offboard_employee");
      }
      const target = offEmpMatch[1]!.trim();
      const gov = getEnterpriseGovernanceStore().getState();
      const emailDirect = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.exec(target)?.[0]?.toLowerCase();
      let matchedEmp = emailDirect ? gov.employees[emailDirect] : undefined;
      if (!matchedEmp) {
        const needle = target.toLowerCase();
        matchedEmp = Object.values(gov.employees).find(
          (e) => e.status === "active" && (e.name.toLowerCase().includes(needle) || e.email.toLowerCase().includes(needle)),
        );
      }
      if (!matchedEmp) {
        return {
          handled: true,
          reply: `⚠️ Không tìm thấy nhân sự đang hoạt động khớp với "${target}". Bạn nhắn kèm địa chỉ email chính xác nhé.`,
        };
      }
      if (actor.email && matchedEmp.email.toLowerCase() === actor.email.trim().toLowerCase()) {
        return { handled: true, blockedReason: "self_offboard_forbidden", reply: "⛔ Không thể tự khóa quyền chính tài khoản Admin đang đăng nhập." };
      }
      const action = this.createPendingAction(actor, {
        kind: "offboard_employee",
        title: `Khóa quyền nhân sự ${matchedEmp.name} (${matchedEmp.email})`,
        summaryLines: [
          `Nhân sự: ${matchedEmp.name} (${matchedEmp.email}) — Phòng ${matchedEmp.zone || "all"}`,
          `Tác động: Vô hiệu hóa tài khoản, thu hồi mọi liên kết Zalo/Telegram và niêm phong bàn giao dữ liệu công việc.`,
        ],
        payload: { email: matchedEmp.email, name: matchedEmp.name },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 6. UPDATE DLP / GOVERNANCE (`Bật DLP`, `Tắt DLP`, `Bật chặn lộ ...`, `Thêm chủ đề cấm: ...`)
    const dlpToggleMatch = /^(?:@?rai2\s+)?(bật|bat|tắt|tat)\s+(?:chế độ\s+)?(?:bảo mật\s+)?dlp\b/i.exec(text);
    const dlpTopicMatch = /^(?:@?rai2\s+)?(?:bật chặn lộ|bat chan lo|thêm chủ đề cấm|them chu de cam|chặn lộ|chan lo)\s*[:：]?\s*(.+)$/i.exec(text);
    if (dlpToggleMatch || dlpTopicMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "update_dlp");
      }
      const addTopics = dlpTopicMatch?.[1]
        ? dlpTopicMatch[1]
            .split(/[,;]+|\s+và\s+/i)
            .map((s) => s.trim())
            .filter((s) => s.length >= 2 && s.length <= 80)
        : [];
      const enable = dlpToggleMatch ? /^(bật|bat)$/i.test(dlpToggleMatch[1]!) : true;
      const action = this.createPendingAction(actor, {
        kind: "update_dlp",
        title: addTopics.length > 0 ? `Bật bảo mật DLP & thêm ${addTopics.length} chủ đề cấm` : `${enable ? "Bật" : "Tắt"} chế độ chống rò rỉ dữ liệu (DLP)`,
        summaryLines: [
          `DLP: ${enable ? "BẬT" : "TẮT"} | Kiểm duyệt nhạy cảm: ${enable ? "BẬT" : "Giữ nguyên"}`,
          ...(addTopics.length > 0 ? [`Chủ đề cấm bổ sung: ${addTopics.join(", ")}`] : []),
        ],
        payload: {
          dlpEnabled: enable,
          censorshipEnabled: enable,
          addTopics,
        },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 7. CREATE TASK (`Giao phòng <Zone> <nội dung>`)
    const taskMatch = /^(?:@?rai2\s+)?(?:giao việc|giao viec|giao)\s+(?:cho\s+)?(?:phòng|phong|ban|team)\s+([^\s,:：]+)\s*[:：-]?\s*(.+)$/i.exec(text);
    if (taskMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "create_task");
      }
      const zone = normalizeZoneName(taskMatch[1]);
      const body = taskMatch[2]!.trim();
      const priority: WorkPriority = /\b(gấp|gap|khẩn|khan|urgent)\b/i.test(body)
        ? "urgent"
        : /\b(ưu tiên cao|uu tien cao|quan trọng|high)\b/i.test(body)
          ? "high"
          : "normal";
      const action = this.createPendingAction(actor, {
        kind: "create_task",
        title: `Giao việc phòng ${zone.toUpperCase()}`,
        summaryLines: [
          `Phòng ban: ${zone.toUpperCase()} | Mức ưu tiên: ${priority}`,
          `Nội dung: ${body}`,
        ],
        payload: { zone, title: body.slice(0, 120), description: body, priority },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 8. CREATE REMINDER (`Nhắc lịch <hàng ngày 9h / 17h / thứ 2 / mỗi giờ>: <nội dung>`)
    const remMatch = /^(?:@?rai2\s+)?(?:nhắc lịch|nhac lich|đặt lịch nhắc|dat lich nhac|nhắc tự động|nhac tu dong)\s+(.+)$/i.exec(text);
    if (remMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "create_reminder");
      }
      const rest = remMatch[1]!.trim();
      let schedule: "hourly" | "daily_0900" | "daily_1700" | "weekly_mon" = "daily_0900";
      if (/mỗi giờ|moi gio|hàng giờ|hourly/i.test(rest)) schedule = "hourly";
      else if (/thứ 2|thu 2|đầu tuần|dau tuan|hàng tuần|hang tuan|weekly/i.test(rest)) schedule = "weekly_mon";
      else if (/17h|5h chiều|cuối ngày|cuoi ngay|chiều/i.test(rest)) schedule = "daily_1700";
      const title = rest
        .replace(/^(?:mỗi giờ|moi gio|hàng giờ|thứ 2|thu 2|đầu tuần|hàng tuần|hàng ngày|hang ngay|mỗi sáng|moi sang|17h|9h|8h30|cuối ngày)\s*[:：-]?\s*/i, "")
        .trim() || rest;
      const action = this.createPendingAction(actor, {
        kind: "create_reminder",
        title: `Đặt lịch nhắc tự động (${schedule})`,
        summaryLines: [
          `Nội dung: ${title}`,
          `Lịch chạy: ${schedule} (múi giờ Asia/Ho_Chi_Minh)`,
        ],
        payload: { title, schedule, targetZone: "all" },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 9. REVIEW PENDING DECISION / APPROVAL (`Duyệt đề xuất [id]` / `Từ chối đề xuất [id]`)
    const reviewMatch = /^(?:@?rai2\s+)?(duyệt|duyet|phê duyệt|phe duyet|từ chối|tu choi)\s+(?:đề xuất|de xuat|yêu cầu|yeu cau)\s*([^\s]*)/i.exec(text);
    if (reviewMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "review_decision");
      }
      const decision = /^(từ chối|tu choi)$/i.test(reviewMatch[1]!) ? "rejected" : "approved";
      const explicitId = reviewMatch[2]?.trim();
      const brainPending = Object.values(getEnterpriseBrainStore().getState().decisions).filter((d) => d.status === "proposed");
      const teamPending = Object.values(getEnterpriseTeamOrchestrator().getState().pendingApprovals || {}).filter(
        (a) => a.status === "pending",
      );

      let targetType: "decision" | "approval" = "decision";
      let targetId = explicitId || "";
      let targetTitle = "";
      if (explicitId) {
        const dec = brainPending.find((d) => d.id === explicitId || d.id.startsWith(explicitId));
        const app = teamPending.find((a) => a.id === explicitId || a.id.startsWith(explicitId));
        if (dec) {
          targetType = "decision";
          targetId = dec.id;
          targetTitle = dec.title;
        } else if (app) {
          targetType = "approval";
          targetId = app.id;
          targetTitle = app.title;
        }
      } else if (brainPending.length > 0) {
        targetType = "decision";
        targetId = brainPending[0]!.id;
        targetTitle = brainPending[0]!.title;
      } else if (teamPending.length > 0) {
        targetType = "approval";
        targetId = teamPending[0]!.id;
        targetTitle = teamPending[0]!.title;
      }

      if (!targetId || !targetTitle) {
        return { handled: true, reply: "✅ Hiện không có đề xuất hay yêu cầu phê duyệt nào đang chờ xử lý." };
      }

      const action = this.createPendingAction(actor, {
        kind: "review_decision",
        title: `${decision === "approved" ? "Phê duyệt" : "Từ chối"} đề xuất "${targetTitle}"`,
        summaryLines: [
          `Loại: ${targetType === "approval" ? "Yêu cầu duyệt vận hành" : "Quyết định tổ chức"}`,
          `Mã: ${targetId}`,
        ],
        payload: { decision, targetType, targetId },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 10. APPLY INDUSTRY BLUEPRINT (`Áp dụng mẫu <Dược phẩm / Bán lẻ / B2B / SME>`)
    const bpMatch = /^(?:@?rai2\s+)?(?:áp dụng|ap dung|thiết lập|thiet lap|cài đặt|cai dat)\s+(?:mẫu|mau|gói|goi)\s+(.+)$/i.exec(text);
    if (bpMatch) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "apply_blueprint");
      }
      const rest = bpMatch[1]!.trim();
      const bp = resolveBlueprintByText(rest);
      if (!bp) {
        return {
          handled: true,
          reply:
            "ℹ️ Hiện có 4 bộ mẫu thiết lập nhanh 1 chạm:\n1. **Dược phẩm / Y tế / TPCN** (`Áp dụng mẫu Dược phẩm`)\n2. **TMĐT / Bán lẻ** (`Áp dụng mẫu Bán lẻ`)\n3. **B2B / Agency / BĐS** (`Áp dụng mẫu B2B`)\n4. **SME Tiêu chuẩn** (`Áp dụng mẫu SME`)",
        };
      }
      const companyMatch = /(?:cho\s+)?(?:công ty|cty)\s+([^\n,]+)/i.exec(rest);
      const companyName = companyMatch?.[1]?.trim();
      const action = this.createPendingAction(actor, {
        kind: "apply_blueprint",
        title: `Áp dụng bộ mẫu "${bp.name}"${companyName ? ` cho ${companyName}` : ""}`,
        summaryLines: [
          `Phòng ban AI: ${bp.zones.join(", ")}`,
          `Bảo mật DLP: BẬT sẵn (${bp.forbiddenTopics.length} chủ đề cấm)`,
          `Ngưỡng Margin Guard: ${bp.minMarginPercent}% | Ngân sách AI: $${bp.monthlyBudgetCapUsd}/tháng`,
          `Tự tạo ${bp.botProfiles.length} hồ sơ trợ lý phòng ban & ${bp.reminders.length} lịch nhắc định kỳ.`,
        ],
        payload: { blueprintId: bp.id, companyName },
      });
      return { handled: true, pendingAction: action, reply: this.formatConfirmPrompt(action, actor.channel) };
    }

    // 11. READ-ONLY EXECUTIVE QUERIES (Instant response, zero confirmation friction)
    if (/^(?:@?rai2\s+)?(?:báo cáo\s*p&l|bao cao\s*p&l|doanh thu hôm nay|tình hình hôm nay|tinh hinh hom nay|trạng thái hệ thống|trang thai he thong)$/i.test(text)) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "executive_summary");
      }
      return { handled: true, reply: this.buildExecutiveSummary() };
    }

    if (/^(?:@?rai2\s+)?(?:việc chờ duyệt|viec cho duyet|đề xuất chờ duyệt|de xuat cho duyet)$/i.test(text)) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "pending_approvals_list");
      }
      return { handled: true, reply: this.buildPendingApprovalsSummary() };
    }

    if (/^(?:@?rai2\s+)?(?:danh sách nhân sự|danh sach nhan su|danh sách nhân viên|danh sach nhan vien)$/i.test(text)) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "list_employees");
      }
      const emps = Object.values(getEnterpriseGovernanceStore().getState().employees).filter((e) => e.status === "active");
      if (emps.length === 0) {
        return { handled: true, reply: "📋 Hiện chưa có nhân sự nào được cấp quyền. Nhắn `Thêm nhân viên <Tên> phòng <Phòng> email <Email>` để thêm ngay." };
      }
      const lines = emps.slice(0, 20).map((e, i) => `${i + 1}. **${e.name}** (${e.email}) — Phòng **${e.zone || "all"}** | ${e.role}`);
      return { handled: true, reply: `👥 **Danh sách nhân sự đang hoạt động (${emps.length}):**\n${lines.join("\n")}` };
    }

    if (/^(?:@?rai2\s+)?(?:danh sách nhóm|danh sach nhom|nhóm zalo|nhom zalo)$/i.test(text)) {
      if (!this.isVerifiedCeo(actor)) {
        return this.denyNonCeo(actor, "list_channels");
      }
      const channels = Object.values(getEnterpriseOmnichannelGateway().getStateMasked().channels).filter(
        (c) => c.scopeZone !== "disabled",
      );
      if (channels.length === 0) {
        return {
          handled: true,
          reply: "📱 Chưa có nhóm Zalo/Telegram nào được gắn. Kéo nick Bot vào nhóm rồi gõ `@RAI2 gắn nhóm này cho phòng Kinh doanh` để gắn trong 5 giây!",
        };
      }
      const lines = channels.map((c, i) => `${i + 1}. [${c.platform.toUpperCase()}] **${c.name}** — Phòng **${c.scopeZone}** (Bot: ${c.botName})`);
      return { handled: true, reply: `📱 **Các nhóm đang kết nối (${channels.length}):**\n${lines.join("\n")}` };
    }

    if (/^(?:@?rai2\s+)?(?:lệnh ceo|lenh ceo|hướng dẫn lệnh|huong dan lenh|\/ceo)$/i.test(text)) {
      return {
        handled: true,
        reply: [
          "⚡ **Bộ Lệnh Điều Hành Nhanh Cho CEO (Web / Zalo / Telegram):**",
          "• `Báo cáo P&L` — Xem nhanh doanh thu, lãi ròng, điểm nghẽn & việc chờ duyệt",
          "• `Việc chờ duyệt` / `Duyệt đề xuất` — Xem và phê duyệt đề xuất 1 chạm",
          "• `Áp dụng mẫu Dược phẩm` *(hoặc Bán lẻ / B2B / SME)* — Thiết lập toàn công ty 1 chạm",
          "• `Thêm nhân viên Nguyễn A phòng Kinh doanh email a@cty.vn`",
          "• `Khóa quyền a@cty.vn` — Khóa tài khoản & thu hồi Zalo ngay lập tức",
          "• `Giao phòng Marketing viết 3 bài Nutricomp gấp`",
          "• `Nhắc lịch thứ 2: tổng hợp doanh số tuần`",
          "• `Bật chặn lộ giá vốn nhập khẩu, danh sách khách hàng` — Bật DLP tức thì",
          "• Trong nhóm Zalo: `@RAI2 gắn nhóm này cho phòng Kinh doanh` *(chỉ CEO chính chủ)*",
        ].join("\n"),
      };
    }

    return { handled: false };
  }

  private denyNonCeo(actor: ChatCommandActor, commandName: string): ChatCommandHandleResult {
    getWorkspaceAuditLedger().append("default", buildActorKey(actor), "enterprise.unauthorized_admin_command", {
      commandName,
      channel: actor.channel,
      groupId: actor.groupId || null,
    });
    return {
      handled: true,
      blockedReason: "ceo_required",
      reply: "⛔ Thao tác quản trị này chỉ dành cho tài khoản **CEO / Admin chính chủ** đã được xác thực.",
    };
  }

  private buildExecutiveSummary(): string {
    const pulse = getBusinessPulseEngine().getDailyPulse("default");
    const gov = getEnterpriseGovernanceStore().getState();
    const activeEmps = Object.values(gov.employees).filter((e) => e.status === "active").length;
    const team = getEnterpriseTeamOrchestrator().getState();
    const openTasks = Object.values(team.workItems || {}).filter((t) => t.status !== "completed" && t.status !== "cancelled").length;
    const pendingApprovals =
      Object.values(team.pendingApprovals || {}).filter((a) => a.status === "pending").length +
      Object.values(getEnterpriseBrainStore().getState().decisions).filter((d) => d.status === "proposed").length;
    const activeChannels = Object.values(getEnterpriseOmnichannelGateway().getStateMasked().channels).filter(
      (c) => c.scopeZone !== "disabled",
    ).length;
    const docsCount = getEnterpriseMemoryIndex().listUploadedDocuments("all").length;
    const state = getEnterpriseStateStore().getState("default");

    return [
      `📊 **Tóm tắt Điều hành RAI² Enterprise (${pulse.date})**`,
      `• Doanh thu hôm nay: **${pulse.formattedWidget.revenueDisplay}** | Lãi ròng: **${pulse.formattedWidget.profitDisplay}** (${pulse.formattedWidget.marginDisplay})`,
      `• Điểm nghẽn vận hành (TOC): **${pulse.bottlenecks.length}** | Ngưỡng bảo vệ lãi ròng: **${state.marginGuard?.minThresholdPct ?? 18}%**`,
      `• Việc đang chạy: **${openTasks}** | Việc chờ CEO duyệt: **${pendingApprovals}**`,
      `• Nhân sự hoạt động: **${activeEmps}** | Nhóm Zalo/Telegram gắn: **${activeChannels}** | Tài liệu AI đã học: **${docsCount}**`,
      `• Bảo mật DLP: **${gov.constitution.dlpEnabled ? "ĐANG BẬT" : "TẮT"}** (${gov.constitution.forbiddenTopics.length} chủ đề cấm)`,
    ].join("\n");
  }

  private buildPendingApprovalsSummary(): string {
    const brainPending = Object.values(getEnterpriseBrainStore().getState().decisions).filter((d) => d.status === "proposed");
    const teamPending = Object.values(getEnterpriseTeamOrchestrator().getState().pendingApprovals || {}).filter(
      (a) => a.status === "pending",
    );
    if (brainPending.length === 0 && teamPending.length === 0) {
      return "✅ Hiện tại không có đề xuất hay yêu cầu nào đang chờ CEO phê duyệt.";
    }
    const lines: string[] = ["📋 **Danh sách đang chờ CEO phê duyệt:**"];
    for (const d of brainPending.slice(0, 8)) {
      lines.push(`• [Đề xuất \`${d.id.slice(0, 8)}\`] **${d.title}** (Phòng ${d.scopeZone || "all"})`);
    }
    for (const a of teamPending.slice(0, 8)) {
      lines.push(`• [Vận hành \`${a.id.slice(0, 8)}\`] **${a.title}**`);
    }
    lines.push(`\n👉 Nhắn \`Duyệt đề xuất\` (hoặc \`Duyệt đề xuất <mã>\`) / \`Từ chối đề xuất <mã>\` để xử lý ngay.`);
    return lines.join("\n");
  }
}

let singletonEngine: EnterpriseChatCommandEngine | null = null;

export function getEnterpriseChatCommandEngine(): EnterpriseChatCommandEngine {
  if (!singletonEngine) {
    singletonEngine = new EnterpriseChatCommandEngine();
  }
  return singletonEngine;
}

export function resetEnterpriseChatCommandEngineForTest(): void {
  singletonEngine = null;
}
