import { inflateRawSync } from "node:zlib";
import { getEnterpriseGovernanceStore, ROLE_DEFAULT_MAX_TIER, type DataClassificationTier, type EmployeeRole } from "./enterprise-governance.ts";
import { getEnterpriseTeamOrchestrator } from "./enterprise-team.ts";
import { getEnterpriseMemoryIndex } from "./enterprise-memory-index.ts";
import { getEnterpriseStateStore } from "./enterprise-state.ts";
import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";

export type BlueprintId = "pharma_healthcare" | "ecommerce_retail" | "b2b_agency" | "sme_standard";

export interface BlueprintEmployeeSeed {
  email: string;
  name: string;
  role: EmployeeRole;
  zone: string;
  maxDataTier?: DataClassificationTier;
}

export interface BlueprintReminderSeed {
  title: string;
  schedule: "hourly" | "daily_0900" | "daily_1700" | "weekly_mon";
  targetZone: string;
  targetChannel: "dashboard" | "group_chat";
}

export interface BlueprintBotProfileSeed {
  botId: string;
  botName: string;
  zone: string;
  roleTitle: string;
  systemHint: string;
}

export interface IndustryBlueprint {
  id: BlueprintId;
  name: string;
  badge: string;
  description: string;
  zones: string[];
  minMarginPercent: number;
  monthlyBudgetCapUsd: number;
  dlpEnabled: boolean;
  censorshipEnabled: boolean;
  forbiddenTopics: string[];
  botProfiles: BlueprintBotProfileSeed[];
  reminders: BlueprintReminderSeed[];
}

