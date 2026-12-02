import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import { PASS, type RouteHandler } from "./table.ts";
import type { ZaloOAConfig, ZaloOAStatus, ZaloPersonalConfig, ZaloPersonalStatus } from "../../shared/zalo.ts";

const oaInputSchema = z.object({
  appId: z.string().trim().min(1).max(64),
  secretKey: z.string().trim().min(1).max(128),
  oaId: z.string().trim().min(1).max(64),
  accessToken: z.string().trim().max(4096).optional(),
  refreshToken: z.string().trim().max(4096).optional(),
  webhookSecret: z.string().trim().max(256).optional(),
}).strict();

const personalInputSchema = z.object({
  phone: z.string().trim().max(64).optional(),
  sessionCookie: z.string().trim().max(16384).optional(),
  secretKey: z.string().trim().max(256).optional(),
  gatewayUrl: z.string().trim().max(512).optional(),
  assignedBotId: z.string().trim().max(128).optional(),
}).strict();


function safeSecretEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function isLoopbackAddr(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function verifyZaloOASignature(input: {
  appId: string;
  secretKey: string;
  rawBody: string;
  timestamp: string;
  signatureHeader: string;
}): boolean {
  const sig = input.signatureHeader.trim();
  const provided = sig.startsWith("mac=") ? sig.slice(4).trim().toLowerCase() : sig.toLowerCase();
  if (!provided || !input.appId || !input.secretKey || !input.timestamp) return false;
  const expected = createHash("sha256")
    .update(`${input.appId}${input.rawBody}${input.timestamp}${input.secretKey}`, "utf8")
    .digest("hex")
    .toLowerCase();
  return safeSecretEqual(expected, provided);
}

const ZALO_OA_REFRESH_INTERVAL_MS = 23 * 60 * 60 * 1000;

export async function refreshZaloOAAccessToken(
  dataDir = DATA_DIR,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; accessToken?: string; error?: string }> {
  const oaFile = join(dataDir, "zalo-oa.json");
  if (!existsSync(oaFile)) return { ok: false, error: "zalo_oa_not_configured" };
  let cfg: (ZaloOAConfig & { tokenRefreshedAt?: number }) | null = null;
  try {
    cfg = JSON.parse(readFileSync(oaFile, "utf8")) as ZaloOAConfig & { tokenRefreshedAt?: number };
  } catch {
    return { ok: false, error: "zalo_oa_config_corrupt" };
  }
  if (!cfg?.appId || !cfg?.secretKey || !cfg?.refreshToken) {
    return { ok: false, error: "zalo_oa_refresh_token_missing" };
  }
  try {
    const form = new URLSearchParams({
      app_id: cfg.appId,
      grant_type: "refresh_token",
      refresh_token: cfg.refreshToken,
    });
    const resp = await fetchImpl("https://oauth.zaloapp.com/v4/oa/access_token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        secret_key: cfg.secretKey,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await resp.json()) as { access_token?: string; refresh_token?: string; error_name?: string; error_description?: string };
    if (!resp.ok || !data.access_token) {
      return { ok: false, error: data.error_description || data.error_name || `http_${resp.status}` };
    }
    const updated: ZaloOAConfig & { tokenRefreshedAt: number } = {
      ...cfg,
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      tokenRefreshedAt: Date.now(),
    };
    writeFileAtomic(oaFile, JSON.stringify(updated, null, 2), { mode: 0o600 });
    return { ok: true, accessToken: data.access_token };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "refresh_network_error" };
  }
}

export async function dispatchZaloOAReply(
  recipientUserId: string,
  messageText: string,
  dataDir = DATA_DIR,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; chunksSent?: number; refreshed?: boolean; error?: string }> {
  if (!recipientUserId.trim() || !messageText.trim()) return { ok: false, error: "empty_recipient_or_text" };
  const oaFile = join(dataDir, "zalo-oa.json");
  if (!existsSync(oaFile)) return { ok: false, error: "zalo_oa_not_configured" };
  let cfg: (ZaloOAConfig & { tokenRefreshedAt?: number }) | null = null;
  try {
    cfg = JSON.parse(readFileSync(oaFile, "utf8")) as ZaloOAConfig & { tokenRefreshedAt?: number };
  } catch {
    return { ok: false, error: "zalo_oa_config_corrupt" };
  }
  let token = cfg?.accessToken || "";
  let refreshed = false;
  const lastRefreshed = cfg?.tokenRefreshedAt ?? cfg?.configuredAt ?? 0;
  if (cfg?.refreshToken && (!token || Date.now() - lastRefreshed >= ZALO_OA_REFRESH_INTERVAL_MS)) {
    const r = await refreshZaloOAAccessToken(dataDir, fetchImpl);
    if (r.ok && r.accessToken) {
      token = r.accessToken;
      refreshed = true;
    }
  }
  if (!token) return { ok: false, error: "zalo_oa_access_token_missing" };

  const CHUNK_LIMIT = 1800;
  const sendChunk = async (chunk: string, accessToken: string) => {
    const resp = await fetchImpl("https://openapi.zalo.me/v3.0/oa/message/cs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        access_token: accessToken,
      },
      body: JSON.stringify({
        recipient: { user_id: recipientUserId.trim() },
        message: { text: chunk },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await resp.json().catch(() => ({}))) as { error?: number; message?: string };
    return { httpOk: resp.ok, status: resp.status, body };
  };

  let chunksSent = 0;
  for (let offset = 0; offset < messageText.length; offset += CHUNK_LIMIT) {
    const chunk = messageText.slice(offset, offset + CHUNK_LIMIT);
    let res = await sendChunk(chunk, token);
    // -216 = Zalo OA access token expired or invalid -> auto-refresh & retry once
    if ((res.body?.error === -216 || res.status === 401) && cfg?.refreshToken) {
      const r = await refreshZaloOAAccessToken(dataDir, fetchImpl);
      if (r.ok && r.accessToken) {
        token = r.accessToken;
        refreshed = true;
        res = await sendChunk(chunk, token);
      }
    }
    if (!res.httpOk || (typeof res.body?.error === "number" && res.body.error !== 0)) {
      return { ok: false, chunksSent, refreshed, error: res.body?.message || `zalo_oa_error_${res.body?.error ?? res.status}` };
    }
    chunksSent += 1;
  }
  return { ok: true, chunksSent, refreshed };
}

export interface ZaloRouteDeps {
  dataDir?: string;
  onOAMessage?: (senderId: string, text: string) => Promise<void> | void;
  onPersonalMessage?: (botId: string, senderId: string, text: string, senderName?: string, workspaceId?: string) => Promise<void> | void;
}

export function createZaloRoutes(deps: ZaloRouteDeps = {}): RouteHandler {
  const dataDir = deps.dataDir ?? DATA_DIR;
  const workspaceId = process.env.OMB_SIGNIN_TENANT_SLUG || basename(dirname(dataDir)) || "default";
  const oaFile = join(dataDir, "zalo-oa.json");
  const personalFile = join(dataDir, "zalo-personal.json");

  function readOA(): ZaloOAConfig | null {
    try {
      if (existsSync(oaFile)) return JSON.parse(readFileSync(oaFile, "utf8")) as ZaloOAConfig;
    } catch {}
    return null;
  }

  function readPersonal(): ZaloPersonalConfig | null {
    try {
      if (existsSync(personalFile)) return JSON.parse(readFileSync(personalFile, "utf8")) as ZaloPersonalConfig;
    } catch {}
    return null;
  }

  return async ({ req, res, path, method, auth, json, readBody }) => {
    // 1. Zalo Inbound Webhook (public endpoint from VNG Zalo servers — supports X-ZEvent-Signature & shared secret)
    if (path === "/api/webhooks/zalo-oa" && method === "POST") {
      const oaCfg = readOA();
      const rawBody = await readBody(req, 1_048_576);
      const rawBodyStr = typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody ?? {});
      const zEventSig = String(req.headers?.["x-zevent-signature"] ?? "");
      const sharedSecret = String(req.headers?.["x-zalo-webhook-secret"] ?? req.headers?.["x-webhook-secret"] ?? "");
      const eventObj = rawBody && typeof rawBody === "object" ? (rawBody as Record<string, unknown>) : {};
      const eventTs = String(eventObj.timestamp ?? "");

      let verified = false;
      if (zEventSig && oaCfg?.appId && oaCfg?.secretKey) {
        verified = verifyZaloOASignature({
          appId: oaCfg.appId,
          secretKey: oaCfg.secretKey,
          rawBody: rawBodyStr,
          timestamp: eventTs,
          signatureHeader: zEventSig,
        });
        if (!verified) return json(res, 403, { error: "invalid_zalo_oa_signature" });
      } else if (oaCfg?.webhookSecret) {
        verified = safeSecretEqual(oaCfg.webhookSecret, sharedSecret);
        if (!verified) return json(res, 403, { error: "invalid_zalo_webhook_secret" });
      } else {
        const remoteAddr = req.socket?.remoteAddress;
        if (remoteAddr && !isLoopbackAddr(remoteAddr)) {
          return json(res, 403, { error: "zalo_oa_loopback_or_secret_required" });
        }
      }
      if (rawBody && typeof rawBody === "object") {
        const event = rawBody as Record<string, unknown>;
        const eventName = String(event.event_name ?? "");
        const sender = event.sender as { id?: string } | undefined;
        const msg = event.message as { text?: string } | undefined;
        if (eventName === "user_send_text" && sender?.id && msg?.text && deps.onOAMessage) {
          try {
            await deps.onOAMessage(sender.id, msg.text);
          } catch {}
        }
      }
      return json(res, 200, { error: 0, message: "ok" });
    }

    // 2. Zalo Personal Inbound Webhook (forwarded from Zalo Gateway)
    if (path === "/api/webhooks/zalo-personal" && method === "POST") {
      const personalCfg = readPersonal();
      if (personalCfg?.secretKey) {
        const bearer = String(req.headers?.["authorization"] ?? "").replace(/^Bearer\s+/i, "");
        const provided = String(req.headers?.["x-zalo-personal-secret"] ?? req.headers?.["x-webhook-secret"] ?? bearer);
        if (!safeSecretEqual(personalCfg.secretKey, provided)) {
          return json(res, 403, { error: "invalid_zalo_personal_secret" });
        }
      } else {
        const remoteAddr = req.socket?.remoteAddress;
        if (remoteAddr && !isLoopbackAddr(remoteAddr)) {
          return json(res, 403, { error: "zalo_personal_loopback_or_secret_required" });
        }
      }
      const rawBody = await readBody(req, 1_048_576);
      if (rawBody && typeof rawBody === "object") {
        const payload = rawBody as { workspaceId?: string; fromId?: string; text?: string; fromName?: string };
        const config = readPersonal();
        const assigned = config?.assignedBotId || "";
        if (deps.onPersonalMessage && payload.fromId && payload.text) {
          try {
            await deps.onPersonalMessage(assigned, payload.fromId, payload.text, payload.fromName, payload.workspaceId || workspaceId);
          } catch {}
        }
      }
      return json(res, 200, { ok: true });
    }

    if (!path.startsWith("/api/zalo")) return PASS;

    res.setHeader("Cache-Control", "no-store");

    // Zalo OA API Endpoints
    if (path === "/api/zalo/oa") {
      if (method === "GET") {
        const config = readOA();
        const host = req.headers.host || "localhost";
        const proto = (req.headers["x-forwarded-proto"] as string) || "https";
        const webhookUrl = `${proto}://${host}/api/webhooks/zalo-oa`;
        const status: ZaloOAStatus = {
          state: config ? "connected" : "not-connected",
          appId: config?.appId,
          oaId: config?.oaId,
          webhookUrl,
          hasToken: Boolean(config?.accessToken),
          lastConnectedAt: config?.configuredAt ?? null,
        };
        return json(res, 200, status);
      }

      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin only" });

      if (method === "POST") {
        const parsed = oaInputSchema.safeParse(await readBody(req, 32_768));
        if (!parsed.success) return json(res, 400, { error: "Invalid Zalo OA configuration parameters" });
        const config: ZaloOAConfig = { ...parsed.data, configuredAt: Date.now() };
        writeFileAtomic(oaFile, JSON.stringify(config, null, 2), { mode: 0o600 });
        return json(res, 200, { ok: true });
      }

      if (method === "DELETE") {
        try {
          if (existsSync(oaFile)) unlinkSync(oaFile);
        } catch {}
        return json(res, 200, { ok: true });
      }

      return json(res, 405, { error: "method not allowed" });
    }

    if (path === "/api/zalo/oa/refresh" && method === "POST") {
      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin only" });
      const result = await refreshZaloOAAccessToken(dataDir);
      return json(res, result.ok ? 200 : 400, result);
    }

    if (path === "/api/zalo/oa/send" && method === "POST") {
      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin only" });
      const body = (await readBody(req, 65_536)) as { toId?: string; text?: string };
      if (!body?.toId || !body?.text) return json(res, 400, { error: "toId and text are required" });
      const result = await dispatchZaloOAReply(body.toId, body.text, dataDir);
      return json(res, result.ok ? 200 : 400, result);
    }

    // Zalo Personal API Endpoints
    if (path === "/api/zalo/personal") {
      if (method === "GET") {
        const config = readPersonal();
        let gwConnected = false;
        let liveUserInfo: { uid?: string; name?: string; phone?: string; avatar?: string } | undefined;

        try {
          const gwRes = await fetch(`http://127.0.0.1:18789/status?workspaceId=${encodeURIComponent(workspaceId)}`, { signal: AbortSignal.timeout(2000) });
          if (gwRes.ok) {
            const data = await gwRes.json() as { connected: boolean; userInfo?: { uid?: string; name?: string; phone?: string; avatar?: string } };
            gwConnected = Boolean(data.connected);
            liveUserInfo = data.userInfo;
          }
        } catch {}

        const isConnected = (config && gwConnected) || (config && Boolean(config.phone));
        const displayName = liveUserInfo?.name && liveUserInfo.name !== "Zalo User"
          ? `${liveUserInfo.name}${liveUserInfo.phone ? ` (${liveUserInfo.phone})` : ""}`
          : (config?.phone ? `Zalo (${config.phone})` : undefined);

        const status: ZaloPersonalStatus = {
          state: isConnected ? "connected" : "not-connected",
          phone: liveUserInfo?.phone || config?.phone,
          displayName,
          avatarUrl: liveUserInfo?.avatar,
          assignedBotId: config?.assignedBotId,
          gatewayConnected: gwConnected,
          lastConnectedAt: config?.configuredAt ?? null,
        };
        return json(res, 200, status);
      }

      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin only" });

      if (method === "POST") {
        const parsed = personalInputSchema.safeParse(await readBody(req, 32_768));
        if (!parsed.success) return json(res, 400, { error: "Invalid Zalo Personal configuration parameters" });
        const existing = readPersonal();
        const config: ZaloPersonalConfig = {
          ...existing,
          ...parsed.data,
          configuredAt: Date.now(),
        };
        writeFileAtomic(personalFile, JSON.stringify(config, null, 2), { mode: 0o600 });
        return json(res, 200, { ok: true });
      }

      if (method === "DELETE") {
        try {
          if (existsSync(personalFile)) unlinkSync(personalFile);
          await fetch("http://127.0.0.1:18789/disconnect", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ workspaceId }),
          });
        } catch {}
        return json(res, 200, { ok: true });
      }

      return json(res, 405, { error: "method not allowed" });
    }

    // Zalo Personal QR Generator Endpoint
    if (path === "/api/zalo/personal/qr") {
      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin only" });

      if (method === "POST") {
        try {
          const appPort = process.env.OMB_PORT || process.env.OMB_WEBHOOK_PORT || 4190;
          const pCfg = readPersonal();
          await fetch("http://127.0.0.1:18789/login-qr", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              workspaceId,
              webhookUrl: `http://127.0.0.1:${appPort}/api/webhooks/zalo-personal`,
              enterpriseWebhookUrl: `http://127.0.0.1:${appPort}/api/webhooks/zalo-enterprise`,
              ...(pCfg?.secretKey ? { personalWebhookSecret: pCfg.secretKey } : {}),
            }),
          });
        } catch {}
        return json(res, 200, { ok: true, status: "started" });
      }

      if (method === "GET") {
        try {
          const gwRes = await fetch(`http://127.0.0.1:18789/status?workspaceId=${encodeURIComponent(workspaceId)}`, { signal: AbortSignal.timeout(3000) });
          const gwData = await gwRes.json() as {
            workspaceId?: string;
            connected: boolean;
            qrStatus: string;
            qrData: string | null;
            userInfo?: { uid?: string; name?: string; phone?: string; avatar?: string };
            error?: string | null;
          };

          if (gwData.connected || gwData.qrStatus === "ready") {
            const existing = readPersonal();
            const config: ZaloPersonalConfig = {
              phone: gwData.userInfo?.phone || gwData.userInfo?.name || existing?.phone || "Zalo User",
              gatewayUrl: "http://127.0.0.1:18789",
              assignedBotId: existing?.assignedBotId,
              configuredAt: existing?.configuredAt || Date.now(),
            };
            writeFileAtomic(personalFile, JSON.stringify(config, null, 2), { mode: 0o600 });
          }

          return json(res, 200, gwData);
        } catch {
          return json(res, 200, {
            connected: false,
            qrStatus: "idle",
            qrData: null,
            error: "Zalo Gateway chưa sẵn sàng",
          });
        }
      }

      return json(res, 405, { error: "method not allowed" });
    }

    // Send Outbound Zalo Message
    if (path === "/api/zalo/personal/send" && method === "POST") {
      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin only" });
      const body = (await readBody(req, 65_536)) as { toId?: string; text?: string; threadType?: "user" | "group" };
      if (!body?.toId || !body?.text) return json(res, 400, { error: "toId and text are required" });

      try {
        const gwRes = await fetch("http://127.0.0.1:18789/send-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            workspaceId,
            toId: body.toId,
            text: body.text,
            threadType: body.threadType === "group" ? "group" : "user",
          }),
        });
        const gwData = await gwRes.json();
        return json(res, gwRes.status, gwData);
      } catch (e) {
        return json(res, 500, { error: (e as Error).message || "Failed to reach Zalo Gateway" });
      }
    }

    return json(res, 404, { error: "not found" });
  };
}
