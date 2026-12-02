import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { freemem, tmpdir, totalmem } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";
import { getEnterpriseBrainStore } from "./enterprise-brain.ts";
import { getEnterpriseGovernanceStore, getExecutionTelemetrySummary, listExecutionTraces, type EnterpriseExecutionTrace } from "./enterprise-governance.ts";
import { getSchedulerLaneStats } from "./enterprise-scheduler-lanes.ts";
import { getEnterpriseOmnichannelGateway } from "./enterprise-omnichannel.ts";
import { getEnterpriseTeamOrchestrator } from "./enterprise-team.ts";

export interface SealedTenantSecret {
  version: number;
  ciphertext: string; // enc:dek:v<N>:iv:tag:hex
  updatedAt: number;
  updatedBy: string;
}

export interface TenantKeyRecord {
  tenantId: string;
  keyVersion: number;
  wrappedDek: string; // enc:kek:iv:tag:hex
  previousWrappedDeks?: Record<number, string>;
  createdAt: number;
  rotatedAt: number;
  rotatedBy: string;
  encryptedSecrets: Record<string, SealedTenantSecret>;
}

export interface SovereigntyKeyStoreState {
  tenants: Record<string, TenantKeyRecord>;
  updatedAt: number;
}

export interface CeoConsoleSnapshot {
  tenantId: string;
  generatedAt: string;
  organization: {
    activeEmployees: number;
    offboardedEmployees: number;
    zones: Array<{
      zone: string;
      employees: number;
      openTasks: number;
      completedTasks: number;
      blockedTasks: number;
      decisions: number;
      knowledge: number;
    }>;
  };
  productivity: {
    totalTasks: number;
    completedTasks: number;
    reviewNeededTasks: number;
    blockedTasks: number;
    completionRatePct: number;
    totalDagWorkflows: number;
    totalDagRuns: number;
    completedDagRuns: number;
  };
  knowledge: {
    approvedDecisions: number;
    proposedDecisions: number;
    approvedKnowledge: number;
    proposedKnowledge: number;
    totalKnowledgeUsage: number;
    handoversCount: number;
  };
  security: {
    dlpEventsCount: number;
    confidentialReroutesCount: number;
    offboardBlocksCount: number;
    dekKeyVersion: number;
    dekRotatedAt: number;
    sealedSecretsCount: number;
    sealedSecretNames: string[];
    omnichannelCount: number;
    activeChannelBindings: number;
    merkleIntegrityValid: boolean;
  };
  aiSpend: {
    totalCostUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    byModel: Array<{ model: string; turns: number; costUsd: number }>;
  };
  telemetry: {
    totalRequests: number;
    avgLatencyMs: number;
    errorRatePct: number;
    totalTokens: number;
  };
  runtimeHealth: {
    zaloGateway: "ok" | "idle";
    telegramBot: "ok" | "idle";
    llmProviders: "ok" | "degraded";
    diskFreeGb: number;
    ramUsedPct: number;
    schedulerLanes: ReturnType<typeof getSchedulerLaneStats>;
  };
  activityLog: Array<{ ts: number; actor: string; action: string; summaryVi: string }>;
  recentTraces: EnterpriseExecutionTrace[];
}

function deriveMasterKek(filePath: string): Buffer {
  const raw =
    process.env.RAI2_MASTER_KEK ||
    process.env.RAI2_VAULT_KEY ||
    process.env.OMB_SESSION_SECRET ||
    `${filePath}:rai2-master-kek-v1`;
  return scryptSync(raw, "rai2-envelope-kek-salt", 32);
}

function encryptWithKey(plaintext: string, key: Buffer, prefix: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${prefix}:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptWithKey(token: string, key: Buffer, expectedPrefix: string): string {
  if (!token.startsWith(`${expectedPrefix}:`)) {
    throw new Error("Invalid envelope ciphertext prefix");
  }
  const rest = token.slice(expectedPrefix.length + 1);
  const parts = rest.split(":");
  if (parts.length !== 3) throw new Error("Malformed envelope ciphertext");
  const iv = Buffer.from(parts[0]!, "hex");
  const tag = Buffer.from(parts[1]!, "hex");
  const data = Buffer.from(parts[2]!, "hex");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}


function toPdfAscii(input: string): string {
  return input
    .replace(/[đ]/g, "d")
    .replace(/[Đ]/g, "D")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "?");
}