export const INDUSTRY_BLUEPRINTS: Record<BlueprintId, IndustryBlueprint> = {
  pharma_healthcare: {
    id: "pharma_healthcare",
    name: "Dược phẩm / Y tế / TPCN",
    badge: "Y tế & Dược",
    description: "Chuẩn phân phối dược phẩm & dinh dưỡng y học: Sales B2B bệnh viện/nhà thuốc, P&L & Margin Guard, theo dõi lô/HSD (FEFO), DLP bảo mật giá nhập.",
    zones: ["sales", "finance", "operations", "marketing"],
    minMarginPercent: 18,
    monthlyBudgetCapUsd: 150,
    dlpEnabled: true,
    censorshipEnabled: true,
    forbiddenTopics: [
      "giá vốn nhập khẩu",
      "chiết khấu nội bộ bí mật",
      "hồ sơ bệnh nhân chưa mã hóa",
      "bảng lương nội bộ",
    ],
    botProfiles: [
      {
        botId: "dept-sales",
        botName: "Trợ lý Kinh doanh B2B",
        zone: "sales",
        roleTitle: "Sales & Nhà thuốc / Bệnh viện",
        systemHint: "Hỗ trợ báo giá, kiểm soát biên chiết khấu, chăm sóc nhà thuốc & bệnh viện.",
      },
      {
        botId: "dept-finance",
        botName: "Trợ lý Tài chính P&L",
        zone: "finance",
        roleTitle: "P&L & Margin Guard",
        systemHint: "Theo dõi doanh thu, giá vốn, biên lợi nhuận ròng và công nợ đại lý.",
      },
      {
        botId: "dept-operations",
        botName: "Trợ lý Kho & FEFO",
        zone: "operations",
        roleTitle: "Kho vận & Hạn sử dụng (FEFO)",
        systemHint: "Giám sát lô hàng, cảnh báo hàng cận date, tối ưu tồn kho và giao vận.",
      },
      {
        botId: "dept-marketing",
        botName: "Trợ lý Marketing Y khoa",
        zone: "marketing",
        roleTitle: "Nội dung chuẩn y khoa",
        systemHint: "Soạn tài liệu tư vấn khoa học, truyền thông sản phẩm đúng chuẩn y tế.",
      },
    ],
    reminders: [
      {
        title: "Tổng hợp doanh số tuần, công nợ đại lý & cảnh báo chiết khấu vượt ngưỡng",
        schedule: "weekly_mon",
        targetZone: "sales",
        targetChannel: "group_chat",
      },
      {
        title: "Kiểm tra tồn kho cận hạn sử dụng (FEFO) và đơn hàng chậm giao trong ngày",
        schedule: "daily_1700",
        targetZone: "operations",
        targetChannel: "dashboard",
      },
    ],
  },
  ecommerce_retail: {
    id: "ecommerce_retail",
    name: "Thương mại Điện tử / Bán lẻ",
    badge: "TMĐT & Bán lẻ",
    description: "Tối ưu vận hành đa sàn & cửa hàng: CSKH 24/7, kiểm soát tồn kho, theo dõi Ads ROAS và biên lợi nhuận từng SKU.",
    zones: ["sales", "marketing", "operations", "finance"],
    minMarginPercent: 15,
    monthlyBudgetCapUsd: 120,
    dlpEnabled: true,
    censorshipEnabled: true,
    forbiddenTopics: [
      "giá sỉ nhập kho",
      "token tài khoản quảng cáo",
      "data số điện thoại khách hàng thô",
    ],
    botProfiles: [
      {
        botId: "dept-sales",
        botName: "Trợ lý CSKH & Chốt đơn",
        zone: "sales",
        roleTitle: "Tư vấn & Chốt đơn đa kênh",
        systemHint: "Tư vấn sản phẩm, xử lý đơn hàng và giải đáp khiếu nại khách hàng.",
      },
      {
        botId: "dept-marketing",
        botName: "Trợ lý Ads & Nội dung",
        zone: "marketing",
        roleTitle: "Performance Marketing & ROAS",
        systemHint: "Đánh giá hiệu quả chiến dịch quảng cáo, viết kịch bản bán hàng.",
      },
      {
        botId: "dept-operations",
        botName: "Trợ lý Tồn kho & Giao vận",
        zone: "operations",
        roleTitle: "Kho hàng & Tỷ lệ hoàn đơn",
        systemHint: "Cảnh báo SKU sắp hết hàng và đơn giao chậm/hoàn hủy.",
      },
    ],
    reminders: [
      {
        title: "Báo cáo nhanh đơn hàng, tỷ lệ hoàn và SKU sắp hết tồn kho đầu ngày",
        schedule: "daily_0900",
        targetZone: "operations",
        targetChannel: "dashboard",
      },
      {
        title: "Tổng kết doanh thu trong ngày & hiệu quả chi phí quảng cáo (ROAS)",
        schedule: "daily_1700",
        targetZone: "marketing",
        targetChannel: "group_chat",
      },
    ],
  },
  b2b_agency: {
    id: "b2b_agency",
    name: "Dịch vụ B2B / Agency / BĐS",
    badge: "B2B & Dịch vụ",
    description: "Quản trị pipeline khách hàng, hợp đồng NDA, tiến độ bàn giao dự án và nhắc thu công nợ đúng hạn.",
    zones: ["sales", "operations", "finance", "marketing"],
    minMarginPercent: 25,
    monthlyBudgetCapUsd: 150,
    dlpEnabled: true,
    censorshipEnabled: true,
    forbiddenTopics: [
      "hợp đồng NDA mật",
      "biên lợi nhuận dự án nội bộ",
      "thông tin tài khoản ngân hàng mật",
    ],
    botProfiles: [
      {
        botId: "dept-sales",
        botName: "Trợ lý Pipeline & Báo giá",
        zone: "sales",
        roleTitle: "Kinh doanh B2B & CRM",
        systemHint: "Theo sát cơ hội bán hàng, soạn đề xuất dịch vụ và nhắc follow-up.",
      },
      {
        botId: "dept-operations",
        botName: "Trợ lý Quản trị Dự án",
        zone: "operations",
        roleTitle: "Tiến độ & SLA Khách hàng",
        systemHint: "Cảnh báo mốc bàn giao trễ hạn và phân bổ nguồn lực nhóm.",
      },
      {
        botId: "dept-finance",
        botName: "Trợ lý Công nợ & Hợp đồng",
        zone: "finance",
        roleTitle: "Tài chính & Thu hồi công nợ",
        systemHint: "Theo dõi lịch thanh toán từng đợt và biên lãi theo dự án.",
      },
    ],
    reminders: [
      {
        title: "Rà soát pipeline khách hàng tiềm năng & hợp đồng đến hạn thanh toán",
        schedule: "weekly_mon",
        targetZone: "sales",
        targetChannel: "group_chat",
      },
      {
        title: "Kiểm tra mốc bàn giao dự án có nguy cơ trễ SLA cuối ngày",
        schedule: "daily_1700",
        targetZone: "operations",
        targetChannel: "dashboard",
      },
    ],
  },
  sme_standard: {
    id: "sme_standard",
    name: "Doanh nghiệp SME Tiêu chuẩn",
    badge: "SME Đa ngành",
    description: "Bộ khung gọn nhẹ sẵn sàng chạy ngay: Trợ lý CEO, Kinh doanh, Tài chính và Hành chính Nhân sự.",
    zones: ["sales", "finance", "hr", "operations"],
    minMarginPercent: 20,
    monthlyBudgetCapUsd: 100,
    dlpEnabled: true,
    censorshipEnabled: true,
    forbiddenTopics: [
      "bảng lương nội bộ",
      "mật khẩu hệ thống",
      "giá vốn nội bộ",
    ],
    botProfiles: [
      {
        botId: "dept-sales",
        botName: "Trợ lý Kinh doanh",
        zone: "sales",
        roleTitle: "Bán hàng & CSKH",
        systemHint: "Hỗ trợ bán hàng, báo giá và chăm sóc khách hàng.",
      },
      {
        botId: "dept-finance",
        botName: "Trợ lý Tài chính",
        zone: "finance",
        roleTitle: "Thu chi & P&L",
        systemHint: "Theo dõi doanh thu, chi phí và báo cáo lãi ròng.",
      },
      {
        botId: "dept-hr",
        botName: "Trợ lý Hành chính Nhân sự",
        zone: "hr",
        roleTitle: "Nội quy & Nhân sự",
        systemHint: "Hỗ trợ nội quy công ty, onboarding và lịch trình nội bộ.",
      },
    ],
    reminders: [
      {
        title: "Tổng hợp mục tiêu giao ban đầu tuần cho Ban Giám đốc",
        schedule: "weekly_mon",
        targetZone: "all",
        targetChannel: "group_chat",
      },
      {
        title: "Báo cáo nhanh đầu việc tồn đọng cuối ngày",
        schedule: "daily_1700",
        targetZone: "all",
        targetChannel: "dashboard",
      },
    ],
  },
};

