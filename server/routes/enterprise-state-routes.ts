import { isIP } from "node:net";
import { getEnterpriseStateStore, type EnterpriseStatePatch } from "../enterprise-state.ts";
import { getRai2EntitlementSnapshot, requireEnterpriseVip } from "../rai2-entitlement.ts";
import { resolveCustomLicenseTokenFromEnv, verifyRai2CustomLicense } from "../rai2-license.ts";
import { getBusinessPulseEngine } from "../business-pulse.ts";
import { getWorkspaceAuditLedger } from "../agent/merkle-audit.ts";
import { getEvalsRunner, type BotSampleInteraction } from "../evals-runner.ts";
import { getPromotionGate } from "../promotion-gate.ts";
import { getPulseScheduler } from "../pulse-scheduler.ts";
import { getEnterpriseGovernanceStore, ROLE_DEFAULT_MAX_TIER, type DataClassificationTier, type EmployeeRole } from "../enterprise-governance.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { scanAndRedactText, scanPromptInjection } from "../enterprise-dlp.ts";
import { getEnterpriseToolsManager, type EnterpriseToolMethod } from "../enterprise-tools.ts";
import { getEnterpriseMemoryIndex, type MemoryPreloadMode } from "../enterprise-memory-index.ts";
import { listExecutionTraces, getExecutionTelemetrySummary, recordExecutionTrace } from "../enterprise-governance.ts";
import { enqueueInLane, getSchedulerLaneStats } from "../enterprise-scheduler-lanes.ts";
import { getEnterpriseBrainStore, matchesZone, type KnowledgeKind, type PromotionStatus } from "../enterprise-brain.ts";
import { getEnterpriseTeamOrchestrator, type DagAgentStepRunner, type DagWorkflowStep, type WorkItemStatus, type WorkPriority } from "../enterprise-team.ts";
import { getEnterpriseOmnichannelGateway, type ChannelPlatform } from "../enterprise-omnichannel.ts";
import { getEnterpriseSovereigntyManager } from "../enterprise-sovereignty.ts";
import { getEnterpriseChatCommandEngine, type EnterpriseCommandCallbacks } from "../enterprise-chat-commands.ts";
import { extractTextFromSetupUpload, listIndustryBlueprints, parseSetupDocumentToPlan, type BlueprintId } from "../enterprise-blueprints.ts";
import { PASS, type RouteHandler } from "./table.ts";

function isSafeWebhookUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host === "0.0.0.0" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.startsWith("::ffff:") ||
      host.startsWith("[::ffff:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80:") ||
      host.startsWith("[fc") ||
      host.startsWith("[fd") ||
      host.startsWith("[fe80:") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      (isIP(host) === 4 && /^172\.(1[6-9]|2\d|3[0-1])\./.test(host))
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export interface EnterpriseStateRouteDeps {
  getBotInteractions?: (botId: string) => { botName: string; interactions: BotSampleInteraction[]; systemPrompt?: string };
  getEnterpriseStats?: () => { enterpriseBotsCount: number; totalBotsCount: number };
  resolveOpenAiKey?: () => { apiKey?: string; baseUrl?: string } | null;
  provisionPersonalBot?: (input: { email: string; name: string; zone?: string; botName: string; namespace: string }) => { id: string; name: string } | null;
  offboardPersonalBot?: (botId: string) => void;
  defaultBot?: () => { id: string; name: string } | null;
  reactivatePersonalBot?: (botId: string, email: string) => void;
  runDagAgentStep?: DagAgentStepRunner;
  runOmnichannelBotTurn?: (opts: {
    botId: string;
    platform: string;
    channelGroupId: string;
    senderEmail?: string;
    senderName: string;
    text: string;
    effectiveTier: string;
  }) => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

const apiRateBuckets = new Map<string, { tokens: number; lastRefill: number }>();
const webhookIngestReplay = new Set<string>();

function consumeApiRateToken(bucketKey: string, capacity = 120, refillPerSec = 2): boolean {
  const now = Date.now();
  if (apiRateBuckets.size > 4000) {
    let removed = 0;
    for (const k of apiRateBuckets.keys()) {
      apiRateBuckets.delete(k);
      if (++removed >= 500) break;
    }
  }
  const cur = apiRateBuckets.get(bucketKey) ?? { tokens: capacity, lastRefill: now };
  const elapsedSec = Math.max(0, (now - cur.lastRefill) / 1000);
  const tokens = Math.min(capacity, cur.tokens + elapsedSec * refillPerSec);
  if (tokens < 1) {
    apiRateBuckets.set(bucketKey, { tokens, lastRefill: now });
    return false;
  }
  apiRateBuckets.set(bucketKey, { tokens: tokens - 1, lastRefill: now });
  return true;
}

export function createEnterpriseStateRoutes(deps?: EnterpriseStateRouteDeps): RouteHandler {
  return async ({ req, res, path, method, url, auth, json, readBody: rawReadBody }) => {
    const readBody: typeof rawReadBody = async (r, ...args) => {
      const parsed = await (rawReadBody as (...a: unknown[]) => Promise<unknown>)(r, ...args);
      const capBodyBytes = path === "/api/enterprise/memory/upload" ? 14_680_064 : 1_048_576;
      if (parsed && Buffer.byteLength(JSON.stringify(parsed), "utf8") > capBodyBytes) {
        throw new Error("payload_too_large_max_1mb");
      }
      return parsed as Awaited<ReturnType<typeof rawReadBody>>;
    };
    if (path.startsWith("/api/enterprise/") || path.startsWith("/api/webhooks/")) {
      const reqHeaders = req?.headers ?? {};
      const contentLen = Number(reqHeaders["content-length"] ?? 0);
      const capBytes = path === "/api/enterprise/memory/upload" ? 14_680_064 : 1_048_576;
      if (Number.isFinite(contentLen) && contentLen > capBytes) {
        return json(res, 413, { error: "payload_too_large_max_1mb" });
      }
      const remoteAddr = String(req?.socket?.remoteAddress ?? "unknown").trim();
      const isTrustedLocalProxy = remoteAddr === "127.0.0.1" || remoteAddr === "::1" || remoteAddr === "::ffff:127.0.0.1";
      const xffParts = String(reqHeaders["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const clientIp = isTrustedLocalProxy && xffParts.length > 0 ? xffParts[xffParts.length - 1]! : remoteAddr;
      const userKey = auth?.kind === "session" ? auth.session.email : clientIp;
      if (!consumeApiRateToken(`ip:${clientIp}`) || !consumeApiRateToken(`usr:${userKey}`)) {
        return json(res, 429, { error: "rate_limit_exceeded" });
      }
    }
    if (method === "GET" && (path === "/healthz" || path === "/api/enterprise/healthz")) {
      return json(res, 200, { ok: true, status: "alive", ts: Date.now() });
    }
    if (method === "GET" && (path === "/readyz" || path === "/api/enterprise/readyz")) {
      return json(res, 200, { ok: true, status: "ready", lanes: getSchedulerLaneStats(), ts: Date.now() });
    }

    // 0. GET /api/custom/license-status - Inspect active Custom On-Premise Ed25519 license metadata
    if (method === "GET" && path === "/api/custom/license-status") {
      if (!auth?.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required" });
      }
      const token = resolveCustomLicenseTokenFromEnv(process.env);
      const snap = getRai2EntitlementSnapshot();
      if (!token) {
        return json(res, 200, {
          customOnPrem: process.env.RAI2_CUSTOM_ONPREM === "1",
          valid: snap.enterpriseAccess,
          planId: snap.planId,
          planName: snap.planName,
          enterpriseAccess: snap.enterpriseAccess,
        });
      }
      let publicDomain: string | undefined;
      try {
        if (process.env.OMB_PUBLIC_URL) {
          publicDomain = new URL(process.env.OMB_PUBLIC_URL).hostname;
        }
      } catch {
        publicDomain = undefined;
      }
      const verified = verifyRai2CustomLicense(token, { domain: publicDomain });
      const daysRemaining = verified.payload?.expiresAt
        ? Math.max(0, Math.ceil((verified.payload.expiresAt - Date.now()) / 86_400_000))
        : 0;
      return json(res, 200, {
        customOnPrem: true,
        valid: verified.valid,
        reason: verified.reason,
        licenseId: verified.payload?.licenseId,
        customerName: verified.payload?.customerName,
        expiresAt: verified.payload?.expiresAt,
        daysRemaining,
        renewWarning: verified.valid && daysRemaining <= 14,
        maxBots: verified.payload?.maxBots,
        allowedDomain: verified.payload?.allowedDomain,
        enterpriseAccess: snap.enterpriseAccess,
      });
    }

    if (method === "POST" && path === "/api/webhooks/telegram-enterprise") {
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        update_id?: number;
        message?: {
          message_id?: number;
          text?: string;
          chat?: { id?: number | string };
          from?: { id?: number | string; username?: string; first_name?: string };
          message_thread_id?: number;
          reply_to_message?: { message_id?: number; from?: { is_bot?: boolean } };
        };
      };
      const chatId = body.message?.chat?.id !== undefined ? String(body.message.chat.id) : "";
      const fromId = body.message?.from?.id !== undefined ? String(body.message.from.id) : "";
      const text = body.message?.text ?? "";
      if (!chatId || !fromId || !text.trim()) {
        return json(res, 200, { ok: true, ignored: true });
      }
      const gw = getEnterpriseOmnichannelGateway();
      if (!gw.checkWebhookRateLimit(`tg:${chatId}`, 90)) {
        return json(res, 429, { error: "rate_limit_exceeded" });
      }
      const topicId = body.message?.message_thread_id !== undefined ? String(body.message.message_thread_id) : undefined;
      const headerSecret = String(req.headers["x-telegram-bot-api-secret-token"] ?? "");
      const secCheck = gw.verifyTelegramWebhookSecret(chatId, headerSecret, topicId);
      if (!secCheck.ok) {
        return json(res, 403, { error: "invalid_telegram_webhook_secret" });
      }
      const updateKey = body.update_id !== undefined ? `tg:${chatId}:${body.update_id}` : undefined;
      if (!gw.claimWebhookUpdateOnce(updateKey)) {
        return json(res, 200, { ok: true, duplicate: true });
      }
      const msgId = body.message?.message_id !== undefined ? String(body.message.message_id) : undefined;
      const isReplyToBot = Boolean(body.message?.reply_to_message?.from?.is_bot);
      const cmdEngineTg = getEnterpriseChatCommandEngine();
      const tgCmd = cmdEngineTg.handleMessage(
        text,
        {
          channel: "telegram_group",
          externalUserId: fromId,
          displayName: body.message?.from?.first_name || body.message?.from?.username || fromId,
          groupId: chatId,
          workspaceId: process.env.OMB_SIGNIN_TENANT_SLUG || "default",
        },
        {
          provisionPersonalBot: deps?.provisionPersonalBot,
          offboardPersonalBot: deps?.offboardPersonalBot,
          defaultBot: deps?.defaultBot,
        },
      );
      if (tgCmd.handled) {
        if (tgCmd.reply && secCheck.telegramBotToken) {
          void gw.dispatchTelegramReply(secCheck.telegramBotToken, chatId, tgCmd.reply, msgId, topicId);
        }
        return json(res, 200, { ok: true, commandHandled: true, blockedReason: tgCmd.blockedReason });
      }
      const resMsg = gw.processInboundMessage({
        platform: "telegram",
        channelGroupId: chatId,
        topicId,
        isReplyToBot,
        externalUserId: fromId,
        externalDisplayName: body.message?.from?.first_name || body.message?.from?.username || fromId,
        messageText: text,
        replyToExternalId: msgId,
      });
      let finalReply = resMsg.outboundReply;
      if (resMsg.allowed && resMsg.reason !== "identity_bound" && deps?.runOmnichannelBotTurn) {
        const startedAt = Date.now();
        const chCfg = gw.findChannelConfig("telegram", chatId, topicId);
        const botId = chCfg?.botId || "enterprise-group-bot";
        const policy = getEnterpriseGovernanceStore().getBotRuntimePolicy(botId);
        const epoch = gw.getSessionEpoch("telegram", chatId, topicId);
        const sessionChannelId = `${chatId}${topicId ? ":" + topicId : ""}${epoch > 0 ? ":e" + epoch : ""}`;
        try {
          const aiReply = await enqueueInLane("realtime_chat", () =>
            deps.runOmnichannelBotTurn!({
              botId,
              platform: "telegram",
              channelGroupId: sessionChannelId,
              senderEmail: resMsg.senderEmail,
              senderName: body.message?.from?.first_name || body.message?.from?.username || fromId,
              text: resMsg.sanitizedInboundText,
              effectiveTier: resMsg.effectiveTier,
            }),
          );
          recordExecutionTrace({
            sessionId: `tg:${sessionChannelId}`,
            userId: resMsg.senderEmail || fromId,
            botId,
            modelProvider: "omnichannel-runtime",
            reasoningEffort: policy.reasoningEffort ?? "medium",
            stages: ["Context", "Prompt/Policy", "Think", "Outbound DLP"],
            tokenCount: Math.ceil((resMsg.sanitizedInboundText.length + (aiReply?.length ?? 0)) / 4),
            durationMs: Date.now() - startedAt,
            toolsInvoked: [],
          });
          if (aiReply && aiReply.trim()) {
            const gov = getEnterpriseGovernanceStore().getState();
            const outDlp = scanAndRedactText(aiReply.trim(), {
              dlpEnabled: gov.constitution.dlpEnabled,
              censorshipEnabled: gov.constitution.censorshipEnabled,
              forbiddenTopics: gov.constitution.forbiddenTopics,
              blockOnForbiddenTopic: false,
              auditActor: chCfg?.botName || "telegram-bot",
              auditAction: "enterprise.omnichannel_outbound_dlp",
            });
            finalReply = outDlp.sanitizedText;
            resMsg.outboundReply = finalReply;
          }
        } catch (err) {
          recordExecutionTrace({
            sessionId: `tg:${sessionChannelId}`,
            userId: resMsg.senderEmail || fromId,
            botId,
            modelProvider: "omnichannel-runtime",
            reasoningEffort: policy.reasoningEffort ?? "medium",
            stages: ["Context", "Prompt/Policy", "Think"],
            tokenCount: 0,
            durationMs: Date.now() - startedAt,
            toolsInvoked: [],
            blockedReason: err instanceof Error ? err.message : "runtime_error",
          });
        }
      }
      if (secCheck.telegramBotToken && finalReply) {
        void gw.dispatchTelegramReply(secCheck.telegramBotToken, chatId, finalReply, msgId, topicId);
      }
      return json(res, 200, { ok: true, result: resMsg });
    }

    if (method === "POST" && path === "/api/webhooks/zalo-enterprise") {
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        updateId?: string | number;
        messageId?: string;
        groupId?: string;
        fromId?: string;
        fromName?: string;
        text?: string;
        workspaceId?: string;
      };
      const groupId = body.groupId !== undefined ? String(body.groupId).trim() : "";
      const fromId = body.fromId !== undefined ? String(body.fromId).trim() : "";
      const text = body.text ?? "";
      if (!groupId || !fromId || !text.trim()) {
        return json(res, 200, { ok: true, ignored: true });
      }
      const gw = getEnterpriseOmnichannelGateway();
      if (!gw.checkWebhookRateLimit(`zalo:${groupId}`, 90)) {
        return json(res, 429, { error: "rate_limit_exceeded" });
      }
      const headerSecret = String(req.headers["x-zalo-webhook-secret"] ?? req.headers["x-webhook-secret"] ?? "");
      const secCheck = gw.verifyZaloWebhookSecret(groupId, headerSecret);
      const remoteAddr = req.socket?.remoteAddress || "";
      const isLoopback = remoteAddr === "127.0.0.1" || remoteAddr === "::1" || remoteAddr === "::ffff:127.0.0.1";
      const chForSec = gw.findChannelConfig("zalo", groupId);
      const cmdEngineZalo = getEnterpriseChatCommandEngine();
      const allowLoopbackDefault = isLoopback && chForSec && !chForSec.webhookSecret;
      const allowLoopbackUnboundControl =
        isLoopback && !chForSec && cmdEngineZalo.looksLikeGroupControlCommand(text);
      if (!secCheck.ok && !allowLoopbackDefault && !allowLoopbackUnboundControl) {
        return json(res, 403, { error: "invalid_zalo_webhook_secret" });
      }
      const updateKey = body.updateId !== undefined ? `zalo:${groupId}:${body.updateId}` : undefined;
      if (!gw.claimWebhookUpdateOnce(updateKey)) {
        return json(res, 200, { ok: true, duplicate: true });
      }
      const zaloCmd = cmdEngineZalo.handleMessage(
        text,
        {
          channel: "zalo_group",
          externalUserId: fromId,
          displayName: body.fromName || fromId,
          groupId,
          workspaceId: body.workspaceId || process.env.OMB_SIGNIN_TENANT_SLUG || "default",
        },
        {
          provisionPersonalBot: deps?.provisionPersonalBot,
          offboardPersonalBot: deps?.offboardPersonalBot,
          defaultBot: deps?.defaultBot,
        },
      );
      if (zaloCmd.handled) {
        if (zaloCmd.reply) {
          void gw.dispatchZaloReply(
            body.workspaceId || process.env.OMB_SIGNIN_TENANT_SLUG || "default",
            groupId,
            zaloCmd.reply,
            "group",
          );
        }
        return json(res, 200, { ok: true, commandHandled: true, blockedReason: zaloCmd.blockedReason });
      }
      if (!chForSec) {
        return json(res, 200, { ok: true, ignored: "unbound_group" });
      }
      const resMsg = gw.processInboundMessage({
        platform: "zalo",
        channelGroupId: groupId,
        externalUserId: fromId,
        externalDisplayName: body.fromName || fromId,
        messageText: text,
        replyToExternalId: body.messageId,
      });
      let finalReply = resMsg.outboundReply;
      if (resMsg.allowed && resMsg.reason !== "identity_bound" && deps?.runOmnichannelBotTurn) {
        const startedAt = Date.now();
        const chCfg = gw.findChannelConfig("zalo", groupId);
        const botId = chCfg?.botId || "enterprise-group-bot";
        const policy = getEnterpriseGovernanceStore().getBotRuntimePolicy(botId);
        const epoch = gw.getSessionEpoch("zalo", groupId);
        const sessionChannelId = `${groupId}${epoch > 0 ? ":e" + epoch : ""}`;
        try {
          const aiReply = await enqueueInLane("realtime_chat", () =>
            deps.runOmnichannelBotTurn!({
              botId,
              platform: "zalo",
              channelGroupId: sessionChannelId,
              senderEmail: resMsg.senderEmail,
              senderName: body.fromName || fromId,
              text: resMsg.sanitizedInboundText,
              effectiveTier: resMsg.effectiveTier,
            }),
          );
          recordExecutionTrace({
            sessionId: `zalo:${sessionChannelId}`,
            userId: resMsg.senderEmail || fromId,
            botId,
            modelProvider: "omnichannel-runtime",
            reasoningEffort: policy.reasoningEffort ?? "medium",
            stages: ["Context", "Prompt/Policy", "Think", "Outbound DLP"],
            tokenCount: Math.ceil((resMsg.sanitizedInboundText.length + (aiReply?.length ?? 0)) / 4),
            durationMs: Date.now() - startedAt,
            toolsInvoked: [],
          });
          if (aiReply && aiReply.trim()) {
            const gov = getEnterpriseGovernanceStore().getState();
            const outDlp = scanAndRedactText(aiReply.trim(), {
              dlpEnabled: gov.constitution.dlpEnabled,
              censorshipEnabled: gov.constitution.censorshipEnabled,
              forbiddenTopics: gov.constitution.forbiddenTopics,
              blockOnForbiddenTopic: false,
              auditActor: chCfg?.botName || "zalo-bot",
              auditAction: "enterprise.omnichannel_outbound_dlp",
            });
            finalReply = outDlp.sanitizedText;
            resMsg.outboundReply = finalReply;
          }
        } catch (err) {
          recordExecutionTrace({
            sessionId: `zalo:${sessionChannelId}`,
            userId: resMsg.senderEmail || fromId,
            botId,
            modelProvider: "omnichannel-runtime",
            reasoningEffort: policy.reasoningEffort ?? "medium",
            stages: ["Context", "Prompt/Policy", "Think"],
            tokenCount: 0,
            durationMs: Date.now() - startedAt,
            toolsInvoked: [],
            blockedReason: err instanceof Error ? err.message : "runtime_error",
          });
        }
      }
      if (finalReply) {
        void gw.dispatchZaloReply(body.workspaceId || process.env.OMB_SIGNIN_TENANT_SLUG || "default", groupId, finalReply, "group");
      }
      return json(res, 200, { ok: true, result: resMsg });
    }

    if (!path.startsWith("/api/enterprise/")) return PASS;
    if (requireEnterpriseVip(res, json)) return;

    const urlObj = new URL(req.url ?? "", "http://localhost");
    const store = getEnterpriseStateStore();

    // 6. POST /api/enterprise/voice-transcribe - Cross-device Whisper audio transcription (admin only, 12MB cap)
    if (method === "POST" && path === "/api/enterprise/voice-transcribe") {
      if (!auth?.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required" });
      }
      let body: unknown;
      try {
        body = await readBody(req, 16 * 1024 * 1024);
      } catch {
        return json(res, 413, { error: "File âm thanh quá lớn (tối đa 12MB)." });
      }
      const p = body as { audioBase64?: unknown; mimeType?: unknown; fileName?: unknown; language?: unknown };
      const rawB64 = typeof p?.audioBase64 === "string" ? p.audioBase64.trim() : "";
      if (!rawB64) {
        return json(res, 400, { error: "audioBase64 là bắt buộc." });
      }
      const cleanB64 = rawB64.includes(",") ? rawB64.split(",").pop() || "" : rawB64;
      if (!/^[A-Za-z0-9+/=\s]+$/.test(cleanB64)) {
        return json(res, 400, { error: "Chuỗi base64 âm thanh không hợp lệ." });
      }
      const audioBuf = Buffer.from(cleanB64, "base64");
      if (audioBuf.length === 0 || audioBuf.length > 12 * 1024 * 1024) {
        return json(res, 400, { error: "Dữ liệu âm thanh không hợp lệ hoặc vượt quá 12MB." });
      }

      const rawMime = typeof p?.mimeType === "string" ? p.mimeType.split(";")[0].trim().toLowerCase() : "audio/webm";
      const ALLOWED_MIMES = new Set([
        "audio/webm", "audio/mp4", "audio/m4a", "audio/x-m4a",
        "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg",
      ]);
      if (!ALLOWED_MIMES.has(rawMime)) {
        return json(res, 400, { error: `Định dạng âm thanh không được hỗ trợ (${rawMime}).` });
      }

      const resolved = deps?.resolveOpenAiKey?.() ?? {
        apiKey: process.env.OPENAI_API_KEY || process.env.OMB_OPENAI_API_KEY,
        baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      };
      const apiKey = resolved?.apiKey?.trim();
      if (!apiKey) {
        return json(res, 400, {
          error: "Chưa cấu hình OpenAI API Key (BYOK) trong Cài đặt để giải mã file ghi âm Whisper.",
          code: "OPENAI_KEY_REQUIRED",
        });
      }

      const baseUrl = (resolved?.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      const extMap: Record<string, string> = {
        "audio/webm": "webm",
        "audio/mp4": "mp4",
        "audio/m4a": "m4a",
        "audio/x-m4a": "m4a",
        "audio/mpeg": "mp3",
        "audio/mp3": "mp3",
        "audio/wav": "wav",
        "audio/x-wav": "wav",
        "audio/ogg": "ogg",
      };
      const ext = extMap[rawMime] || "webm";
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(audioBuf)], { type: rawMime }), `voice-sop.${ext}`);
      form.append("model", "whisper-1");
      form.append("language", typeof p?.language === "string" && p.language.trim() ? p.language.trim().slice(0, 8) : "vi");

      const doFetch = deps?.fetchImpl ?? fetch;
      try {
        const resp = await doFetch(`${baseUrl}/audio/transcriptions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
          signal: AbortSignal.timeout(60_000),
        });
        if (!resp.ok) {
          const errTxt = await resp.text().catch(() => "");
          return json(res, 502, { error: `Whisper API trả lỗi HTTP ${resp.status}: ${errTxt.slice(0, 180)}` });
        }
        const data = (await resp.json()) as { text?: unknown };
        const text = typeof data?.text === "string" ? data.text.trim() : "";
        try {
          const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
          getWorkspaceAuditLedger().append("default", actor, "enterprise.voice_transcribed", {
            bytes: audioBuf.length,
            mimeType: rawMime,
            chars: text.length,
          });
        } catch {
          // Non-fatal
        }
        return json(res, 200, { success: true, text });
      } catch (err) {
        return json(res, 502, { error: err instanceof Error ? err.message : "Không thể kết nối Whisper API" });
      }
    }

    // 5. GET /api/enterprise/architecture-scan - Real workspace readiness scan (/21)
    if (method === "GET" && path === "/api/enterprise/architecture-scan") {
      const ws = url.searchParams.get("workspaceId")?.trim() || "default";
      const state = store.getState(ws);
      const pillars = state.contextVault?.pillars ?? {};
      const canonicalKeys = ["brand_voice", "customer_avatar", "offer_breakdown", "competitive_positioning", "sales_process", "case_studies", "sops", "industry_context"];
      const filledPillars = canonicalKeys.filter((k) => typeof pillars[k] === "string" && pillars[k].trim().length > 0).length;
      const hasToc = Boolean(state.tocDiagnosis && typeof state.tocDiagnosis === "object");
      const hasMargin = typeof state.marginGuard?.minThresholdPct === "number" && typeof state.marginGuard?.maxDiscountPct === "number";
      const pulseCfg = getPulseScheduler().getConfig();
      const hasPulseSchedule = Boolean(pulseCfg.enabled || state.fridayPulse?.webhookUrl || pulseCfg.zaloToId);
      const stats = deps?.getEnterpriseStats?.() ?? { enterpriseBotsCount: 0, totalBotsCount: 0 };
      const evaluatedBots = Object.keys(state.autonomyProfiles ?? {}).length;

      const checks = [
        { id: "vault", label: `Két Sắt Ngữ Cảnh (${filledPillars}/8 trụ cột)`, passed: filledPillars >= 4, points: Math.min(6, Math.round((filledPillars / 8) * 6)) },
        { id: "toc", label: "Chẩn đoán Điểm Nghẽn TOC", passed: hasToc, points: hasToc ? 3 : 0 },
        { id: "margin", label: `Cầu dao Margin Guard (${state.marginGuard?.minThresholdPct ?? 18}% / ${state.marginGuard?.maxDiscountPct ?? 15}%)`, passed: hasMargin, points: hasMargin ? 3 : 0 },
        { id: "bots", label: `Nhân Sự Số Enterprise (${stats.enterpriseBotsCount} bot)`, passed: stats.enterpriseBotsCount > 0, points: stats.enterpriseBotsCount > 0 ? 4 : 0 },
        { id: "pulse", label: "Lịch Nhịp Thở 17:00 / Webhook / Zalo", passed: hasPulseSchedule, points: hasPulseSchedule ? 3 : 0 },
        { id: "autonomy", label: `Sát hạch Tự trị (${evaluatedBots} bot đã kiểm định)`, passed: evaluatedBots > 0, points: evaluatedBots > 0 ? 2 : 0 },
      ];
      const totalScore = checks.reduce((acc, c) => acc + c.points, 0);
      return json(res, 200, { success: true, totalScore, maxScore: 21, checks, stats });
    }

    // 1. GET /api/enterprise/state
    if (method === "GET" && path === "/api/enterprise/state") {
      const ws = urlObj.searchParams.get("workspaceId") || "default";
      const state = store.getState(ws);
      const livePulse = getBusinessPulseEngine().getDailyPulse(ws);
      return json(res, 200, { success: true, state, livePulse });
    }

    // 2. PUT /api/enterprise/state
    if (method === "PUT" && path === "/api/enterprise/state") {
      if (!auth?.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required to update enterprise state" });
      }
      let body: unknown;
      try {
        body = await readBody(req, 524_288);
      } catch {
        return json(res, 400, { error: "expected JSON body within 512KB" });
      }
      const parsed = body as { workspaceId?: unknown } & EnterpriseStatePatch;
      const ws = typeof parsed?.workspaceId === "string" && parsed.workspaceId.trim() ? parsed.workspaceId.trim() : "default";
      const { workspaceId: _ws, ...patch } = parsed ?? {};
      const next = store.updateState(ws, patch);
      if (patch.contextVault || patch.marginGuard || patch.architectureAssessment) {
        try {
          const actor = (auth.kind === "session" ? auth.session.email : undefined) || "service";
          getWorkspaceAuditLedger().append(ws, actor, "enterprise.state.updated", {
            sections: Object.keys(patch),
          });
        } catch {
          // Non-fatal
        }
      }
      return json(res, 200, { success: true, state: next });
    }

    // 3. POST /api/enterprise/margin-guard/approve
    if (method === "POST" && path === "/api/enterprise/margin-guard/approve") {
      if (!auth?.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required to approve margin exceptions" });
      }
      let body: unknown;
      try {
        body = await readBody(req, 16_384);
      } catch {
        return json(res, 400, { error: "expected JSON body" });
      }
      const p = body as {
        workspaceId?: unknown;
        messageId?: unknown;
        note?: unknown;
        proposedPrice?: unknown;
        directCosts?: unknown;
        marginPct?: unknown;
      };
      const ws = typeof p?.workspaceId === "string" && p.workspaceId.trim() ? p.workspaceId.trim() : "default";
      const messageId = typeof p?.messageId === "string" && p.messageId.trim() ? p.messageId.trim() : `manual_${Date.now()}`;
      const approvedBy = (auth.kind === "session" ? auth.session.email : undefined) || "founder";
      const record = {
        approvedAt: new Date().toISOString(),
        approvedBy,
        ...(typeof p?.note === "string" ? { note: p.note.slice(0, 500) } : {}),
        ...(typeof p?.proposedPrice === "number" ? { proposedPrice: p.proposedPrice } : {}),
        ...(typeof p?.directCosts === "number" ? { directCosts: p.directCosts } : {}),
        ...(typeof p?.marginPct === "number" ? { marginPct: p.marginPct } : {}),
      };
      const next = store.recordMarginApproval(ws, messageId, record);
      try {
        getWorkspaceAuditLedger().append(ws, approvedBy, "enterprise.margin_exception_approved", {
          messageId,
          ...record,
        });
      } catch {
        // Non-fatal
      }
      return json(res, 200, { success: true, state: next, approval: record });
    }

    // 4. POST /api/enterprise/friday-pulse/send
    if (method === "POST" && path === "/api/enterprise/friday-pulse/send") {
      if (!auth?.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required to dispatch executive pulse" });
      }
      let body: unknown;
      try {
        body = await readBody(req, 65_536);
      } catch {
        return json(res, 400, { error: "expected JSON body" });
      }
      const p = body as {
        workspaceId?: unknown;
        webhookUrl?: unknown;
        markdown?: unknown;
        weekDisplay?: unknown;
        dispatchZalo?: unknown;
      };
      const ws = typeof p?.workspaceId === "string" && p.workspaceId.trim() ? p.workspaceId.trim() : "default";
      const weekDisplay = typeof p?.weekDisplay === "string" ? p.weekDisplay : "";
      const markdown = typeof p?.markdown === "string" ? p.markdown : "";
      const webhookRaw = typeof p?.webhookUrl === "string" ? p.webhookUrl.trim() : "";

      let webhookDelivered = false;
      let webhookError: string | undefined;
      if (webhookRaw) {
        const safeUrl = isSafeWebhookUrl(webhookRaw);
        if (!safeUrl) {
          return json(res, 400, { error: "Webhook URL phải là HTTPS công khai hợp lệ (chặn localhost/LAN)." });
        }
        try {
          const resp = await fetch(safeUrl, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(7_000),
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text: markdown,
              content: markdown,
              source: "RAI2_ENTERPRISE_FRIDAY_PULSE",
              workspaceId: ws,
              week: weekDisplay,
            }),
          });
          webhookDelivered = resp.ok;
          if (!resp.ok) webhookError = `HTTP ${resp.status}`;
        } catch (err) {
          webhookError = err instanceof Error ? err.message : "Webhook delivery failed";
        }
      }

      let zaloDispatched = false;
      if (p?.dispatchZalo === true) {
        try {
          const results = await getPulseScheduler().dispatchNow([ws]);
          zaloDispatched = results.some((r) => r.zaloSent);
        } catch {
          // Non-fatal
        }
      }

      const nowIso = new Date().toISOString();
      const next = store.updateState(ws, {
        fridayPulse: {
          ...(webhookRaw ? { webhookUrl: webhookRaw } : {}),
          ...(webhookDelivered || zaloDispatched ? { lastSentAt: nowIso, lastSentWeek: weekDisplay } : {}),
          ...(weekDisplay ? { reviewedWeek: weekDisplay } : {}),
        },
      });
      try {
        const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
        getWorkspaceAuditLedger().append(ws, actor, "enterprise.friday_pulse_sent", {
          weekDisplay,
          webhookDelivered,
          zaloDispatched,
        });
      } catch {
        // Non-fatal
      }

      return json(res, 200, {
        success: webhookRaw ? webhookDelivered || zaloDispatched : true,
        webhookDelivered,
        zaloDispatched,
        ...(webhookError ? { error: webhookError } : {}),
        state: next,
      });
    }

    // 5. POST /api/enterprise/autonomy/record
    if (method === "POST" && path === "/api/enterprise/autonomy/record") {
      if (!auth?.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required to modify bot autonomy tier" });
      }
      let body: unknown;
      try {
        body = await readBody(req, 65_536);
      } catch {
        return json(res, 400, { error: "expected JSON body" });
      }
      const p = body as {
        workspaceId?: unknown;
        botId?: unknown;
        profile?: unknown;
        promoteToTier?: unknown;
      };
      const ws = typeof p?.workspaceId === "string" && p.workspaceId.trim() ? p.workspaceId.trim() : "default";
      const botId = typeof p?.botId === "string" && p.botId.trim() ? p.botId.trim() : "";
      if (!botId || !p?.profile || typeof p.profile !== "object") {
        return json(res, 400, { error: "botId and profile object are required" });
      }
      const next = store.updateState(ws, {
        autonomyProfiles: { [botId]: p.profile },
      });
      const tier = String((p.profile as { currentTier?: unknown }).currentTier ?? "");
      let evalResult = null;
      let promotionResult = null;
      if (tier === "TIER_2_COPILOT" || tier === "TIER_3_AUTONOMOUS" || Array.isArray((p as { interactions?: unknown }).interactions)) {
        try {
          const runner = getEvalsRunner();
          const gate = getPromotionGate();
          const reqInteractions = Array.isArray((p as { interactions?: unknown }).interactions)
            ? ((p as { interactions: BotSampleInteraction[] }).interactions)
            : undefined;
          const fetched = deps?.getBotInteractions?.(botId);
          const botName = fetched?.botName || String((p.profile as { botName?: unknown }).botName ?? botId);
          const interactions = reqInteractions && reqInteractions.length > 0 ? reqInteractions : (fetched?.interactions ?? []);
          evalResult = runner.evaluateBot(botId, botName, interactions, fetched?.systemPrompt ?? "");
          const actorName = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
          promotionResult = gate.evaluateAndPromote(evalResult, ws, actorName);
        } catch {
          // Non-fatal
        }
      }
      try {
        const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
        getWorkspaceAuditLedger().append(ws, actor, "enterprise.autonomy_updated", {
          botId,
          tier,
        });
      } catch {
        // Non-fatal
      }
      return json(res, 200, { success: true, state: next, evalResult, promotionResult });
    }

    const rejectOffboardedSession = (): boolean => {
      if (auth?.kind !== "session" || !auth.session.email) return false;
      const email = auth.session.email.trim().toLowerCase();
      const emp = getEnterpriseGovernanceStore().getState().employees[email];
      if (emp && emp.status === "offboarded") {
        try {
          getWorkspaceAuditLedger().append("default", email, "enterprise.offboarded_api_blocked", { path });
        } catch {}
        json(res, 403, { error: "employee_offboarded" });
        return true;
      }
      return false;
    };

    // ── Phase 1: Enterprise Governance, ABAC, Provisioning, DLP & Audit Trail ──
    if (method === "GET" && path === "/api/enterprise/governance") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const full = getEnterpriseGovernanceStore().getState();
      if (auth.scopes.includes("admin")) {
        return json(res, 200, { governance: full });
      }
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const selfEmp = actorEmail ? full.employees[actorEmail] : undefined;
      return json(res, 200, {
        governance: {
          ...full,
          employees: selfEmp && actorEmail ? { [actorEmail]: selfEmp } : {},
        },
      });
    }

    if (method === "PUT" && path === "/api/enterprise/governance") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as Record<string, unknown>;
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const next = getEnterpriseGovernanceStore().updateGovernance(
        {
          constitution: (body.constitution as Record<string, unknown> | undefined) as Parameters<ReturnType<typeof getEnterpriseGovernanceStore>["updateGovernance"]>[0]["constitution"],
          zoneDataTiers: body.zoneDataTiers as Record<string, DataClassificationTier> | undefined,
          employeeUpdates: body.employeeUpdates as Parameters<ReturnType<typeof getEnterpriseGovernanceStore>["updateGovernance"]>[0]["employeeUpdates"],
        },
        actor,
      );
      return json(res, 200, { success: true, governance: next });
    }

    if (method === "POST" && path === "/api/enterprise/employees/provision") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        employees?: Array<{
          email: string;
          name?: string;
          role?: EmployeeRole;
          zone?: string;
          maxDataTier?: DataClassificationTier;
          personalBotId?: string;
          personalBotName?: string;
        }>;
        email?: string;
        name?: string;
        role?: EmployeeRole;
        zone?: string;
        maxDataTier?: DataClassificationTier;
      };
      const items = Array.isArray(body.employees)
        ? body.employees.slice(0, 20)
        : body.email
          ? [{ email: body.email, name: body.name, role: body.role, zone: body.zone, maxDataTier: body.maxDataTier }]
          : [];
      if (items.length === 0) {
        return json(res, 400, { error: "email or employees[] is required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      if (body.email?.trim().toLowerCase() === actor.trim().toLowerCase()) {
        return json(res, 400, { error: "self_offboard_forbidden" });
      }
      const storeGov = getEnterpriseGovernanceStore();
      const provisioned = items
        .filter((item) => typeof item.email === "string" && item.email.includes("@"))
        .map((item) => {
          const role: EmployeeRole = item.role && item.role in ROLE_DEFAULT_MAX_TIER ? item.role : "member";
          const empName = item.name || item.email.split("@")[0]!;
          const desiredBotName = item.personalBotName || `Trợ lý ${empName}`;
          const existing = storeGov.getState().employees[item.email.trim().toLowerCase()];
          let botId = item.personalBotId ?? existing?.personalBotId;
          let botName = existing?.personalBotName ?? desiredBotName;
          if (botId && existing?.status === "offboarded" && deps?.reactivatePersonalBot) {
            deps.reactivatePersonalBot(botId, item.email.trim().toLowerCase());
          }
          if (!botId && deps?.provisionPersonalBot) {
            const created = deps.provisionPersonalBot({
              email: item.email.trim().toLowerCase(),
              name: empName,
              zone: item.zone,
              botName: desiredBotName,
              namespace: `work-context/${item.email.trim().toLowerCase()}`,
            });
            if (created) {
              botId = created.id;
              botName = created.name;
            }
          }
          return storeGov.upsertEmployee(
            {
              email: item.email,
              name: empName,
              role,
              zone: item.zone,
              maxDataTier: item.maxDataTier ?? ROLE_DEFAULT_MAX_TIER[role],
              personalBotId: botId,
              personalBotName: botName,
            },
            actor,
          );
        });
      return json(res, 200, { success: true, provisioned, governance: storeGov.getState() });
    }

    if (method === "POST" && path === "/api/enterprise/employees/offboard") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { email?: string; successorEmail?: string; workSummary?: string };
      if (!body.email || !body.email.includes("@")) {
        return json(res, 400, { error: "valid email is required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const storeGov = getEnterpriseGovernanceStore();
      const offboarded = storeGov.offboardEmployee(body.email, actor);
      if (!offboarded) return json(res, 404, { error: "employee not found" });
      if (offboarded.personalBotId && deps?.offboardPersonalBot) {
        deps.offboardPersonalBot(offboarded.personalBotId);
      }
      const handover = getEnterpriseBrainStore().recordOffboardingHandover(
        {
          departedEmail: offboarded.email,
          departedName: offboarded.name,
          zone: offboarded.zone || "all",
          successorEmail: body.successorEmail,
          workSummary: body.workSummary || "",
          preservedWorkNamespace: offboarded.namespaces.workContext,
          purgedPrivateNamespace: offboarded.namespaces.privatePersonal,
        },
        actor,
      );
      getEnterpriseOmnichannelGateway().revokeBindingsForEmployee(offboarded.email, actor);
      const teamOrch = getEnterpriseTeamOrchestrator();
      for (const t of Object.values(teamOrch.getState().workItems)) {
        if (
          t.status !== "completed" &&
          t.status !== "approved" &&
          ((offboarded.personalBotId && t.assignedBotId === offboarded.personalBotId) ||
            t.createdBy.toLowerCase() === offboarded.email.toLowerCase())
        ) {
          teamOrch.createEscalation(
            {
              kind: "blocker",
              title: `Cần bàn giao việc của nhân sự nghỉ việc: ${t.title}`,
              summaryLines: [
                `Nhân sự ${offboarded.name} (${offboarded.email}) vừa bị thu hồi quyền.`,
                `Đầu việc đang ở trạng thái ${t.status} (${t.progressPct}%).`,
                "Cần Trưởng phòng chỉ định nhân sự / AI kế nhiệm.",
              ],
              zone: t.zone,
              relatedTaskId: t.id,
              assignedToEmail: body.successorEmail,
            },
            actor,
          );
        }
      }
      return json(res, 200, { success: true, employee: offboarded, handover, governance: storeGov.getState() });
    }

    if (method === "POST" && path === "/api/enterprise/dlp/test") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const body = (await readBody(req)) as { text?: string; blockOnForbiddenTopic?: boolean };
      const gov = getEnterpriseGovernanceStore().getState();
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const result = scanAndRedactText(String(body.text ?? "").slice(0, 50_000), {
        dlpEnabled: gov.constitution.dlpEnabled,
        censorshipEnabled: gov.constitution.censorshipEnabled,
        forbiddenTopics: gov.constitution.forbiddenTopics,
        blockOnForbiddenTopic: body.blockOnForbiddenTopic === true,
        auditActor: actor,
        auditAction: "enterprise.dlp_policy_test",
      });
      return json(res, 200, { result });
    }

    if (method === "GET" && path === "/api/enterprise/audit-trail") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const actor = url.searchParams.get("actor") ?? undefined;
      const action = url.searchParams.get("action") ?? undefined;
      const q = url.searchParams.get("q") ?? undefined;
      const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50));
      const trail = getEnterpriseGovernanceStore().queryAuditTrail({ actor, action, q, limit });
      return json(res, 200, trail);
    }

    // ── Phase 2: Org Decision Ledger, Knowledge Flywheel, Handover & Onboarding Brief ──
    if (method === "GET" && path === "/api/enterprise/brain") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const isAdmin = auth.scopes.includes("admin");
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = actorEmail ? getEnterpriseGovernanceStore().getState().employees[actorEmail] : undefined;
      const brain = getEnterpriseBrainStore().getScopedState({
        isAdmin,
        employeeZone: emp?.zone,
        employeeEmail: actorEmail,
      });
      return json(res, 200, { brain });
    }

    if (method === "POST" && path === "/api/enterprise/decisions/propose") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { title?: string; summary?: string; scopeZone?: string; effectiveFrom?: string; autoApprove?: boolean };
      if (!body.title?.trim() || !body.summary?.trim()) {
        return json(res, 400, { error: "title and summary are required" });
      }
      if (rejectOffboardedSession()) return;
      const isAdmin = auth.scopes.includes("admin");
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || (isAdmin ? "admin" : "employee");
      const emp = auth.kind === "session" && auth.session.email ? getEnterpriseGovernanceStore().getState().employees[auth.session.email.toLowerCase()] : undefined;
      if (!isAdmin && body.scopeZone && body.scopeZone.trim().toLowerCase() !== "all") {
        if (emp?.zone && emp.zone.trim().toLowerCase() !== body.scopeZone.trim().toLowerCase()) {
          return json(res, 403, { error: "cross_zone_propose_denied" });
        }
      }
      const canAuto = Boolean(body.autoApprove && isAdmin);
      const rec = getEnterpriseBrainStore().proposeDecision(
        { title: body.title, summary: body.summary, scopeZone: body.scopeZone, effectiveFrom: body.effectiveFrom, autoApprove: canAuto },
        actor,
      );
      const brain = getEnterpriseBrainStore().getScopedState({ isAdmin, employeeZone: emp?.zone, employeeEmail: actor.toLowerCase() });
      return json(res, 200, { success: true, decision: rec, brain });
    }

    if (method === "POST" && path === "/api/enterprise/decisions/review") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { id?: string; status?: PromotionStatus };
      if (!body.id || !body.status || !["proposed", "approved", "deprecated"].includes(body.status)) {
        return json(res, 400, { error: "valid id and status are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const updated = getEnterpriseBrainStore().reviewDecision(body.id, body.status, actor);
      if (!updated) return json(res, 404, { error: "decision not found" });
      return json(res, 200, { success: true, decision: updated, brain: getEnterpriseBrainStore().getState() });
    }

    if (method === "POST" && path === "/api/enterprise/knowledge/propose") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { kind?: KnowledgeKind; title?: string; content?: string; scopeZone?: string; autoApprove?: boolean; preloadMode?: "preload" | "on_demand" };
      if (!body.title?.trim() || !body.content?.trim()) {
        return json(res, 400, { error: "title and content are required" });
      }
      if (rejectOffboardedSession()) return;
      const isAdmin = auth.scopes.includes("admin");
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || (isAdmin ? "admin" : "employee");
      const emp = auth.kind === "session" && auth.session.email ? getEnterpriseGovernanceStore().getState().employees[auth.session.email.toLowerCase()] : undefined;
      if (!isAdmin && body.scopeZone && body.scopeZone.trim().toLowerCase() !== "all") {
        if (emp?.zone && emp.zone.trim().toLowerCase() !== body.scopeZone.trim().toLowerCase()) {
          return json(res, 403, { error: "cross_zone_propose_denied" });
        }
      }
      const canAuto = Boolean(body.autoApprove && isAdmin);
      const entry = getEnterpriseBrainStore().proposeKnowledge(
        { kind: body.kind, title: body.title, content: body.content, scopeZone: body.scopeZone, autoApprove: canAuto },
        actor,
      );
      const brain = getEnterpriseBrainStore().getScopedState({ isAdmin, employeeZone: emp?.zone, employeeEmail: actor.toLowerCase() });
      return json(res, 200, { success: true, entry, brain });
    }

    if (method === "POST" && path === "/api/enterprise/knowledge/preload") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { id?: string; preloadMode?: "preload" | "on_demand" };
      if (!body.id || (body.preloadMode !== "preload" && body.preloadMode !== "on_demand")) {
        return json(res, 400, { error: "valid id and preloadMode are required" });
      }
      const updated = getEnterpriseBrainStore().setKnowledgePreloadMode(body.id, body.preloadMode);
      if (!updated) return json(res, 404, { error: "knowledge entry not found" });
      try { getEnterpriseMemoryIndex().setSemanticPreloadMode(body.id, body.preloadMode); } catch {}
      return json(res, 200, { success: true, entry: updated, brain: getEnterpriseBrainStore().getState() });
    }

    if (method === "POST" && path === "/api/enterprise/knowledge/review") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { id?: string; status?: PromotionStatus };
      if (!body.id || !body.status || !["proposed", "approved", "deprecated"].includes(body.status)) {
        return json(res, 400, { error: "valid id and status are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const updated = getEnterpriseBrainStore().reviewKnowledge(body.id, body.status, actor);
      if (!updated) return json(res, 404, { error: "knowledge entry not found" });
      return json(res, 200, { success: true, entry: updated, brain: getEnterpriseBrainStore().getState() });
    }

    if (method === "GET" && path === "/api/enterprise/onboarding-brief") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const isAdmin = auth.scopes.includes("admin");
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = actorEmail ? getEnterpriseGovernanceStore().getState().employees[actorEmail] : undefined;
      const requestedZone = url.searchParams.get("zone") ?? undefined;
      const zone = isAdmin ? requestedZone : (emp?.zone || "all");
      const employeeEmail = url.searchParams.get("email") ?? undefined;
      const brief = getEnterpriseBrainStore().buildOnboardingBrief({ zone, employeeEmail });
      return json(res, 200, { brief });
    }

    if (method === "GET" && path === "/api/enterprise/export") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const payload = {
        exportedAt: new Date().toISOString(),
        exportedBy: actor,
        governance: getEnterpriseGovernanceStore().getState(),
        brain: getEnterpriseBrainStore().getState(),
        team: getEnterpriseTeamOrchestrator().getState(),
        omnichannel: getEnterpriseOmnichannelGateway().getStateMasked(),
      };
      getWorkspaceAuditLedger().append("default", actor, "enterprise.data_exported", {
        employees: Object.keys(payload.governance.employees).length,
        decisions: Object.keys(payload.brain.decisions).length,
        knowledge: Object.keys(payload.brain.knowledge).length,
        handovers: Object.keys(payload.brain.handovers).length,
      });
      return json(res, 200, payload);
    }

    // â”€â”€ Phase 3: Hierarchical Team Orchestration, DAG Workflows & Proactive Escalations â”€â”€
    const getTeamActor = () => {
      const isAdmin = Boolean(auth?.scopes.includes("admin"));
      const actorEmail = (auth?.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = actorEmail ? getEnterpriseGovernanceStore().getState().employees[actorEmail] : undefined;
      const canApprove = isAdmin || emp?.role === "manager" || emp?.role === "owner";
      const actor = actorEmail || (isAdmin ? "admin" : "employee");
      return { isAdmin, actorEmail, emp, canApprove, actor };
    };
    const scopedTeam = (ctx: ReturnType<typeof getTeamActor>) =>
      getEnterpriseTeamOrchestrator().getScopedState({
        isAdmin: ctx.isAdmin,
        employeeZone: ctx.emp?.zone,
        employeeEmail: ctx.actorEmail,
      });
    const hasZoneAccess = (ctx: ReturnType<typeof getTeamActor>, targetZone?: string): boolean => {
      if (ctx.isAdmin) return true;
      if (!targetZone || targetZone.trim().toLowerCase() === "all") return true;
      return matchesZone(targetZone, ctx.emp?.zone);
    };

    if (method === "GET" && path === "/api/enterprise/team") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      return json(res, 200, { team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/tasks") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as {
        title?: string;
        description?: string;
        zone?: string;
        priority?: WorkPriority;
        assignedBotId?: string;
        assignedBotName?: string;
        leadBotId?: string;
        parentTaskId?: string;
        dependsOnTaskIds?: string[];
        dueAt?: number;
        subtasks?: Array<{ title: string; description?: string; assignedBotId: string; assignedBotName?: string }>;
      };
      const orch = getEnterpriseTeamOrchestrator();
      if (body.parentTaskId && Array.isArray(body.subtasks) && body.subtasks.length > 0) {
        const parent = orch.getState().workItems[body.parentTaskId];
        if (!parent) return json(res, 404, { error: "parent task not found" });
        if (!hasZoneAccess(ctx, parent.zone)) return json(res, 403, { error: "cross_zone_denied" });
        const created = orch.delegateSubtasks(body.parentTaskId, body.subtasks, ctx.actor);
        return json(res, 200, { success: true, subtasks: created, team: scopedTeam(ctx) });
      }
      if (!body.title?.trim() || !body.assignedBotId?.trim()) {
        return json(res, 400, { error: "title and assignedBotId are required" });
      }
      if (!hasZoneAccess(ctx, body.zone)) return json(res, 403, { error: "cross_zone_denied" });
      const depIds = Array.isArray(body.dependsOnTaskIds) ? body.dependsOnTaskIds : undefined;
      if (depIds && depIds.length > 0) {
        const items = orch.getState().workItems;
        for (const depId of depIds) {
          const depTask = items[depId];
          if (depTask && !hasZoneAccess(ctx, depTask.zone)) {
            return json(res, 403, { error: "cross_zone_denied" });
          }
        }
      }
      const task = orch.createTask(
        {
          title: body.title,
          description: body.description,
          zone: body.zone,
          priority: body.priority,
          assignedBotId: body.assignedBotId,
          assignedBotName: body.assignedBotName,
          leadBotId: body.leadBotId,
          parentTaskId: body.parentTaskId,
          dependsOnTaskIds: depIds,
          dueAt: body.dueAt,
        },
        ctx.actor,
      );
      return json(res, 200, { success: true, task, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/tasks/steer") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as { taskId?: string; action?: "steer" | "cancel"; note?: string };
      if (!body.taskId || (body.action !== "steer" && body.action !== "cancel")) {
        return json(res, 400, { error: "taskId and action (steer|cancel) are required" });
      }
      const orch = getEnterpriseTeamOrchestrator();
      const target = orch.getState().workItems[body.taskId];
      if (!target) return json(res, 404, { error: "task not found" });
      if (!hasZoneAccess(ctx, target.zone)) return json(res, 403, { error: "cross_zone_denied" });
      const updated = orch.steerOrCancelTask(body.taskId, body.action, body.note ?? "", ctx.actor);
      return json(res, 200, { success: true, task: updated, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/tasks/review") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as {
        taskId?: string;
        action?: "progress" | "approved" | "rejected";
        status?: WorkItemStatus;
        progressPct?: number;
        blockerReason?: string;
        deliverable?: string;
        notes?: string;
      };
      if (!body.taskId) return json(res, 400, { error: "taskId is required" });
      const orch = getEnterpriseTeamOrchestrator();
      const target = orch.getState().workItems[body.taskId];
      if (!target) return json(res, 404, { error: "task not found" });
      if (!hasZoneAccess(ctx, target.zone)) return json(res, 403, { error: "cross_zone_denied" });
      if (body.action === "approved" || body.action === "rejected") {
        if (!ctx.canApprove) return json(res, 403, { error: "manager_or_admin_required_to_review" });
        const updated = orch.reviewTeamTask(body.taskId, body.action, body.notes ?? "", ctx.actor);
        return json(res, 200, { success: true, task: updated, team: scopedTeam(ctx) });
      }
      const updated = orch.updateTaskProgress(
        body.taskId,
        { status: body.status, progressPct: body.progressPct, blockerReason: body.blockerReason, deliverable: body.deliverable },
        ctx.actor,
      );
      return json(res, 200, { success: true, task: updated, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/workflows") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as {
        name?: string;
        description?: string;
        scopeZone?: string;
        trigger?: "manual" | "schedule" | "event";
        maxHops?: number;
        budgetCapUsd?: number;
        steps?: DagWorkflowStep[];
        publish?: boolean;
      };
      if (!body.name?.trim() || !Array.isArray(body.steps) || body.steps.length === 0) {
        return json(res, 400, { error: "name and steps[] are required" });
      }
      const orch = getEnterpriseTeamOrchestrator();
      const workflow = orch.createDagWorkflow(
        {
          name: body.name,
          description: body.description,
          scopeZone: body.scopeZone,
          trigger: body.trigger,
          maxHops: body.maxHops,
          budgetCapUsd: body.budgetCapUsd,
          steps: body.steps,
          publish: body.publish ?? true,
        },
        ctx.actor,
      );
      return json(res, 200, { success: true, workflow, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/workflows/run") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as {
        workflowId?: string;
        runId?: string;
        action?: "continue" | "approve" | "reject";
        notes?: string;
      };
      const orch = getEnterpriseTeamOrchestrator();
      if (body.runId) {
        const existingRun = orch.getState().dagRuns[body.runId];
        if (!existingRun) return json(res, 404, { error: "dag run not found" });
        if (!hasZoneAccess(ctx, existingRun.scopeZone)) return json(res, 403, { error: "cross_zone_denied" });
        if ((body.action === "approve" || body.action === "reject") && !ctx.canApprove) {
          return json(res, 403, { error: "manager_or_admin_required_to_approve" });
        }
        const run = await enqueueInLane("team_workflow", () => orch.advanceDagRunAsync(body.runId!, body.action ?? "continue", ctx.actor, body.notes, deps?.runDagAgentStep));
        return json(res, 200, { success: true, run, team: scopedTeam(ctx) });
      }
      if (!body.workflowId) return json(res, 400, { error: "workflowId or runId is required" });
      const wf = orch.getState().workflows[body.workflowId];
      if (!wf) return json(res, 404, { error: "workflow not found" });
      if (!hasZoneAccess(ctx, wf.scopeZone)) return json(res, 403, { error: "cross_zone_denied" });
      if (wf.status !== "published" && !ctx.isAdmin) {
        return json(res, 403, { error: "workflow_not_published" });
      }
      const wfId = body.workflowId;
      const run = await enqueueInLane("team_workflow", () => orch.startDagRunAsync(wfId, ctx.actor, deps?.runDagAgentStep));
      return json(res, 200, { success: true, run, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/escalations/resolve") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as { id?: string; decision?: "approved" | "reassigned" | "dismissed"; note?: string };
      if (!body.id || !body.decision || !["approved", "reassigned", "dismissed"].includes(body.decision)) {
        return json(res, 400, { error: "valid id and decision are required" });
      }
      const orch = getEnterpriseTeamOrchestrator();
      const targetEsc = orch.getState().escalations[body.id];
      if (!targetEsc) return json(res, 404, { error: "escalation not found" });
      if (!hasZoneAccess(ctx, targetEsc.zone)) return json(res, 403, { error: "cross_zone_denied" });
      if (!ctx.canApprove) return json(res, 403, { error: "manager_or_admin_required_to_resolve" });
      const card = orch.resolveEscalation(body.id, body.decision, ctx.actor, body.note);
      return json(res, 200, { success: true, escalation: card, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/reminders") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const ctx = getTeamActor();
      const body = (await readBody(req)) as {
        title?: string;
        schedule?: "hourly" | "daily_0900" | "daily_1700" | "weekly_mon";
        targetZone?: string;
        targetChannel?: "dashboard" | "group_chat";
        ianaTimezone?: string;
        workStartHour?: number;
        workEndHour?: number;
        ownerEmail?: string;
      };
      if (!body.title?.trim()) return json(res, 400, { error: "title is required" });
      const orch = getEnterpriseTeamOrchestrator();
      const reminder = orch.createReminder(
        {
          title: body.title,
          schedule: body.schedule,
          targetZone: body.targetZone,
          targetChannel: body.targetChannel,
          ianaTimezone: body.ianaTimezone,
          workStartHour: body.workStartHour,
          workEndHour: body.workEndHour,
          ownerEmail: body.ownerEmail,
        },
        ctx.actor,
      );
      return json(res, 200, { success: true, reminder, team: scopedTeam(ctx) });
    }

    if (method === "POST" && path === "/api/enterprise/team/sweep") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const ctx = getTeamActor();
      const orch = getEnterpriseTeamOrchestrator();
      const sweep = orch.runProactiveSweep(ctx.actor);
      return json(res, 200, { success: true, sweep, team: scopedTeam(ctx) });
    }

    // ── Phase 4: Omnichannel Group Chat (Zalo, Telegram, WhatsApp, Discord) ──
    if (method === "GET" && path === "/api/enterprise/omnichannel") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const isAdmin = auth.scopes.includes("admin");
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = actorEmail ? getEnterpriseGovernanceStore().getState().employees[actorEmail] : undefined;
      const omnichannel = getEnterpriseOmnichannelGateway().getScopedStateMasked({
        isAdmin,
        employeeZone: emp?.zone,
        employeeEmail: actorEmail,
      });
      return json(res, 200, { omnichannel });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/channels") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        id?: string;
        platform?: ChannelPlatform;
        name?: string;
        groupId?: string;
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
      };
      if (!body.platform || !body.name?.trim() || !body.groupId?.trim()) {
        return json(res, 400, { error: "platform, name, and groupId are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const channel = getEnterpriseOmnichannelGateway().upsertChannel(
        {
          id: body.id,
          platform: body.platform,
          name: body.name,
          groupId: body.groupId,
          botId: body.botId,
          botName: body.botName,
          scopeZone: body.scopeZone,
          maxChannelTier: body.maxChannelTier,
          allowExternalGuests: body.allowExternalGuests,
          topicId: body.topicId,
          replyMode: body.replyMode,
          botMentions: body.botMentions,
          pairingMode: body.pairingMode,
          telegramBotToken: body.telegramBotToken,
          discordWebhookUrl: body.discordWebhookUrl,
          webhookSecret: body.webhookSecret,
          enabled: body.enabled,
        },
        actor,
      );
      return json(res, 200, { success: true, channel, omnichannel: getEnterpriseOmnichannelGateway().getStateMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/bind/request") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const body = (await readBody(req)) as { employeeEmail?: string; platform?: ChannelPlatform };
      const isAdmin = auth.scopes.includes("admin");
      const sessionEmail = auth.kind === "session" ? auth.session.email : undefined;
      const targetEmail = isAdmin && body.employeeEmail ? body.employeeEmail : sessionEmail;
      if (!targetEmail || !targetEmail.includes("@") || !body.platform) {
        return json(res, 400, { error: "valid employeeEmail and platform are required" });
      }
      const challenge = getEnterpriseOmnichannelGateway().issueBindingOtp(targetEmail, body.platform, sessionEmail || "admin");
      return json(res, 200, { success: true, challenge, omnichannel: getEnterpriseOmnichannelGateway().getStateMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/bind/verify") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const body = (await readBody(req)) as { code?: string; externalUserId?: string; externalDisplayName?: string };
      if (!body.code || !body.externalUserId) {
        return json(res, 400, { error: "code and externalUserId are required" });
      }
      const binding = getEnterpriseOmnichannelGateway().verifyBindingOtp(body.code, body.externalUserId, body.externalDisplayName);
      if (!binding) return json(res, 400, { error: "invalid_or_expired_otp" });
      return json(res, 200, { success: true, binding, omnichannel: getEnterpriseOmnichannelGateway().getStateMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/bind/revoke") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const body = (await readBody(req)) as { platform?: ChannelPlatform; externalUserId?: string };
      if (!body.platform || !body.externalUserId) {
        return json(res, 400, { error: "platform and externalUserId are required" });
      }
      const isAdmin = auth.scopes.includes("admin");
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const gw = getEnterpriseOmnichannelGateway();
      const state = gw.getStateMasked();
      const existing = state.bindings[`${body.platform}:${body.externalUserId.trim()}`];
      if (!existing) return json(res, 404, { error: "binding not found" });
      if (!isAdmin && existing.employeeEmail.toLowerCase() !== actorEmail) {
        return json(res, 403, { error: "forbidden_revoke_other_employee" });
      }
      gw.revokeSingleBinding(body.platform, body.externalUserId, actorEmail || "admin");
      const emp = actorEmail ? getEnterpriseGovernanceStore().getState().employees[actorEmail] : undefined;
      return json(res, 200, {
        success: true,
        omnichannel: gw.getScopedStateMasked({ isAdmin, employeeZone: emp?.zone, employeeEmail: actorEmail }),
      });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/ingest") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      if (!auth.scopes.includes("admin")) {
        return json(res, 403, { error: "admin scope required for manual omnichannel simulation" });
      }
      const body = (await readBody(req)) as {
        platform?: ChannelPlatform;
        channelGroupId?: string;
        topicId?: string;
        isReplyToBot?: boolean;
        externalUserId?: string;
        externalDisplayName?: string;
        messageText?: string;
        botMaxTier?: DataClassificationTier;
        replyToExternalId?: string;
      };
      if (!body.platform || !body.channelGroupId || !body.externalUserId || !body.messageText?.trim()) {
        return json(res, 400, { error: "platform, channelGroupId, externalUserId, and messageText are required" });
      }
      const result = getEnterpriseOmnichannelGateway().processInboundMessage({
        platform: body.platform,
        channelGroupId: body.channelGroupId,
        topicId: body.topicId,
        isReplyToBot: Boolean(body.isReplyToBot),
        externalUserId: body.externalUserId,
        externalDisplayName: body.externalDisplayName,
        messageText: body.messageText,
        botMaxTier: body.botMaxTier,
        replyToExternalId: body.replyToExternalId,
      });
      const isAdmin = auth.scopes.includes("admin");
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = actorEmail ? getEnterpriseGovernanceStore().getState().employees[actorEmail] : undefined;
      return json(res, 200, {
        success: result.allowed,
        result,
        omnichannel: getEnterpriseOmnichannelGateway().getScopedStateMasked({
          isAdmin,
          employeeZone: emp?.zone,
          employeeEmail: actorEmail,
        }),
      });
    }

    // ── Phase 5: Per-Tenant Envelope Encryption, Key Rotation, Open Export & CEO Console ──

    if (method === "POST" && path === "/api/enterprise/omnichannel/pairing/review") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { requestId?: string; decision?: "approved" | "rejected" };
      if (!body.requestId || (body.decision !== "approved" && body.decision !== "rejected")) {
        return json(res, 400, { error: "requestId and decision (approved|rejected) are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const updated = getEnterpriseOmnichannelGateway().approvePairingRequest(body.requestId, body.decision, actor);
      if (!updated) return json(res, 404, { error: "pairing request not found" });
      return json(res, 200, { success: true, request: updated, omnichannel: getEnterpriseOmnichannelGateway().getStateMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/contacts/block") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { platform?: ChannelPlatform; externalUserId?: string; displayName?: string; blocked?: boolean };
      const platform = body.platform;
      if ((platform !== "telegram" && platform !== "zalo" && platform !== "discord" && platform !== "whatsapp") || !body.externalUserId?.trim()) {
        return json(res, 400, { error: "valid platform and externalUserId are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const contact = getEnterpriseOmnichannelGateway().blockChannelContact(platform, body.externalUserId, body.displayName, body.blocked !== false, actor);
      return json(res, 200, { success: true, contact, omnichannel: getEnterpriseOmnichannelGateway().getStateMasked() });
    }

    if (method === "GET" && path === "/api/enterprise/omnichannel/sessions") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const gw = getEnterpriseOmnichannelGateway();
      const masked = gw.getStateMasked();
      const sessions = Object.values(masked.channels).map((ch) => ({
        id: ch.id,
        platform: ch.platform,
        groupId: ch.groupId,
        topicId: ch.topicId,
        groupName: ch.name,
        botName: ch.botName,
        epoch: gw.getSessionEpoch(ch.platform, ch.groupId, ch.topicId),
      }));
      return json(res, 200, { sessions, sessionEpochs: masked.sessionEpochs ?? {} });
    }

    if (method === "POST" && path === "/api/enterprise/omnichannel/sessions/reset") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { platform?: ChannelPlatform; groupId?: string; topicId?: string };
      const platform = body.platform;
      if ((platform !== "telegram" && platform !== "zalo" && platform !== "discord" && platform !== "whatsapp") || !body.groupId?.trim()) {
        return json(res, 400, { error: "valid platform and groupId are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const epoch = getEnterpriseOmnichannelGateway().resetChannelSession(platform, body.groupId, body.topicId, actor);
      return json(res, 200, { success: true, epoch, omnichannel: getEnterpriseOmnichannelGateway().getStateMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/team/delegation-links") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { sourceBotId?: string; targetBotIds?: string[] };
      if (!body.sourceBotId?.trim() || !Array.isArray(body.targetBotIds)) {
        return json(res, 400, { error: "sourceBotId and targetBotIds array are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const links = getEnterpriseTeamOrchestrator().setDelegationLinks(body.sourceBotId, body.targetBotIds, actor);
      return json(res, 200, { success: true, targetBotIds: links, team: getEnterpriseTeamOrchestrator().getState() });
    }

    if (method === "POST" && path === "/api/enterprise/team/bot-profile") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        botId?: string;
        botName?: string;
        botMode?: "predefined" | "open";
        isSystemBot?: boolean;
      };
      if (!body.botId?.trim() || !body.botName?.trim()) {
        return json(res, 400, { error: "botId and botName are required" });
      }
      if (body.botMode && body.botMode !== "predefined" && body.botMode !== "open") {
        return json(res, 400, { error: "botMode must be predefined or open" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      try {
        const profile = getEnterpriseTeamOrchestrator().upsertBotProfile(
          {
            botId: body.botId.trim(),
            botName: body.botName.trim(),
            botMode: body.botMode,
            isSystemBot: body.isSystemBot,
          },
          actor,
        );
        return json(res, 200, { success: true, profile, team: getEnterpriseTeamOrchestrator().getState() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bot_profile_error";
        return json(res, msg === "system_bot_readonly" ? 403 : 400, { error: msg });
      }
    }

    if (method === "POST" && path === "/api/enterprise/team/approvals/resolve") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { approvalId?: string; decision?: "approved" | "rejected" };
      if (!body.approvalId || (body.decision !== "approved" && body.decision !== "rejected")) {
        return json(res, 400, { error: "approvalId and decision are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const updated = getEnterpriseTeamOrchestrator().resolvePendingApproval(body.approvalId, body.decision, actor);
      if (!updated) return json(res, 404, { error: "approval not found" });
      return json(res, 200, { success: true, approval: updated, team: getEnterpriseTeamOrchestrator().getState() });
    }

    if (method === "POST" && path === "/api/enterprise/webhooks/ingest") {
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        eventId?: string;
        source?: string;
        workflowId?: string;
        title?: string;
        description?: string;
        zone?: string;
        assignedBotId?: string;
      };
      const rawJson = JSON.stringify(body ?? {});
      const secret =
        getEnterpriseSovereigntyManager().unsealTenantSecret("default", "webhook_ingest_secret") ||
        process.env.RAI2_WEBHOOK_SECRET ||
        process.env.OMB_SESSION_SECRET ||
        "";
      if (!secret) {
        return json(res, 403, { error: "webhook_ingest_secret_not_configured" });
      }
      const sigHeader = String(req.headers["x-webhook-signature"] ?? "");
      const secHeader = String(req.headers["x-webhook-secret"] ?? "");
      let verified = false;
      if (sigHeader) {
        const expected = createHmac("sha256", secret).update(rawJson).digest("hex");
        const cleanSig = sigHeader.replace(/^sha256=/i, "");
        const a = Buffer.from(expected, "utf8");
        const b = Buffer.from(cleanSig, "utf8");
        verified = a.length === b.length && timingSafeEqual(a, b);
      } else if (secHeader) {
        const a = Buffer.from(secret, "utf8");
        const b = Buffer.from(secHeader, "utf8");
        verified = a.length === b.length && timingSafeEqual(a, b);
      }
      if (!verified) {
        return json(res, 403, { error: "invalid_webhook_signature" });
      }
      const idempKey = String(req.headers["idempotency-key"] ?? body.eventId ?? "").trim();
      if (idempKey) {
        if (webhookIngestReplay.has(idempKey)) {
          return json(res, 200, { ok: true, duplicate: true });
        }
        if (webhookIngestReplay.size > 2000) webhookIngestReplay.clear();
        webhookIngestReplay.add(idempKey);
      }
      const injTitle = scanPromptInjection(body.title ?? "", { mode: "block", isExternalGuest: true, auditActor: `webhook:${body.source || "external"}` });
      const injDesc = scanPromptInjection(body.description ?? "", { mode: "block", isExternalGuest: true, auditActor: `webhook:${body.source || "external"}` });
      if (injTitle.blocked || injDesc.blocked) {
        return json(res, 400, { error: "prompt_injection_blocked" });
      }
      const orch = getEnterpriseTeamOrchestrator();
      if (body.workflowId?.trim() && orch.getState().workflows[body.workflowId.trim()]) {
        const wfId = body.workflowId.trim();
        const run = await enqueueInLane("team_workflow", () => orch.startDagRunAsync(wfId, `webhook:${body.source || "external"}`, deps?.runDagAgentStep));
        getWorkspaceAuditLedger().append("default", `webhook:${body.source || "external"}`, "enterprise.webhook_ingest_accepted", {
          runId: run.id,
          workflowId: wfId,
          source: body.source || "external",
        });
        return json(res, 200, { ok: true, runId: run.id });
      }
      const task = orch.createTask(
        {
          title: body.title?.trim() || `Sự kiện từ ${body.source || "Webhook"}`,
          description: body.description?.trim() || rawJson.slice(0, 1000),
          zone: body.zone || "all",
          assignedBotId: body.assignedBotId || "enterprise-group-bot",
          priority: "high",
        },
        `webhook:${body.source || "external"}`,
      );
      getWorkspaceAuditLedger().append("default", `webhook:${body.source || "external"}`, "enterprise.webhook_ingest_accepted", {
        taskId: task.id,
        source: body.source || "external",
      });
      return json(res, 200, { ok: true, taskId: task.id });
    }

    if (method === "GET" && path === "/api/enterprise/tools") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      return json(res, 200, { tools: getEnterpriseToolsManager().listToolsMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/tools") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        id?: string;
        name?: string;
        description?: string;
        url?: string;
        method?: EnterpriseToolMethod;
        timeoutMs?: number;
        headers?: Record<string, string>;
        apiKey?: string;
        authHeaderName?: string;
        enabled?: boolean;
      };
      if (!body.name?.trim() || !body.url?.trim()) {
        return json(res, 400, { error: "name and url are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      try {
        const tool = await getEnterpriseToolsManager().upsertTool(
          { ...body, name: body.name, url: body.url },
          actor,
        );
        return json(res, 200, { success: true, tool, tools: getEnterpriseToolsManager().listToolsMasked() });
      } catch (err) {
        return json(res, 400, { error: err instanceof Error ? err.message : "tool_upsert_failed" });
      }
    }

    if (method === "POST" && path === "/api/enterprise/tools/invoke") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const body = (await readBody(req)) as { toolId?: string; payload?: Record<string, unknown> };
      if (!body.toolId?.trim()) return json(res, 400, { error: "toolId is required" });
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "employee";
      const out = await getEnterpriseToolsManager().invokeTool({
        toolId: body.toolId.trim(),
        actorIdentifier: actor,
        payload: body.payload,
      });
      return json(res, out.ok ? 200 : 400, out);
    }

    if (method === "DELETE" && path.startsWith("/api/enterprise/tools/")) {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const toolId = decodeURIComponent(path.slice("/api/enterprise/tools/".length)).trim();
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const deleted = getEnterpriseToolsManager().deleteTool(toolId, actor);
      if (!deleted) return json(res, 404, { error: "tool_not_found" });
      return json(res, 200, { success: true, tools: getEnterpriseToolsManager().listToolsMasked() });
    }

    if (method === "POST" && path === "/api/enterprise/governance/bot-policy") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as {
        botId?: string;
        reasoningEffort?: "low" | "medium" | "high";
        fallbackEngineIds?: string[];
      };
      if (!body.botId?.trim()) return json(res, 400, { error: "botId is required" });
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const policy = getEnterpriseGovernanceStore().upsertBotRuntimePolicy(
        {
          botId: body.botId.trim(),
          reasoningEffort: body.reasoningEffort,
          fallbackEngineIds: body.fallbackEngineIds,
        },
        actor,
      );
      return json(res, 200, { success: true, policy });
    }

    if (method === "GET" && path === "/api/enterprise/memory/search") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const q = url.searchParams.get("q") || "";
      const isAdmin = Boolean(auth.scopes.includes("admin"));
      const email = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = email ? getEnterpriseGovernanceStore().getState().employees[email] : undefined;
      const zone = isAdmin ? (url.searchParams.get("zone") || "all") : (emp?.zone || "all");
      const tier: DataClassificationTier = isAdmin
        ? ((url.searchParams.get("tier") as DataClassificationTier) || "internal")
        : (emp?.maxDataTier || "internal");
      const idx = getEnterpriseMemoryIndex();
      idx.backfillFromBrain(getEnterpriseBrainStore().getState());
      const hits = idx.searchRelevantMemory(q, zone, tier, 10);
      return json(res, 200, { hits });
    }

    if (method === "POST" && path === "/api/enterprise/memory/upload") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 14_680_064)) as {
        filename?: string;
        contentBase64?: string;
        contentText?: string;
        zone?: string;
        dataTier?: DataClassificationTier;
        preloadMode?: MemoryPreloadMode;
      };
      if (!body.filename?.trim() || (!body.contentBase64 && !body.contentText)) {
        return json(res, 400, { error: "filename and contentBase64 or contentText are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      try {
        const buf = body.contentBase64
          ? Buffer.from(body.contentBase64, "base64")
          : Buffer.from(body.contentText || "", "utf8");
        const out = getEnterpriseMemoryIndex().ingestUploadedDocument({
          filename: body.filename.trim(),
          buffer: buf,
          zone: body.zone || "all",
          dataTier: body.dataTier || "internal",
          preloadMode: body.preloadMode || "on_demand",
          actor,
        });
        return json(res, 200, { success: true, document: out });
      } catch (err) {
        return json(res, 400, { error: err instanceof Error ? err.message : "upload_failed" });
      }
    }

    if (method === "GET" && path === "/api/enterprise/memory/documents") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      if (rejectOffboardedSession()) return;
      const isAdmin = Boolean(auth.scopes.includes("admin"));
      const email = (auth.kind === "session" ? auth.session.email : undefined)?.toLowerCase();
      const emp = email ? getEnterpriseGovernanceStore().getState().employees[email] : undefined;
      const zone = isAdmin ? "all" : (emp?.zone || "all");
      return json(res, 200, { documents: getEnterpriseMemoryIndex().listUploadedDocuments(zone) });
    }

    if (method === "DELETE" && path.startsWith("/api/enterprise/memory/documents/")) {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const docId = decodeURIComponent(path.slice("/api/enterprise/memory/documents/".length)).trim();
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const deleted = getEnterpriseMemoryIndex().deleteSemanticDoc(docId, actor);
      if (!deleted) return json(res, 404, { error: "document_not_found" });
      return json(res, 200, { success: true, documents: getEnterpriseMemoryIndex().listUploadedDocuments("all") });
    }

    if (method === "POST" && path === "/api/enterprise/memory/cleanup-ttl") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const removed = getEnterpriseMemoryIndex().pruneExpiredEpisodicMemories();
      return json(res, 200, { success: true, removed });
    }

    if (method === "GET" && path === "/api/enterprise/traces") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      return json(res, 200, {
        traces: listExecutionTraces(50),
        telemetry: getExecutionTelemetrySummary(),
        schedulerLanes: getSchedulerLaneStats(),
      });
    }

    if (method === "GET" && path === "/api/enterprise/ceo-console") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const tenantId = url.searchParams.get("tenantId") || "default";
      const consoleSnap = getEnterpriseSovereigntyManager().buildCeoConsoleSnapshot(tenantId);
      return json(res, 200, { console: consoleSnap });
    }

    if (method === "POST" && path === "/api/enterprise/sovereignty/secrets") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { tenantId?: string; secretName?: string; plaintext?: string };
      if (!body.secretName?.trim() || !body.plaintext) {
        return json(res, 400, { error: "secretName and plaintext are required" });
      }
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const mgr = getEnterpriseSovereigntyManager();
      mgr.sealTenantSecret(body.tenantId || "default", body.secretName, body.plaintext, actor);
      return json(res, 200, {
        success: true,
        keyStatus: mgr.getKeyStatusMasked(body.tenantId || "default"),
      });
    }

    if (method === "POST" && path === "/api/enterprise/sovereignty/rotate-key") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { tenantId?: string };
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const mgr = getEnterpriseSovereigntyManager();
      const rotated = mgr.rotateTenantDek(body.tenantId || "default", actor);
      return json(res, 200, {
        success: true,
        rotated,
        keyStatus: mgr.getKeyStatusMasked(body.tenantId || "default"),
      });
    }

    if (method === "DELETE" && path === "/api/enterprise/sovereignty/secrets") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { tenantId?: string; secretName?: string };
      if (!body.secretName?.trim()) return json(res, 400, { error: "secretName is required" });
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const mgr = getEnterpriseSovereigntyManager();
      const deleted = mgr.deleteTenantSecret(body.tenantId || "default", body.secretName, actor);
      return json(res, 200, { success: deleted, keyStatus: mgr.getKeyStatusMasked(body.tenantId || "default") });
    }

    if (method === "POST" && path === "/api/enterprise/sovereignty/verify-backup") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req)) as { tenantId?: string; keyVersion?: number; ciphertext?: string };
      if (!body.ciphertext || body.ciphertext.length > 20_000_000 || typeof body.keyVersion !== "number" || body.keyVersion < 1) {
        return json(res, 400, { error: "keyVersion and ciphertext are required" });
      }
      const resVerify = getEnterpriseSovereigntyManager().verifyEncryptedBackupPackage({
        tenantId: body.tenantId || "default",
        keyVersion: body.keyVersion,
        ciphertext: body.ciphertext,
      });
      return json(res, 200, resVerify);
    }

    if (method === "GET" && path === "/api/enterprise/sovereignty/export") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const tenantId = url.searchParams.get("tenantId") || "default";
      const format = url.searchParams.get("format") || "json";
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const mgr = getEnterpriseSovereigntyManager();
      if (format === "pdf") {
        const pdfBuf = mgr.buildPdfExportBuffer(tenantId, actor);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", 'attachment; filename="rai2-sovereign-export.pdf"');
        res.end(pdfBuf);
        return;
      }
      if (format === "sqlite") {
        const sqliteBuf = mgr.buildSqliteExportBuffer(tenantId, actor);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/vnd.sqlite3");
        res.setHeader("Content-Disposition", 'attachment; filename="rai2-sovereign-export.sqlite"');
        res.end(sqliteBuf);
        return;
      }
      const bundle = mgr.buildOpenExportBundle(tenantId, actor);
      if (format === "markdown") {
        return json(res, 200, { format: "markdown", content: bundle.markdownBundle });
      }
      if (format === "csv") {
        return json(res, 200, { format: "csv", content: bundle.csvBundle });
      }
      if (format === "encrypted") {
        return json(res, 200, { format: "encrypted", package: bundle.encryptedBackupPackage });
      }
      return json(res, 200, { format: "json", bundle: bundle.jsonBundle });
    }


    // === ZERO-FRICTION CONVERSATIONAL ENTERPRISE & CEO COMMAND ROUTES ===
    const cmdCallbacks: EnterpriseCommandCallbacks = {
      provisionPersonalBot: deps?.provisionPersonalBot,
      offboardPersonalBot: deps?.offboardPersonalBot,
      defaultBot: deps?.defaultBot,
    };

    if (method === "GET" && path === "/api/enterprise/ceo-owner") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      return json(res, 200, { owner: getEnterpriseChatCommandEngine().getCeoOwnerPublic() });
    }

    if (method === "POST" && path === "/api/enterprise/ceo-owner") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 16_384)) as {
        ceoEmail?: string;
        ceoName?: string;
        ceoZaloUid?: string | null;
        ceoZaloPhone?: string | null;
        ceoTelegramUid?: string | null;
      };
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      getEnterpriseChatCommandEngine().updateCeoOwner(body || {}, actor);
      return json(res, 200, { ok: true, owner: getEnterpriseChatCommandEngine().getCeoOwnerPublic() });
    }

    if (method === "POST" && path === "/api/enterprise/ceo-owner/otp") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 8_192)) as { channel?: "zalo" | "telegram" };
      const channel = body?.channel === "telegram" ? "telegram" : "zalo";
      const actor = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const challenge = getEnterpriseChatCommandEngine().issueCeoOtp(channel, actor);
      return json(res, 200, { ok: true, challenge });
    }

    if (method === "GET" && path === "/api/enterprise/blueprints") {
      if (!auth) return json(res, 401, { error: "unauthorized" });
      if (requireEnterpriseVip(res, json)) return;
      return json(res, 200, { blueprints: listIndustryBlueprints() });
    }

    if (method === "POST" && path === "/api/enterprise/blueprints/prepare") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 256_000)) as {
        blueprintId?: BlueprintId;
        companyName?: string;
        ceoEmail?: string;
        ceoPhone?: string;
        minMarginPercent?: number;
        monthlyBudgetCapUsd?: number;
        selectedZones?: string[];
        employees?: Array<{ email: string; name: string; role: EmployeeRole; zone: string }>;
        setupDocFilename?: string;
        setupDocText?: string;
      };
      const blueprintId: BlueprintId =
        body?.blueprintId && ["pharma_healthcare", "ecommerce_retail", "b2b_agency", "sme_standard"].includes(body.blueprintId)
          ? body.blueprintId
          : "sme_standard";
      const bp = listIndustryBlueprints().find((b) => b.id === blueprintId)!;
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const zones = Array.isArray(body?.selectedZones) && body.selectedZones.length > 0 ? body.selectedZones : bp.zones;
      const empCount = Array.isArray(body?.employees) ? body.employees.length : 0;
      const action = getEnterpriseChatCommandEngine().createPendingAction(
        { channel: "web", isWebAdmin: true, email: actorEmail, displayName: actorEmail },
        {
          kind: "apply_blueprint",
          title: `Áp dụng bộ mẫu "${bp.name}"${body?.companyName ? ` cho ${body.companyName}` : ""}`,
          summaryLines: [
            `Phòng ban kích hoạt: ${zones.join(", ")}`,
            `Bảo mật DLP: BẬT sẵn (${bp.forbiddenTopics.length} chủ đề cấm)`,
            `Ngưỡng Margin Guard: ${body?.minMarginPercent ?? bp.minMarginPercent}% | Ngân sách AI: $${body?.monthlyBudgetCapUsd ?? bp.monthlyBudgetCapUsd}/tháng`,
            `Tạo hồ sơ trợ lý phòng ban, lịch nhắc định kỳ${empCount > 0 ? ` và cấp quyền ${empCount} nhân sự` : ""}${body?.setupDocText ? " + nạp hồ sơ vào Trí nhớ Doanh nghiệp" : ""}.`,
          ],
          payload: {
            blueprintId,
            companyName: body?.companyName,
            ceoEmail: body?.ceoEmail || actorEmail,
            ceoPhone: body?.ceoPhone,
            minMarginPercent: body?.minMarginPercent ?? bp.minMarginPercent,
            monthlyBudgetCapUsd: body?.monthlyBudgetCapUsd ?? bp.monthlyBudgetCapUsd,
            selectedZones: zones,
            employees: Array.isArray(body?.employees) ? body.employees.slice(0, 30) : [],
            setupDocFilename: body?.setupDocFilename,
            setupDocText: body?.setupDocText,
          },
        },
      );
      return json(res, 200, { ok: true, pendingAction: action });
    }

    if (method === "POST" && path === "/api/enterprise/blueprints/parse-file") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 12_582_912)) as {
        filename?: string;
        contentBase64?: string;
        contentText?: string;
      };
      if (!body?.filename?.trim() || (!body.contentBase64 && !body.contentText)) {
        return json(res, 400, { error: "filename and contentBase64 or contentText are required" });
      }
      const buf = body.contentBase64
        ? Buffer.from(body.contentBase64, "base64")
        : Buffer.from(body.contentText || "", "utf8");
      const rawText = extractTextFromSetupUpload(body.filename.trim(), buf);
      if (!rawText || rawText.trim().length < 10) {
        return json(res, 400, { error: "Không đọc được nội dung văn bản từ tệp tải lên." });
      }
      const plan = parseSetupDocumentToPlan(body.filename.trim(), rawText);
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const action = getEnterpriseChatCommandEngine().createPendingAction(
        { channel: "web", isWebAdmin: true, email: actorEmail, displayName: actorEmail },
        {
          kind: "apply_blueprint",
          title: `Thiết lập tự động từ tệp "${body.filename.trim()}"`,
          summaryLines: [
            `Công ty nhận diện: ${plan.companyName || "(chưa ghi rõ)"} | Mẫu đề xuất: ${plan.suggestedBlueprintName}`,
            `Nhân sự phát hiện: ${plan.employees.length} tài khoản | Margin Guard: ${plan.minMarginPercent}% | Ngân sách: $${plan.monthlyBudgetCapUsd}/tháng`,
            `Hồ sơ sẽ được tự động nạp vào Trí nhớ Doanh nghiệp (Knowledge Brain) sau khi xác nhận.`,
          ],
          payload: {
            blueprintId: plan.suggestedBlueprintId,
            companyName: plan.companyName,
            ceoEmail: plan.ceoEmail || actorEmail,
            ceoPhone: plan.ceoPhone,
            minMarginPercent: plan.minMarginPercent,
            monthlyBudgetCapUsd: plan.monthlyBudgetCapUsd,
            employees: plan.employees,
            setupDocFilename: body.filename.trim(),
            setupDocText: rawText.slice(0, 120_000),
          },
        },
      );
      return json(res, 200, { ok: true, plan, pendingAction: action });
    }

    if (method === "GET" && path === "/api/enterprise/chat-commands/pending") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const pending = getEnterpriseChatCommandEngine().listPendingActions({
        channel: "web",
        isWebAdmin: true,
        email: actorEmail,
      });
      return json(res, 200, { pending });
    }

    if (method === "POST" && path === "/api/enterprise/chat-commands/execute") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 32_768)) as { text?: string };
      if (!body?.text?.trim()) return json(res, 400, { error: "text is required" });
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const result = getEnterpriseChatCommandEngine().handleMessage(
        body.text.trim(),
        { channel: "web", isWebAdmin: true, email: actorEmail, displayName: actorEmail },
        cmdCallbacks,
      );
      return json(res, 200, result);
    }

    if (method === "POST" && path === "/api/enterprise/chat-commands/confirm") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 8_192)) as { actionId?: string };
      if (!body?.actionId?.trim()) return json(res, 400, { error: "actionId is required" });
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const result = getEnterpriseChatCommandEngine().confirmPendingAction(
        body.actionId.trim(),
        { channel: "web", isWebAdmin: true, email: actorEmail, displayName: actorEmail },
        cmdCallbacks,
      );
      return json(res, result.blockedReason ? 400 : 200, result);
    }

    if (method === "POST" && path === "/api/enterprise/chat-commands/cancel") {
      if (!auth || !auth.scopes.includes("admin")) return json(res, 403, { error: "admin scope required" });
      if (requireEnterpriseVip(res, json)) return;
      const body = (await readBody(req, 8_192)) as { actionId?: string };
      if (!body?.actionId?.trim()) return json(res, 400, { error: "actionId is required" });
      const actorEmail = (auth.kind === "session" ? auth.session.email : undefined) || "admin";
      const result = getEnterpriseChatCommandEngine().cancelPendingAction(body.actionId.trim(), {
        channel: "web",
        isWebAdmin: true,
        email: actorEmail,
        displayName: actorEmail,
      });
      return json(res, result.blockedReason ? 400 : 200, result);
    }

    return PASS;
  };
}