function escapePdfText(input: string): string {
  return toPdfAscii(input).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function wrapLines(lines: string[], maxChars = 88): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const clean = toPdfAscii(raw);
    if (clean.length <= maxChars) {
      out.push(clean);
      continue;
    }
    let rest = clean;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf(" ", maxChars);
      if (cut < 20) cut = maxChars;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest.length > 0) out.push(rest);
  }
  return out;
}

function buildPdfFromLines(rawLines: string[]): Buffer {
  const lines = wrapLines(rawLines, 88);
  const linesPerPage = 46;
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage));
  }
  if (pages.length === 0) pages.push(["RAI2 Enterprise Sovereign Export"]);

  // Object layout:
  // 1: Catalog, 2: Pages, 3: Font (Helvetica), then per page: contentObj, pageObj
  const objects: string[] = [];
  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj");

  const pageRefs: string[] = [];
  const baseObjId = 4;
  for (let p = 0; p < pages.length; p++) {
    const pageObjId = baseObjId + p * 2 + 1;
    pageRefs.push(`${pageObjId} 0 R`);
  }
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${pages.length} >>\nendobj`);
  objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj");

  for (let p = 0; p < pages.length; p++) {
    const contentObjId = baseObjId + p * 2;
    const pageObjId = contentObjId + 1;
    const ops: string[] = ["BT", "/F1 10 Tf", "48 756 Td", "14 TL"];
    for (let idx = 0; idx < pages[p].length; idx++) {
      const escaped = escapePdfText(pages[p][idx]);
      ops.push(idx === 0 ? `(${escaped}) Tj` : `T* (${escaped}) Tj`);
    }
    ops.push("ET");
    const streamStr = ops.join("\n");
    const streamLen = Buffer.byteLength(streamStr, "latin1");
    objects.push(`${contentObjId} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamStr}\nendstream\nendobj`);
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj`
    );
  }

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += obj + "\n";
  }
  const xrefOffset = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

export class EnterpriseSovereigntyManager {
  private readonly filePath: string;
  private readonly masterKek: Buffer;
  private state: SovereigntyKeyStoreState;