export function listIndustryBlueprints(): IndustryBlueprint[] {
  return Object.values(INDUSTRY_BLUEPRINTS);
}

export function resolveBlueprintByText(input: string): IndustryBlueprint | null {
  const s = input.toLowerCase();
  if (s === "pharma_healthcare" || /dược|duoc|y tế|y te|tpcn|pharma|nutricomp|bệnh viện|nhà thuốc/.test(s)) {
    return INDUSTRY_BLUEPRINTS.pharma_healthcare;
  }
  if (s === "ecommerce_retail" || /tmđt|tmdt|thương mại điện tử|bán lẻ|ban le|ecommerce|shop|sàn/.test(s)) {
    return INDUSTRY_BLUEPRINTS.ecommerce_retail;
  }
  if (s === "b2b_agency" || /b2b|agency|bất động sản|bds|dịch vụ|dich vu|tư vấn/.test(s)) {
    return INDUSTRY_BLUEPRINTS.b2b_agency;
  }
  if (s === "sme_standard" || /sme|tiêu chuẩn|tieu chuan|tổng hợp|tong hop|cơ bản|co ban/.test(s)) {
    return INDUSTRY_BLUEPRINTS.sme_standard;
  }
  return null;
}

export interface ApplyBlueprintOptions {
  blueprintId: BlueprintId;
  companyName?: string;
  ceoEmail?: string;
  ceoPhone?: string;
  minMarginPercent?: number;
  monthlyBudgetCapUsd?: number;
  employees?: BlueprintEmployeeSeed[];
  selectedZones?: string[];
  setupDocFilename?: string;
  setupDocText?: string;
  actor: string;
  provisionPersonalBot?: (opts: {
    email: string;
    name: string;
    zone?: string;
    botName: string;
    namespace: string;
  }) => { id: string; name: string } | null;
}

export interface ApplyBlueprintResult {
  blueprintId: BlueprintId;
  blueprintName: string;
  companyName?: string;
  zonesConfigured: string[];
  dlpEnabled: boolean;
  forbiddenTopicsCount: number;
  minMarginPercent: number;
  monthlyBudgetCapUsd: number;
  employeesProvisioned: number;
  remindersCreated: number;
  botProfilesConfigured: number;
  setupDocumentIndexed: boolean;
}

