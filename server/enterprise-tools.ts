import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";
import { checkEnterpriseToolAccess } from "./enterprise-runtime-hooks.ts";

export type EnterpriseToolMethod = "GET" | "POST" | "PUT" | "PATCH";

export interface EnterpriseCustomTool {
  id: string;
  name: string;
  description: string;
  url: string;
  method: EnterpriseToolMethod;
  timeoutMs: number;
  headers: Record<string, string>;
  sealedApiKey?: string;
  authHeaderName: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface EnterpriseCustomToolMasked extends Omit<EnterpriseCustomTool, "sealedApiKey"> {
  hasApiKey: boolean;
  apiKeyMasked: string;
}

interface ToolsStoreState {
  tools: Record<string, EnterpriseCustomTool>;
  updatedAt: number;
}

function resolveDataDir(customDir?: string): string {
  if (customDir) return customDir;
  return process.env.OPENMAUSBOT_DATA_DIR || join(process.cwd(), "data");
}

function deriveToolKey(filePath: string): Buffer {
  const raw = process.env.RAI2_MASTER_KEK || process.env.OMB_SESSION_SECRET || `${filePath}:rai2-tools-dek-v1`;
  return scryptSync(raw, "rai2-tools-salt", 32);
}

function sealToolKey(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `toolenc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function unsealToolKey(sealed: string | undefined, key: Buffer): string {
  if (!sealed) return "";
  if (!sealed.startsWith("toolenc:v1:")) return sealed;
  const parts = sealed.split(":");
  if (parts.length !== 5) return "";
  try {
    const iv = Buffer.from(parts[2]!, "hex");
    const tag = Buffer.from(parts[3]!, "hex");
    const enc = Buffer.from(parts[4]!, "hex");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  if (!clean) return true;
  if (clean.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(clean.slice(7));
  }
  const version = isIP(clean);
  if (version === 4) {
    const octets = clean.split(".").map((n) => Number.parseInt(n, 10));
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return true;
    const [a, b] = octets as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA fc00::/7
    if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) return true; // link-local fe80::/10
    if (clean.startsWith("ff")) return true; // multicast
    if (clean.startsWith("64:ff9b:") || clean.includes(":ffff:")) return true; // NAT64 & IPv4-mapped IPv6
    return false;
  }
  return true;
}

export async function validateSafeExternalUrl(
  rawUrl: string,
  dnsLookup: (host: string) => Promise<Array<{ address: string }>> = async (host) => lookup(host, { all: true }),
): Promise<{ ok: boolean; url?: URL; pinnedIp?: string; reason?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https_required" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "embedded_credentials_forbidden" };
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, reason: "ssrf_blocked_hostname" };
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, reason: "ssrf_blocked_private_ip" };
    }
    return { ok: true, url: parsed, pinnedIp: host };
  }
  try {
    const resolved = await dnsLookup(host);
    if (!resolved || resolved.length === 0) {
      return { ok: false, reason: "dns_resolution_empty" };
    }
    for (const rec of resolved) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { ok: false, reason: "ssrf_blocked_private_ip" };
      }
    }
    return { ok: true, url: parsed, pinnedIp: resolved[0]!.address };
  } catch {
    return { ok: false, reason: "dns_lookup_failed" };
  }
}

export class EnterpriseToolsManager {
  private readonly filePath: string;
  private readonly encKey: Buffer;
  private state: ToolsStoreState;

  constructor(dataDir?: string) {
    this.filePath = join(resolveDataDir(dataDir), "enterprise-tools.json");
    this.encKey = deriveToolKey(this.filePath);
    this.state = this.load();
  }

  private load(): ToolsStoreState {
    if (!existsSync(this.filePath)) {
      return { tools: {}, updatedAt: Date.now() };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as ToolsStoreState;
      return { tools: parsed.tools ?? {}, updatedAt: parsed.updatedAt ?? Date.now() };
    } catch {
      return { tools: {}, updatedAt: Date.now() };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  public listToolsMasked(): EnterpriseCustomToolMasked[] {
    return Object.values(this.state.tools).map((t) => {
      const plain = unsealToolKey(t.sealedApiKey, this.encKey);
      const { sealedApiKey: _omit, ...rest } = t;
      return {
        ...rest,
        hasApiKey: Boolean(plain),
        apiKeyMasked: plain ? (plain.length > 6 ? `${plain.slice(0, 3)}***${plain.slice(-3)}` : "***") : "",
      };
    });
  }

  public async upsertTool(
    input: {
      id?: string;
      name: string;
      description?: string;
      url: string;
      method?: EnterpriseToolMethod;
      timeoutMs?: number;
      headers?: Record<string, string>;
      apiKey?: string;
      authHeaderName?: string;
      enabled?: boolean;
    },
    actor = "admin",
    dnsLookup?: (host: string) => Promise<Array<{ address: string }>>,
  ): Promise<EnterpriseCustomToolMasked> {
    const check = await validateSafeExternalUrl(input.url, dnsLookup);
    if (!check.ok) {
      throw new Error(check.reason || "ssrf_blocked");
    }
    const cleanName = input.name.trim().slice(0, 80);
    if (!cleanName) throw new Error("tool_name_required");
    const id = input.id?.trim() || `tool_${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    const existing = this.state.tools[id];
    const now = Date.now();
    const timeoutMs = Math.max(500, Math.min(15_000, Number(input.timeoutMs ?? existing?.timeoutMs ?? 8000)));
    const method: EnterpriseToolMethod = input.method ?? existing?.method ?? "POST";
    const sealedApiKey = input.apiKey?.trim()
      ? sealToolKey(input.apiKey.trim(), this.encKey)
      : existing?.sealedApiKey;

    const FORBIDDEN_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "keep-alive", "upgrade"]);
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.headers ?? existing?.headers ?? {})) {
      if (!FORBIDDEN_HEADERS.has(k.trim().toLowerCase())) {
        cleanHeaders[k.trim()] = String(v);
      }
    }

    const tool: EnterpriseCustomTool = {
      id,
      name: cleanName,
      description: (input.description ?? existing?.description ?? "").trim().slice(0, 300),
      url: check.url!.toString(),
      method,
      timeoutMs,
      headers: cleanHeaders,
      ...(sealedApiKey ? { sealedApiKey } : {}),
      authHeaderName: (() => {
        const rawAuthHdr = (input.authHeaderName ?? existing?.authHeaderName ?? "Authorization").trim() || "Authorization";
        if (FORBIDDEN_HEADERS.has(rawAuthHdr.toLowerCase())) {
          throw new Error("forbidden_auth_header_name");
        }
        return rawAuthHdr;
      })(),
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdBy: existing?.createdBy ?? actor,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.state.tools[id] = tool;
    this.state.updatedAt = now;
    this.save();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.custom_tool_upserted", {
      toolId: id,
      urlHost: check.url!.hostname,
      method,
    });
    return this.listToolsMasked().find((t) => t.id === id)!;
  }

  public deleteTool(toolId: string, actor = "admin"): boolean {
    if (!this.state.tools[toolId]) return false;
    delete this.state.tools[toolId];
    this.state.updatedAt = Date.now();
    this.save();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.custom_tool_deleted", { toolId });
    return true;
  }

  public async invokeTool(
    input: {
      toolId: string;
      actorIdentifier: string;
      payload?: Record<string, unknown>;
    },
    deps?: {
      fetchImpl?: typeof fetch;
      dnsLookup?: (host: string) => Promise<Array<{ address: string }>>;
    },
  ): Promise<{ ok: boolean; status?: number; body?: unknown; error?: string }> {
    const tool = this.state.tools[input.toolId];
    if (!tool || !tool.enabled) {
      return { ok: false, error: "tool_not_found_or_disabled" };
    }
    const abac = checkEnterpriseToolAccess({
      actorIdentifier: input.actorIdentifier,
      toolName: tool.name,
    });
    if (!abac.allowed) {
      return { ok: false, error: abac.reason || "abac_denied" };
    }
    const safeCheck = await validateSafeExternalUrl(tool.url, deps?.dnsLookup);
    if (!safeCheck.ok) {
      getWorkspaceAuditLedger().append("default", input.actorIdentifier, "enterprise.custom_tool_ssrf_blocked", {
        toolId: tool.id,
        reason: safeCheck.reason,
      });
      return { ok: false, error: safeCheck.reason || "ssrf_blocked" };
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...tool.headers,
    };
    const apiKey = unsealToolKey(tool.sealedApiKey, this.encKey);
    if (apiKey) {
      headers[tool.authHeaderName] =
        tool.authHeaderName.toLowerCase() === "authorization" && !apiKey.toLowerCase().startsWith("bearer ")
          ? `Bearer ${apiKey}`
          : apiKey;
    }
    try {
      if (!deps?.fetchImpl && safeCheck.pinnedIp) {
        // Production path: DNS-pinned https.request (eliminates DNS-rebinding TOCTOU, disables redirects, caps body at 64KB)
        const targetUrl = safeCheck.url!;
        const pinnedIp = safeCheck.pinnedIp;
        const bodyStr = tool.method !== "GET" && input.payload ? JSON.stringify(input.payload) : undefined;
        const resPinned = await new Promise<{ ok: boolean; status: number; text: string; error?: string }>((resolve) => {
          const req = httpsRequest(
            {
              hostname: targetUrl.hostname,
              port: targetUrl.port ? Number(targetUrl.port) : 443,
              path: `${targetUrl.pathname}${targetUrl.search}`,
              method: tool.method,
              headers: {
                ...headers,
                ...(bodyStr ? { "Content-Length": String(Buffer.byteLength(bodyStr)) } : {}),
              },
              servername: targetUrl.hostname,
              timeout: tool.timeoutMs,
              lookup: (_h, _opts, cb) => cb(null, pinnedIp, isIP(pinnedIp) === 6 ? 6 : 4),
            },
            (res) => {
              const status = res.statusCode ?? 500;
              if (status >= 300 && status < 400) {
                res.destroy();
                resolve({ ok: false, status, text: "", error: "redirect_blocked_ssrf" });
                return;
              }
              const cl = Number(res.headers["content-length"] ?? 0);
              if (Number.isFinite(cl) && cl > 1_048_576) {
                res.destroy();
                resolve({ ok: false, status, text: "", error: "response_too_large_max_1mb" });
                return;
              }
              const chunks: Buffer[] = [];
              let total = 0;
              res.on("data", (chunk: Buffer) => {
                total += chunk.length;
                if (total <= 65_536) chunks.push(chunk);
                else res.destroy();
              });
              res.on("end", () => {
                resolve({ ok: status >= 200 && status < 300, status, text: Buffer.concat(chunks).toString("utf8") });
              });
              res.on("close", () => {
                resolve({ ok: status >= 200 && status < 300, status, text: Buffer.concat(chunks).toString("utf8") });
              });
            },
          );
          req.on("timeout", () => {
            req.destroy();
            resolve({ ok: false, status: 504, text: "", error: "tool_timeout" });
          });
          req.on("error", (err) => {
            resolve({ ok: false, status: 502, text: "", error: err.message || "tool_fetch_failed" });
          });
          if (bodyStr) req.write(bodyStr);
          req.end();
        });
        if (resPinned.error) return { ok: false, status: resPinned.status, error: resPinned.error };
        let parsed: unknown = resPinned.text.slice(0, 4000);
        try { parsed = JSON.parse(resPinned.text); } catch {}
        getWorkspaceAuditLedger().append("default", input.actorIdentifier, "enterprise.custom_tool_invoked", {
          toolId: tool.id,
          status: resPinned.status,
        });
        return { ok: resPinned.ok, status: resPinned.status, body: parsed };
      }

      const fetchFn = deps?.fetchImpl ?? fetch;
      const resp = await fetchFn(safeCheck.url!.toString(), {
        method: tool.method,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(tool.timeoutMs),
        ...(tool.method !== "GET" && input.payload ? { body: JSON.stringify(input.payload) } : {}),
      });
      const cl = Number(resp.headers?.get?.("content-length") ?? 0);
      if (Number.isFinite(cl) && cl > 1_048_576) {
        return { ok: false, error: "response_too_large_max_1mb" };
      }
      let text = "";
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          totalBytes += value.byteLength;
          if (totalBytes > 65_536) {
            chunks.push(value.slice(0, Math.max(0, 65_536 - (totalBytes - value.byteLength))));
            try { await reader.cancel(); } catch {}
            break;
          }
          chunks.push(value);
        }
        text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
      } else {
        text = (await resp.text()).slice(0, 65_536);
      }
      let parsed: unknown = text.slice(0, 4000);
      try {
        parsed = JSON.parse(text);
      } catch {}
      getWorkspaceAuditLedger().append("default", input.actorIdentifier, "enterprise.custom_tool_invoked", {
        toolId: tool.id,
        status: resp.status,
      });
      return { ok: resp.ok, status: resp.status, body: parsed };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "tool_fetch_failed" };
    }
  }
}

let globalToolsMgr: EnterpriseToolsManager | null = null;
export function getEnterpriseToolsManager(): EnterpriseToolsManager {
  if (!globalToolsMgr) globalToolsMgr = new EnterpriseToolsManager();
  return globalToolsMgr;
}
export function resetEnterpriseToolsManagerForTest(): void {
  globalToolsMgr = null;
}