  constructor(dataDir?: string) {
    const baseDir =
      dataDir ||
      process.env.RAI2_DATA_DIR ||
      process.env.OMB_DATA_DIR ||
      process.env.DATA_DIR ||
      "/tmp";
    this.filePath = join(baseDir, "enterprise-keys.json");
    this.masterKek = deriveMasterKek(this.filePath);
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): SovereigntyKeyStoreState {
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<SovereigntyKeyStoreState>;
        return {
          tenants: parsed.tenants ?? {},
          updatedAt: parsed.updatedAt ?? Date.now(),
        };
      } catch {
        // Fallback
      }
    }
    return { tenants: {}, updatedAt: Date.now() };
  }

  private saveToDisk(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  private sanitizeTenantId(raw?: string): string {
    const clean = (raw ?? "default").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
    if (!clean || clean === "__proto__" || clean === "constructor" || clean === "prototype") {
      return "default";
    }
    return clean;
  }

  public ensureTenantKey(tenantId = "default", actor = "system"): TenantKeyRecord {
    const tid = this.sanitizeTenantId(tenantId);
    let rec = this.state.tenants[tid];
    if (!rec) {
      const now = Date.now();
      const dek = randomBytes(32);
      rec = {
        tenantId: tid,
        keyVersion: 1,
        wrappedDek: encryptWithKey(dek.toString("hex"), this.masterKek, "enc:kek"),
        createdAt: now,
        rotatedAt: now,
        rotatedBy: actor,
        encryptedSecrets: {},
      };
      this.state.tenants[tid] = rec;
      this.state.updatedAt = now;
      this.saveToDisk();
    }
    return rec;
  }

  private unwrapDekForVersion(rec: TenantKeyRecord, version: number): Buffer {
    const wrapped = version === rec.keyVersion ? rec.wrappedDek : rec.previousWrappedDeks?.[version];
    if (!wrapped) throw new Error(`Key version v${version} not found`);
    const hex = decryptWithKey(wrapped, this.masterKek, "enc:kek");
    return Buffer.from(hex, "hex");
  }

  private unwrapDek(rec: TenantKeyRecord): Buffer {
    const hex = decryptWithKey(rec.wrappedDek, this.masterKek, "enc:kek");
    return Buffer.from(hex, "hex");
  }

  public getKeyStatusMasked(tenantId = "default"): {
    tenantId: string;
    keyVersion: number;
    rotatedAt: number;
    rotatedBy: string;
    secretNames: string[];
  } {
    const rec = this.ensureTenantKey(tenantId);
    return {
      tenantId: rec.tenantId,
      keyVersion: rec.keyVersion,
      rotatedAt: rec.rotatedAt,
      rotatedBy: rec.rotatedBy,
      secretNames: Object.keys(rec.encryptedSecrets),
    };
  }

  public sealTenantSecret(tenantId: string, secretName: string, plaintext: string, actor = "admin"): void {
    tenantId = this.sanitizeTenantId(tenantId);
    const name = secretName.trim().slice(0, 100);
    if (!name || !plaintext || name === "__proto__" || name === "constructor" || name === "prototype") {
      throw new Error("valid secretName and plaintext are required");
    }
    if (plaintext.length > 16_384) {
      throw new Error("secret plaintext exceeds 16KB cap");
    }
    const rec = this.ensureTenantKey(tenantId, actor);
    const dek = this.unwrapDek(rec);
    const now = Date.now();
    rec.encryptedSecrets[name] = {
      version: rec.keyVersion,
      ciphertext: encryptWithKey(plaintext, dek, `enc:dek:v${rec.keyVersion}`),
      updatedAt: now,
      updatedBy: actor,
    };
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append(tenantId, actor, "enterprise.secret_sealed", {
      secretName: name,
      keyVersion: rec.keyVersion,
    });
  }

  public deleteTenantSecret(tenantId: string, secretName: string, actor = "admin"): boolean {
    const tid = this.sanitizeTenantId(tenantId);
    const name = secretName.trim();
    const rec = this.state.tenants[tid];
    if (!rec || !name || !(name in rec.encryptedSecrets)) return false;
    delete rec.encryptedSecrets[name];
    this.state.updatedAt = Date.now();
    this.saveToDisk();
    getWorkspaceAuditLedger().append(tid, actor, "enterprise.secret_deleted", { secretName: name });
    return true;
  }

  public unsealTenantSecret(tenantId: string, secretName: string): string | null {
    const rec = this.state.tenants[this.sanitizeTenantId(tenantId)];
    if (!rec) return null;
    const entry = rec.encryptedSecrets[secretName.trim()];
    if (!entry) return null;
    const dek = this.unwrapDek(rec);
    return decryptWithKey(entry.ciphertext, dek, `enc:dek:v${entry.version}`);
  }

  public rotateTenantDek(tenantId = "default", actor = "admin"): { keyVersion: number; reencryptedSecrets: number; rotatedAt: number } {
    tenantId = this.sanitizeTenantId(tenantId);
    const rec = this.ensureTenantKey(tenantId, actor);
    const oldDek = this.unwrapDek(rec);
    const newDek = randomBytes(32);
    const nextVersion = rec.keyVersion + 1;
    const now = Date.now();

    let count = 0;
    for (const [name, sec] of Object.entries(rec.encryptedSecrets)) {
      const plain = decryptWithKey(sec.ciphertext, oldDek, `enc:dek:v${sec.version}`);
      rec.encryptedSecrets[name] = {
        version: nextVersion,
        ciphertext: encryptWithKey(plain, newDek, `enc:dek:v${nextVersion}`),
        updatedAt: now,
        updatedBy: actor,
      };
      count += 1;
    }

    const prevMap = { ...rec.previousWrappedDeks, [rec.keyVersion]: rec.wrappedDek };
    const keepVersions = Object.keys(prevMap)
      .map(Number)
      .sort((a, b) => b - a)
      .slice(0, 10);
    const trimmedPrev: Record<number, string> = {};
    for (const v of keepVersions) trimmedPrev[v] = prevMap[v]!;
    rec.previousWrappedDeks = trimmedPrev;
    rec.keyVersion = nextVersion;
    rec.wrappedDek = encryptWithKey(newDek.toString("hex"), this.masterKek, "enc:kek");
    rec.rotatedAt = now;
    rec.rotatedBy = actor;
    this.state.updatedAt = now;
    this.saveToDisk();

    getWorkspaceAuditLedger().append(tenantId, actor, "enterprise.dek_rotated", {
      keyVersion: nextVersion,
      reencryptedSecrets: count,
    });
    return { keyVersion: nextVersion, reencryptedSecrets: count, rotatedAt: now };
  }

  public buildCeoConsoleSnapshot(tenantId = "default"): CeoConsoleSnapshot {
    const gov = getEnterpriseGovernanceStore().getState();
    const brain = getEnterpriseBrainStore().getState();
    const team = getEnterpriseTeamOrchestrator().getState();
    const omni = getEnterpriseOmnichannelGateway().getStateMasked();
    const keyStatus = this.getKeyStatusMasked(tenantId);

    const employees = Object.values(gov.employees);
    const activeEmployees = employees.filter((e) => e.status === "active").length;
    const offboardedEmployees = employees.filter((e) => e.status === "offboarded").length;

    const tasks = Object.values(team.workItems);
    const completedTasks = tasks.filter((t) => t.status === "completed" || t.status === "approved").length;
    const reviewNeededTasks = tasks.filter((t) => t.status === "review_needed").length;
    const blockedTasks = tasks.filter((t) => t.status === "blocked").length;
    const completionRatePct = tasks.length > 0 ? Math.round((completedTasks / tasks.length) * 100) : 0;

    const runs = Object.values(team.dagRuns);
    const completedDagRuns = runs.filter((r) => r.status === "completed").length;

    const decisions = Object.values(brain.decisions);
    const knowledge = Object.values(brain.knowledge);
    const totalKnowledgeUsage = knowledge.reduce((acc, k) => acc + (k.usageCount ?? 0), 0);

    // Zone breakdown
    const zoneSet = new Set<string>(["all"]);
    for (const e of employees) if (e.zone) zoneSet.add(e.zone);
    for (const t of tasks) if (t.zone) zoneSet.add(t.zone);
    for (const d of decisions) if (d.scopeZone) zoneSet.add(d.scopeZone);

    const zones = Array.from(zoneSet).map((z) => {
      const zNorm = z.trim().toLowerCase();
      return {
        zone: z,
        employees: employees.filter((e) => (e.zone ?? "all").trim().toLowerCase() === zNorm && e.status === "active").length,
        openTasks: tasks.filter((t) => t.zone.trim().toLowerCase() === zNorm && t.status !== "completed" && t.status !== "approved").length,
        completedTasks: tasks.filter((t) => t.zone.trim().toLowerCase() === zNorm && (t.status === "completed" || t.status === "approved")).length,
        blockedTasks: tasks.filter((t) => t.zone.trim().toLowerCase() === zNorm && t.status === "blocked").length,
        decisions: decisions.filter((d) => d.scopeZone.trim().toLowerCase() === zNorm && d.status === "approved").length,
        knowledge: knowledge.filter((k) => k.scopeZone.trim().toLowerCase() === zNorm && k.status === "approved").length,
      };
    });

    // Security & AI Spend telemetry from Merkle Audit
    const auditTrailRes = getEnterpriseGovernanceStore().queryAuditTrail({ limit: 2000 });
    const tidNorm = this.sanitizeTenantId(tenantId);
    const auditRecs = tidNorm === "default" ? auditTrailRes.records : auditTrailRes.records.filter((r) => r.tenantId === tidNorm);
    let dlpEventsCount = 0;
    let confidentialReroutesCount = 0;
    let offboardBlocksCount = 0;
    let totalCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    const modelMap = new Map<string, { turns: number; costUsd: number }>();

    for (const r of auditRecs) {
      if (r.action.includes("dlp")) dlpEventsCount += 1;
      if (r.action === "enterprise.confidential_llm_rerouted") confidentialReroutesCount += 1;
      if (r.action.includes("offboarded")) offboardBlocksCount += 1;
      if (r.action === "turn_settled") {
        const d = ((r as { payload?: Record<string, unknown> }).payload ?? {}) as { model?: unknown; input?: unknown; output?: unknown; costUsd?: unknown };
        const model = typeof d.model === "string" && d.model ? d.model : "unknown";
        const cost = typeof d.costUsd === "number" && Number.isFinite(d.costUsd) ? d.costUsd : 0;
        const inp = typeof d.input === "number" && Number.isFinite(d.input) ? d.input : 0;
        const out = typeof d.output === "number" && Number.isFinite(d.output) ? d.output : 0;
        totalCostUsd += cost;
        totalInputTokens += inp;
        totalOutputTokens += out;
        const cur = modelMap.get(model) ?? { turns: 0, costUsd: 0 };
        cur.turns += 1;
        cur.costUsd += cost;
        modelMap.set(model, cur);
      }
    }

    return {
      tenantId,
      generatedAt: new Date().toISOString(),
      organization: {
        activeEmployees,
        offboardedEmployees,
        zones,
      },
      productivity: {
        totalTasks: tasks.length,
        completedTasks,
        reviewNeededTasks,
        blockedTasks,
        completionRatePct,
        totalDagWorkflows: Object.keys(team.workflows).length,
        totalDagRuns: runs.length,
        completedDagRuns,
      },
      knowledge: {
        approvedDecisions: decisions.filter((d) => d.status === "approved").length,
        proposedDecisions: decisions.filter((d) => d.status === "proposed").length,
        approvedKnowledge: knowledge.filter((k) => k.status === "approved").length,
        proposedKnowledge: knowledge.filter((k) => k.status === "proposed").length,
        totalKnowledgeUsage,
        handoversCount: Object.keys(brain.handovers).length,
      },
      security: {
        dlpEventsCount,
        confidentialReroutesCount,
        offboardBlocksCount,
        dekKeyVersion: keyStatus.keyVersion,
        dekRotatedAt: keyStatus.rotatedAt,
        sealedSecretsCount: keyStatus.secretNames.length,
        sealedSecretNames: keyStatus.secretNames,
        omnichannelCount: Object.keys(omni.channels).length,
        activeChannelBindings: Object.values(omni.bindings).filter((b) => b.status === "active").length,
        merkleIntegrityValid: auditTrailRes.integrity.valid,
      },
      aiSpend: {
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
        totalInputTokens,
        totalOutputTokens,
        byModel: Array.from(modelMap.entries()).map(([model, v]) => ({
          model,
          turns: v.turns,
          costUsd: Number(v.costUsd.toFixed(6)),
        })),
      },
      telemetry: getExecutionTelemetrySummary(),
      runtimeHealth: (() => {
        const chs = Object.values(omni.channels);
        const hasZalo = chs.some((c) => c.platform === "zalo" && c.enabled);
        const hasTg = chs.some((c) => c.platform === "telegram" && c.enabled);
        let diskFreeGb = 0;
        try {
          const st = statfsSync(process.cwd());
          diskFreeGb = Number(((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3).toFixed(1));
        } catch {}
        const totMem = totalmem();
        const ramUsedPct = totMem > 0 ? Math.round(((totMem - freemem()) / totMem) * 100) : 0;
        const tel = getExecutionTelemetrySummary();
        return {
          zaloGateway: hasZalo ? "ok" : "idle",
          telegramBot: hasTg ? "ok" : "idle",
          llmProviders: tel.errorRatePct > 25 ? "degraded" : "ok",
          diskFreeGb,
          ramUsedPct,
          schedulerLanes: getSchedulerLaneStats(),
        };
      })(),
      activityLog: auditRecs.slice(-12).reverse().map((e) => {
        const mapVi: Record<string, string> = {
          "enterprise.prompt_injection_detected": "Hệ thống bảo mật vừa phát hiện và chặn mẫu Prompt Injection",
          "enterprise.custom_tool_invoked": "AI đã gọi công cụ phần mềm ngoài an toàn",
          "enterprise.custom_tool_ssrf_blocked": "Đã chặn nỗ lực truy cập địa chỉ nội bộ (Anti-SSRF)",
          "enterprise.team_task_created": "Đã giao đầu việc mới cho Đội ngũ AI",
          "enterprise.team_task_completed": "Đội ngũ AI đã hoàn tất một đầu việc",
          "enterprise.omnichannel_pairing_approved": "Quản trị viên đã duyệt khách/nhân viên mới vào nhóm chat",
          "enterprise.omnichannel_session_reset": "Đã làm mới ngữ cảnh phiên chat đa kênh",
          "enterprise.webhook_ingest_accepted": "Đã tiếp nhận sự kiện webhook từ phần mềm ngoài",
          "enterprise.sovereign_export": "Giám đốc đã xuất gói dữ liệu chủ quyền",
        };
        return {
          ts: e.timestamp,
          actor: e.actor,
          action: e.action,
          summaryVi: mapVi[e.action] || `${e.actor} thực hiện thao tác: ${e.action}`,
        };
      }),
      recentTraces: listExecutionTraces(20),
    };
  }

  public buildOpenExportBundle(rawTenantId = "default", actor = "admin"): {
    jsonBundle: Record<string, unknown>;
    markdownBundle: string;
    csvBundle: string;
    encryptedBackupPackage: {
      format: "rai2-envelope-backup-v1";
      tenantId: string;
      keyVersion: number;
      exportedAt: string;
      ciphertext: string;
    };
  } {
    const tenantId = this.sanitizeTenantId(rawTenantId);
    const gov = getEnterpriseGovernanceStore().getState();
    const brain = getEnterpriseBrainStore().getState();
    const team = getEnterpriseTeamOrchestrator().getState();
    const omni = getEnterpriseOmnichannelGateway().getStateMasked();
    const keyStatus = this.getKeyStatusMasked(tenantId);
    const auditTrail = getEnterpriseGovernanceStore().queryAuditTrail({ limit: 200 });
    const consoleSnap = this.buildCeoConsoleSnapshot(tenantId);
    const exportedAt = new Date().toISOString();

    const jsonBundle = {
      schema: "rai2-enterprise-open-export-v1",
      exportedAt,
      exportedBy: actor,
      tenantId,
      keyStatus,
      ceoConsole: consoleSnap,
      governance: gov,
      brain,
      team,
      omnichannel: omni,
      auditRecordsCount: auditTrail.records.length,
      auditRecords: auditTrail.records,
    };

    const mdLines = [
      `# HỒ SƠ XUẤT DỮ LIỆU CHỦ QUYỀN DOANH NGHIỆP (${tenantId})`,
      `- Thời điểm xuất: ${exportedAt} | Người xuất: ${actor}`,
      `- Envelope DEK Version: v${keyStatus.keyVersion} | Nhân sự active: ${consoleSnap.organization.activeEmployees}`,
      "",
      "## 1. Quyết định Công ty (Decision Ledger)",
      ...Object.values(brain.decisions).map((d) => `- [${d.status} · ${d.effectiveFrom} · ${d.scopeZone}] **${d.title}**: ${d.summary}`),
      "",
      "## 2. Kho Tri thức & Quy trình SOP (Knowledge Flywheel)",
      ...Object.values(brain.knowledge).map((k) => `- [${k.status} · ${k.kind} · Dùng ${k.usageCount} lần] **${k.title}**: ${k.content}`),
      "",
      "## 3. Quy trình DAG & Công việc Đội ngũ",
      ...Object.values(team.workflows).map((w) => `- [DAG · ${w.scopeZone}] **${w.name}**: ${w.steps.map((s) => s.title).join(" -> ")}`),
      ...Object.values(team.workItems).map((t) => `- [Task · ${t.status} · ${t.progressPct}%] **${t.title}** (${t.assignedBotName})`),
    ];

    const rec = this.ensureTenantKey(tenantId, actor);
    const dek = this.unwrapDek(rec);
    const ciphertext = encryptWithKey(JSON.stringify(jsonBundle), dek, `enc:dek:v${rec.keyVersion}`);

    getWorkspaceAuditLedger().append(tenantId, actor, "enterprise.sovereign_export", {
      keyVersion: rec.keyVersion,
      decisions: Object.keys(brain.decisions).length,
      knowledge: Object.keys(brain.knowledge).length,
      tasks: Object.keys(team.workItems).length,
    });

    const csvEscape = (v: unknown) => {
      let s = String(v ?? "");
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const csvRows = [
      ["Loại", "ID", "Tiêu đề / Tên", "Phạm vi Zone", "Trạng thái", "Chi tiết"],
      ...Object.values(gov.employees).map((e) => ["Nhân sự", e.email, e.name, e.zone || "all", e.status, `${e.role} (${e.maxDataTier})`]),
      ...Object.values(brain.decisions).map((d) => ["Quyết định", d.id, d.title, d.scopeZone, d.status, d.summary]),
      ...Object.values(brain.knowledge).map((k) => ["Tri thức", k.id, k.title, k.scopeZone, k.status, `Dùng ${k.usageCount} lần`]),
      ...Object.values(team.workItems).map((t) => ["Công việc", t.id, t.title, t.zone, t.status, `${t.progressPct}% - ${t.assignedBotName}`]),
    ];
    const csvBundle = "\uFEFF" + csvRows.map((row) => row.map(csvEscape).join(",")).join("\n");

    return {
      jsonBundle,
      markdownBundle: mdLines.join("\n"),
      csvBundle,
      encryptedBackupPackage: {
        format: "rai2-envelope-backup-v1",
        tenantId: rec.tenantId,
        keyVersion: rec.keyVersion,
        exportedAt,
        ciphertext,
      },
    };
  }


  public buildPdfExportBuffer(tenantId = "default", actor = "admin"): Buffer {
    const bundle = this.buildOpenExportBundle(tenantId, actor);
    const lines = bundle.markdownBundle
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").replace(/\*\*/g, ""));
    return buildPdfFromLines(lines);
  }

  public buildSqliteExportBuffer(tenantId = "default", actor = "admin"): Buffer {
    const bundle = this.buildOpenExportBundle(tenantId, actor);
    const gov = getEnterpriseGovernanceStore().getState();
    const brain = getEnterpriseBrainStore().getState();
    const team = getEnterpriseTeamOrchestrator().getState();
    const auditTrail = getEnterpriseGovernanceStore().queryAuditTrail({ limit: 500 });
    const tid = this.sanitizeTenantId(tenantId);
    const tmpPath = join(tmpdir(), `rai2-sovereign-${randomUUID()}.sqlite`);
    const fd = openSync(tmpPath, "w", 0o600);
    closeSync(fd);

    const db = new DatabaseSync(tmpPath);
    try {
      db.exec(`
        CREATE TABLE export_metadata (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE employees (email TEXT PRIMARY KEY, name TEXT, role TEXT, zone TEXT, max_data_tier TEXT, status TEXT);
        CREATE TABLE decisions (id TEXT PRIMARY KEY, title TEXT, summary TEXT, status TEXT, effective_from TEXT, scope_zone TEXT, approved_by TEXT);
        CREATE TABLE knowledge (id TEXT PRIMARY KEY, title TEXT, kind TEXT, content TEXT, status TEXT, scope_zone TEXT, usage_count INTEGER);
        CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT, scope_zone TEXT, steps_json TEXT);
        CREATE TABLE work_items (id TEXT PRIMARY KEY, title TEXT, zone TEXT, status TEXT, progress_pct INTEGER, assigned_bot_name TEXT);
        CREATE TABLE audit_records (id TEXT PRIMARY KEY, actor TEXT, action TEXT, timestamp TEXT, payload_json TEXT);
      `);

      const insertMeta = db.prepare("INSERT INTO export_metadata (key, value) VALUES (?, ?)");
      insertMeta.run("schema", String((bundle.jsonBundle as Record<string, unknown>).schema ?? "rai2-enterprise-open-export-v1"));
      insertMeta.run("tenantId", tid);
      insertMeta.run("exportedBy", actor);
      insertMeta.run("exportedAt", String((bundle.jsonBundle as Record<string, unknown>).exportedAt ?? new Date().toISOString()));
      insertMeta.run("keyVersion", String(bundle.encryptedBackupPackage.keyVersion));

      const insertEmp = db.prepare("INSERT INTO employees (email, name, role, zone, max_data_tier, status) VALUES (?, ?, ?, ?, ?, ?)");
      for (const e of Object.values(gov.employees)) {
        insertEmp.run(e.email, e.name, e.role, e.zone || "all", e.maxDataTier, e.status);
      }

      const insertDec = db.prepare("INSERT INTO decisions (id, title, summary, status, effective_from, scope_zone, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const d of Object.values(brain.decisions)) {
        insertDec.run(d.id, d.title, d.summary, d.status, d.effectiveFrom, d.scopeZone, d.approvedBy ?? "");
      }

      const insertKnow = db.prepare("INSERT INTO knowledge (id, title, kind, content, status, scope_zone, usage_count) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const k of Object.values(brain.knowledge)) {
        insertKnow.run(k.id, k.title, k.kind, k.content, k.status, k.scopeZone, k.usageCount);
      }

      const insertWf = db.prepare("INSERT INTO workflows (id, name, scope_zone, steps_json) VALUES (?, ?, ?, ?)");
      for (const w of Object.values(team.workflows)) {
        insertWf.run(w.id, w.name, w.scopeZone, JSON.stringify(w.steps));
      }

      const insertWork = db.prepare("INSERT INTO work_items (id, title, zone, status, progress_pct, assigned_bot_name) VALUES (?, ?, ?, ?, ?, ?)");
      for (const t of Object.values(team.workItems)) {
        insertWork.run(t.id, t.title, t.zone, t.status, t.progressPct, t.assignedBotName);
      }

      const insertAudit = db.prepare("INSERT INTO audit_records (id, actor, action, timestamp, payload_json) VALUES (?, ?, ?, ?, ?)");
      for (const a of auditTrail.records) {
        insertAudit.run(a.id, a.actor, a.action, a.timestamp, JSON.stringify(a));
      }
      db.close();
      return readFileSync(tmpPath);
    } finally {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  public decryptBackupBundle(
    pkg: { tenantId: string; keyVersion: number; ciphertext: string },
    actor = "admin",
  ): Record<string, unknown> | null {
    try {
      const tid = this.sanitizeTenantId(pkg.tenantId);
      const rec = this.state.tenants[tid];
      if (!rec) return null;
      const dek = this.unwrapDekForVersion(rec, pkg.keyVersion);
      const plain = decryptWithKey(pkg.ciphertext, dek, `enc:dek:v${pkg.keyVersion}`);
      const parsed = JSON.parse(plain) as Record<string, unknown>;
      if (parsed.schema !== "rai2-enterprise-open-export-v1") return null;
      getWorkspaceAuditLedger().append(tid, actor, "enterprise.backup_decrypted", {
        keyVersion: pkg.keyVersion,
      });
      return parsed;
    } catch {
      return null;
    }
  }

  public verifyEncryptedBackupPackage(pkg: {
    tenantId: string;
    keyVersion: number;
    ciphertext: string;
  }): { valid: boolean; schema?: string } {
    try {
      const rec = this.state.tenants[this.sanitizeTenantId(pkg.tenantId)];
      if (!rec) return { valid: false };
      const dek = this.unwrapDekForVersion(rec, pkg.keyVersion);
      const plain = decryptWithKey(pkg.ciphertext, dek, `enc:dek:v${pkg.keyVersion}`);
      const parsed = JSON.parse(plain) as { schema?: string };
      return { valid: parsed.schema === "rai2-enterprise-open-export-v1", schema: parsed.schema };
    } catch {
      return { valid: false };
    }
  }
}

let globalSovereigntyManager: EnterpriseSovereigntyManager | null = null;
export function getEnterpriseSovereigntyManager(): EnterpriseSovereigntyManager {
  if (!globalSovereigntyManager) {
    globalSovereigntyManager = new EnterpriseSovereigntyManager();
  }
  return globalSovereigntyManager;
}

export function resetEnterpriseSovereigntyManagerForTest(): void {
  globalSovereigntyManager = null;
}