export function applyIndustryBlueprint(opts: ApplyBlueprintOptions): ApplyBlueprintResult {
  const bp = INDUSTRY_BLUEPRINTS[opts.blueprintId];
  if (!bp) {
    throw new Error(`Unknown blueprint: ${opts.blueprintId}`);
  }
  const zones =
    Array.isArray(opts.selectedZones) && opts.selectedZones.length > 0
      ? opts.selectedZones.map((z) => normalizeZoneName(z)).filter(Boolean)
      : [...bp.zones];

  const govStore = getEnterpriseGovernanceStore();
  const currentGov = govStore.getState();
  const mergedForbidden = Array.from(
    new Set([...(currentGov.constitution.forbiddenTopics || []), ...bp.forbiddenTopics]),
  ).slice(0, 40);

  const zoneDataTiers: Record<string, DataClassificationTier> = { ...currentGov.zoneDataTiers };
  for (const z of zones) {
    zoneDataTiers[z] = z === "finance" ? "confidential" : (zoneDataTiers[z] || "zone");
  }

  govStore.updateGovernance(
    {
      constitution: {
        industry: opts.companyName?.trim() ? `${opts.companyName.trim()} — ${bp.name}` : bp.name,
        dlpEnabled: bp.dlpEnabled,
        censorshipEnabled: bp.censorshipEnabled,
        forbiddenTopics: mergedForbidden,
      },
      zoneDataTiers,
    },
    opts.actor,
  );

  const minMargin =
    typeof opts.minMarginPercent === "number" && Number.isFinite(opts.minMarginPercent) && opts.minMarginPercent > 0 && opts.minMarginPercent <= 90
      ? opts.minMarginPercent
      : bp.minMarginPercent;
  const budgetCap =
    typeof opts.monthlyBudgetCapUsd === "number" && Number.isFinite(opts.monthlyBudgetCapUsd) && opts.monthlyBudgetCapUsd >= 5 && opts.monthlyBudgetCapUsd <= 50_000
      ? opts.monthlyBudgetCapUsd
      : bp.monthlyBudgetCapUsd;

  try {
    const stateStore = getEnterpriseStateStore();
    stateStore.updateState("default", {
      marginGuard: {
        minThresholdPct: minMargin,
        maxDiscountPct: Math.max(5, Math.min(40, 35 - Math.round(minMargin / 2))),
      },
      ...(opts.companyName?.trim()
        ? {
            contextVault: {
              pillars: {
                company: opts.companyName.trim(),
                industry: bp.name,
              },
            },
          }
        : {}),
    });
  } catch {
    // non-fatal if state update is skipped in isolated unit tests
  }

  const team = getEnterpriseTeamOrchestrator();
  const existingTeam = team.getState();
  let botProfilesConfigured = 0;
  for (const prof of bp.botProfiles) {
    if (!zones.includes(prof.zone)) continue;
    try {
      team.upsertBotProfile(
        {
          botId: prof.botId,
          botName: prof.botName,
          botMode: "open",
        },
        opts.actor,
      );
      botProfilesConfigured += 1;
    } catch {
      // skip readonly system bots
    }
  }

  const existingReminderTitles = new Set(
    Object.values(existingTeam.reminders || {}).map((r) => r.title.trim().toLowerCase()),
  );
  let remindersCreated = 0;
  for (const rem of bp.reminders) {
    if (rem.targetZone !== "all" && !zones.includes(rem.targetZone)) continue;
    if (existingReminderTitles.has(rem.title.trim().toLowerCase())) continue;
    team.createReminder(
      {
        title: rem.title,
        schedule: rem.schedule,
        targetZone: rem.targetZone,
        targetChannel: rem.targetChannel,
        ianaTimezone: "Asia/Ho_Chi_Minh",
        workStartHour: 8,
        workEndHour: 19,
        ownerEmail: opts.ceoEmail,
      },
      opts.actor,
    );
    remindersCreated += 1;
  }

  let employeesProvisioned = 0;
  const employeeList = Array.isArray(opts.employees) ? opts.employees.slice(0, 30) : [];
  for (const emp of employeeList) {
    const email = emp.email.trim().toLowerCase();
    if (!email.includes("@")) continue;
    const role: EmployeeRole = emp.role in ROLE_DEFAULT_MAX_TIER ? emp.role : "member";
    const existingEmp = govStore.getState().employees[email];
    let botId = existingEmp?.personalBotId;
    let botName = existingEmp?.personalBotName || `Trợ lý ${emp.name || email.split("@")[0]}`;
    if (!botId && opts.provisionPersonalBot) {
      const created = opts.provisionPersonalBot({
        email,
        name: emp.name || email.split("@")[0]!,
        zone: emp.zone || zones[0] || "sales",
        botName,
        namespace: `work-context/${email}`,
      });
      if (created) {
        botId = created.id;
        botName = created.name;
      }
    }
    govStore.upsertEmployee(
      {
        email,
        name: emp.name || email.split("@")[0]!,
        role,
        zone: emp.zone || zones[0] || "sales",
        maxDataTier: emp.maxDataTier ?? ROLE_DEFAULT_MAX_TIER[role],
        personalBotId: botId,
        personalBotName: botName,
      },
      opts.actor,
    );
    employeesProvisioned += 1;
  }

  let setupDocumentIndexed = false;
  if (opts.setupDocText && opts.setupDocText.trim().length > 20) {
    try {
      getEnterpriseMemoryIndex().ingestUploadedDocument({
        filename: opts.setupDocFilename?.trim() || "enterprise-setup-profile.md",
        buffer: Buffer.from(opts.setupDocText, "utf8"),
        zone: "all",
        dataTier: "internal",
        preloadMode: "preload",
        actor: opts.actor,
      });
      setupDocumentIndexed = true;
    } catch {
      setupDocumentIndexed = false;
    }
  }

  getWorkspaceAuditLedger().append("default", opts.actor, "enterprise.blueprint_applied", {
    blueprintId: bp.id,
    companyName: opts.companyName || null,
    zones,
    minMarginPercent: minMargin,
    monthlyBudgetCapUsd: budgetCap,
    employeesProvisioned,
    remindersCreated,
    botProfilesConfigured,
    setupDocumentIndexed,
  });

  return {
    blueprintId: bp.id,
    blueprintName: bp.name,
    companyName: opts.companyName?.trim() || undefined,
    zonesConfigured: zones,
    dlpEnabled: bp.dlpEnabled,
    forbiddenTopicsCount: mergedForbidden.length,
    minMarginPercent: minMargin,
    monthlyBudgetCapUsd: budgetCap,
    employeesProvisioned,
    remindersCreated,
    botProfilesConfigured,
    setupDocumentIndexed,
  };
}

export interface ParsedSetupFilePlan {
  companyName?: string;
  suggestedBlueprintId: BlueprintId;
  suggestedBlueprintName: string;
  ceoEmail?: string;
  ceoPhone?: string;
  minMarginPercent?: number;
  monthlyBudgetCapUsd?: number;
  employees: BlueprintEmployeeSeed[];
  extractedCharCount: number;
  previewText: string;
}

const ZONE_KEYWORDS: Array<{ zone: string; re: RegExp }> = [
  { zone: "sales", re: /kinh doanh|sales|bán hàng|ban hang|cskh|nhà thuốc|bệnh viện/i },
  { zone: "finance", re: /tài chính|tai chinh|kế toán|ke toan|finance|p&l|công nợ/i },
  { zone: "operations", re: /kho|vận hành|van hanh|operations|logistics|giao hàng|fefo/i },
  { zone: "marketing", re: /marketing|truyền thông|truyen thong|pr|ads|content/i },
  { zone: "hr", re: /nhân sự|nhan su|hành chính|hanh chinh|hr/i },
];

export function normalizeZoneName(raw: string | undefined): string {
  if (!raw || !raw.trim()) return "sales";
  const cleaned = raw.trim().toLowerCase();
  for (const item of ZONE_KEYWORDS) {
    if (item.re.test(cleaned)) return item.zone;
  }
  const slug = cleaned
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "sales";
}

function extractDocxXmlText(buffer: Buffer): string | null {
  // Parse ZIP local file headers to locate word/document.xml safely without external deps
  let offset = 0;
  let entries = 0;
  while (offset + 30 <= buffer.length && entries < 256) {
    entries += 1;
    if (buffer.readUInt32LE(offset) !== 0x04034b50) break;
    const compression = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const entryName = buffer.toString("utf8", nameStart, nameStart + nameLen);
    if (entryName === "word/document.xml" && compSize > 0 && dataStart + compSize <= buffer.length) {
      const slice = buffer.subarray(dataStart, dataStart + compSize);
      const xml = (compression === 8 ? inflateRawSync(slice, { maxOutputLength: 4 * 1024 * 1024 }) : slice.subarray(0, 4 * 1024 * 1024)).toString("utf8");
      return xml
        .replace(/<w:p[^>]*>/g, "\n")
        .replace(/<w:tab\/>/g, " ")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/[^\S\r\n]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }
    if (compSize === 0) break;
    offset = dataStart + compSize;
  }
  return null;
}

export function extractTextFromSetupUpload(filename: string, buffer: Buffer): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".csv") || lower.endsWith(".json")) {
    return buffer.toString("utf8");
  }
  if (lower.endsWith(".docx")) {
    try {
      const docxText = extractDocxXmlText(buffer);
      if (docxText && docxText.length > 0) return docxText;
    } catch {
      // fall through
    }
  }
  const raw = buffer.toString("utf8");
  return raw.replace(/<[^>]+>/g, " ").replace(/[^\S\r\n]+/g, " ").trim();
}

export function parseSetupDocumentToPlan(_filename: string, rawText: string): ParsedSetupFilePlan {
  const text = rawText.replace(/\r\n/g, "\n").trim();
  const bp = resolveBlueprintByText(text) ?? INDUSTRY_BLUEPRINTS.sme_standard;

  let companyName: string | undefined;
  const companyMatch =
    /(?:tên công ty|công ty|doanh nghiệp|company)\s*[:：-]\s*([^\n]{3,90})/i.exec(text) ||
    /(Công\s+[Tt]y\s+(?:Cổ\s+Phần|TNHH|CP)[^\n,;]{2,70})/.exec(text);
  if (companyMatch?.[1]) {
    companyName = companyMatch[1].trim().replace(/[|•]+$/, "").trim();
  }

  const phoneMatch = /(?:ceo|giám đốc|chủ tịch|sđt|điện thoại|zalo)[^\n]{0,40}?((?:\+?84|0)[35789]\d{8})/i.exec(text);
  const ceoPhone = phoneMatch?.[1]?.replace(/^\+/, "");

  const marginMatch = /(?:biên lợi nhuận|lãi ròng|margin)[^\n]{0,30}?(\d{1,2}(?:\.\d+)?)\s*%/i.exec(text);
  const minMarginPercent = marginMatch ? Math.min(80, Math.max(5, Number(marginMatch[1]))) : bp.minMarginPercent;

  const budgetMatch =
    /(?:ngân sách|budget)[^\n]{0,30}?\$\s*(\d{2,5})/i.exec(text) ||
    /(?:ngân sách|budget)[^\n]{0,30}?(\d{2,5})\s*(?:usd|\$)/i.exec(text);
  const monthlyBudgetCapUsd = budgetMatch ? Math.min(20_000, Math.max(10, Number(budgetMatch[1]))) : bp.monthlyBudgetCapUsd;

  const seenEmails = new Set<string>();
  const employees: BlueprintEmployeeSeed[] = [];
  let ceoEmail: string | undefined;
  const lines = text.split("\n");
  for (const line of lines) {
    const emailMatches = line.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g);
    if (!emailMatches) continue;
    for (const rawEmail of emailMatches) {
      const email = rawEmail.toLowerCase();
      if (seenEmails.has(email)) continue;
      seenEmails.add(email);
      const isCeoLine = /\b(ceo|owner|giám đốc|chủ tịch|founder|admin)\b/i.test(line);
      const isManagerLine = /\b(trưởng phòng|manager|quản lý|lead)\b/i.test(line);
      if (isCeoLine && !ceoEmail) ceoEmail = email;
      const role: EmployeeRole = isCeoLine ? "admin" : isManagerLine ? "manager" : "member";
      const zone = normalizeZoneName(line);
      const beforeEmail = line.slice(0, line.indexOf(rawEmail)).replace(/[|,-]+/g, " ").trim();
      const nameTokens = beforeEmail
        .replace(/^(?:\d+[.)]\s*|[-*•]\s*)/, "")
        .replace(/\b(email|sđt|phòng|ban|nhân viên|quản lý|trưởng phòng|ceo|admin)\b[:：]?/gi, "")
        .trim();
      const name =
        nameTokens.length >= 2 && nameTokens.length <= 45
          ? nameTokens
          : email.split("@")[0]!.replace(/[._-]+/g, " ");
      employees.push({ email, name, role, zone });
      if (employees.length >= 25) break;
    }
    if (employees.length >= 25) break;
  }

  return {
    companyName,
    suggestedBlueprintId: bp.id,
    suggestedBlueprintName: bp.name,
    ceoEmail,
    ceoPhone,
    minMarginPercent,
    monthlyBudgetCapUsd,
    employees,
    extractedCharCount: text.length,
    previewText: text.slice(0, 2000),
  };
}
