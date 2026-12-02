import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EnterpriseChatCommandEngine } from "./enterprise-chat-commands";
import {
  extractTextFromSetupUpload,
  listIndustryBlueprints,
  parseSetupDocumentToPlan,
} from "./enterprise-blueprints";
import {
  getEnterpriseGovernanceStore,
  resetEnterpriseGovernanceStoreForTest,
} from "./enterprise-governance";
import {
  getEnterpriseOmnichannelGateway,
  resetEnterpriseOmnichannelGatewayForTest,
} from "./enterprise-omnichannel";
import {
  getEnterpriseTeamOrchestrator,
  resetEnterpriseTeamOrchestratorForTest,
} from "./enterprise-team";
import { resetEnterpriseBrainStoreForTest } from "./enterprise-brain";
import { resetEnterpriseMemoryIndexForTest } from "./enterprise-memory-index";

function makeMinimalDocxBuffer(xmlBody: string): Buffer {
  const filename = Buffer.from("word/document.xml", "utf8");
  const compressed = deflateRawSync(Buffer.from(xmlBody, "utf8"));
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(8, 8); // deflate
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(Buffer.byteLength(xmlBody, "utf8"), 22);
  header.writeUInt16LE(filename.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, filename, compressed]);
}

describe("EnterpriseChatCommandEngine & Industry Blueprints (Zero-Friction + CEO RBAC)", () => {
  let tmpDir: string;
  let engine: EnterpriseChatCommandEngine;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rai2-cmd-test-"));
    process.env.OMB_DATA_DIR = tmpDir;
    resetEnterpriseGovernanceStoreForTest();
    resetEnterpriseOmnichannelGatewayForTest();
    resetEnterpriseTeamOrchestratorForTest();
    resetEnterpriseBrainStoreForTest();
    resetEnterpriseMemoryIndexForTest();
    engine = new EnterpriseChatCommandEngine(tmpDir);
  });

  afterEach(() => {
    resetEnterpriseGovernanceStoreForTest();
    resetEnterpriseOmnichannelGatewayForTest();
    resetEnterpriseTeamOrchestratorForTest();
    resetEnterpriseBrainStoreForTest();
    resetEnterpriseMemoryIndexForTest();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies CEO Zalo identity via single-use OTP and blocks replay + brute force", () => {
    const challenge = engine.issueCeoOtp("zalo", "ceo@globalpharma.vn");
    expect(challenge.code).toMatch(/^CEO-\d{6}$/);

    // Brute force from attacker UID
    for (let i = 0; i < 5; i++) {
      const fail = engine.handleMessage("CEO-000000", {
        channel: "zalo_personal",
        externalUserId: "attacker-uid",
      });
      expect(fail.handled).toBe(true);
      expect(fail.blockedReason).toBe("invalid_or_expired_otp");
    }
    const limited = engine.handleMessage(challenge.code, {
      channel: "zalo_personal",
      externalUserId: "attacker-uid",
    });
    expect(limited.blockedReason).toBe("rate_limited");

    // Genuine CEO verifies OTP
    const ok = engine.handleMessage(challenge.code, {
      channel: "zalo_personal",
      externalUserId: "ceo-zalo-999",
      displayName: "Huy Tran",
    });
    expect(ok.handled).toBe(true);
    expect(ok.blockedReason).toBeUndefined();
    expect(engine.isVerifiedCeo({ channel: "zalo_group", externalUserId: "ceo-zalo-999" })).toBe(true);

    // Replay same OTP by another user must fail
    const replay = engine.handleMessage(challenge.code, {
      channel: "zalo_personal",
      externalUserId: "other-uid",
    });
    expect(replay.blockedReason).toBe("invalid_or_expired_otp");
    expect(engine.isVerifiedCeo({ channel: "zalo_group", externalUserId: "other-uid" })).toBe(false);
  });

  it("enforces strict CEO-only Zalo group binding with 2-step confirmation and anti-hijack", () => {
    const challenge = engine.issueCeoOtp("zalo", "ceo@globalpharma.vn");
    engine.verifyCeoOtp("zalo", "ceo-uid-1", challenge.code, "CEO");

    // Non-CEO (even spoofing displayName "CEO") cannot bind group
    const spoof = engine.handleMessage("@RAI2 gắn nhóm này cho phòng Kinh doanh", {
      channel: "zalo_group",
      externalUserId: "staff-uid-2",
      displayName: "CEO",
      groupId: "grp-1001",
    });
    expect(spoof.handled).toBe(true);
    expect(spoof.blockedReason).toBe("ceo_only_group_bind");
    expect(getEnterpriseOmnichannelGateway().findChannelConfig("zalo", "grp-1001")).toBeUndefined();

    // Verified CEO triggers bind -> MUST ask confirmation first (not bind immediately!)
    const prep = engine.handleMessage("@RAI2 gắn nhóm này cho phòng Kinh doanh", {
      channel: "zalo_group",
      externalUserId: "ceo-uid-1",
      groupId: "grp-1001",
    });
    expect(prep.handled).toBe(true);
    expect(prep.pendingAction?.kind).toBe("bind_group");
    expect(getEnterpriseOmnichannelGateway().findChannelConfig("zalo", "grp-1001")).toBeUndefined();

    // Another member saying "OK" cannot confirm CEO's action
    const hijack = engine.handleMessage("OK", {
      channel: "zalo_group",
      externalUserId: "staff-uid-2",
      groupId: "grp-1001",
    });
    expect(hijack.handled).toBe(false);
    expect(getEnterpriseOmnichannelGateway().findChannelConfig("zalo", "grp-1001")).toBeUndefined();

    // CEO confirms "OK" -> binds group!
    const conf = engine.handleMessage("OK", {
      channel: "zalo_group",
      externalUserId: "ceo-uid-1",
      groupId: "grp-1001",
    });
    expect(conf.handled).toBe(true);
    expect(conf.executedAction?.status).toBe("confirmed");
    const bound = getEnterpriseOmnichannelGateway().findChannelConfig("zalo", "grp-1001");
    expect(bound).toBeDefined();
    expect(bound?.scopeZone).toBe("sales");
    expect(bound?.allowExternalGuests).toBe(false);

    // Replay confirm by ID must be rejected
    const replay = engine.confirmPendingAction(prep.pendingAction!.id, {
      channel: "zalo_group",
      externalUserId: "ceo-uid-1",
    });
    expect(replay.blockedReason).toBe("already_processed");
  });

  it("requires 2-step confirmation for employee provision, offboard, DLP, and blocks non-CEO", () => {
    const ceoWeb = { channel: "web" as const, isWebAdmin: true, email: "ceo@globalpharma.vn" };
    const nonCeoWeb = { channel: "web" as const, isWebAdmin: false, email: "member@globalpharma.vn" };

    // Non-CEO denied on all admin commands
    expect(
      engine.handleMessage("Thêm nhân viên Lan phòng Sales email lan@globalpharma.vn", nonCeoWeb).blockedReason,
    ).toBe("ceo_required");
    expect(engine.handleMessage("Bật DLP", nonCeoWeb).blockedReason).toBe("ceo_required");
    expect(engine.handleMessage("Danh sách nhân sự", nonCeoWeb).blockedReason).toBe("ceo_required");

    // CEO adds employee -> prepared -> confirmed
    const addPrep = engine.handleMessage(
      "Thêm nhân viên Nguyễn Thị Lan phòng Kinh doanh email lan@globalpharma.vn quyền manager",
      ceoWeb,
    );
    expect(addPrep.pendingAction?.kind).toBe("provision_employee");
    expect(getEnterpriseGovernanceStore().getState().employees["lan@globalpharma.vn"]).toBeUndefined();

    const addConf = engine.confirmPendingAction(addPrep.pendingAction!.id, ceoWeb);
    expect(addConf.blockedReason).toBeUndefined();
    const emp = getEnterpriseGovernanceStore().getState().employees["lan@globalpharma.vn"];
    expect(emp?.status).toBe("active");
    expect(emp?.role).toBe("manager");
    expect(emp?.zone).toBe("sales");

    // CEO offboards -> Cancel keeps employee active
    const offPrep1 = engine.handleMessage("Khóa quyền lan@globalpharma.vn", ceoWeb);
    expect(offPrep1.pendingAction?.kind).toBe("offboard_employee");
    engine.cancelPendingAction(offPrep1.pendingAction!.id, ceoWeb);
    expect(getEnterpriseGovernanceStore().getState().employees["lan@globalpharma.vn"]?.status).toBe("active");

    // CEO offboards -> Confirm revokes employee
    const offPrep2 = engine.handleMessage("Khóa quyền lan@globalpharma.vn", ceoWeb);
    engine.confirmPendingAction(offPrep2.pendingAction!.id, ceoWeb);
    expect(getEnterpriseGovernanceStore().getState().employees["lan@globalpharma.vn"]?.status).toBe("offboarded");

    // CEO updates DLP forbidden topics
    const dlpPrep = engine.handleMessage("Bật chặn lộ giá vốn nhập khẩu, danh sách bệnh nhân", ceoWeb);
    expect(dlpPrep.pendingAction?.kind).toBe("update_dlp");
    engine.confirmPendingAction(dlpPrep.pendingAction!.id, ceoWeb);
    const gov = getEnterpriseGovernanceStore().getState();
    expect(gov.constitution.dlpEnabled).toBe(true);
    expect(gov.constitution.forbiddenTopics).toContain("giá vốn nhập khẩu");
  });

  it("extracts setup plan from real .docx binary buffer and applies Industry Blueprint via confirmation", () => {
    expect(listIndustryBlueprints().length).toBe(4);

    const xml = `<w:document><w:body>
      <w:p><w:r><w:t>Tên công ty: Công Ty Cổ Phần GlobalPharma — phân phối sữa y học B.Braun Nutricomp</w:t></w:r></w:p>
      <w:p><w:r><w:t>Biên lợi nhuận mục tiêu: 22% | Ngân sách AI: $200</w:t></w:r></w:p>
      <w:p><w:r><w:t>1. Trần Minh Huy - CEO - huy@globalpharma.vn - SĐT 0976087820</w:t></w:r></w:p>
      <w:p><w:r><w:t>2. Lê Thu Hà - Trưởng phòng Kinh doanh - ha@globalpharma.vn</w:t></w:r></w:p>
      <w:p><w:r><w:t>3. Phạm Văn Nam - Phòng Kho vận - nam@globalpharma.vn</w:t></w:r></w:p>
    </w:body></w:document>`;
    const docxBuf = makeMinimalDocxBuffer(xml);
    const text = extractTextFromSetupUpload("Phieu_Setup_GlobalPharma.docx", docxBuf);
    expect(text).toContain("GlobalPharma");

    const plan = parseSetupDocumentToPlan("Phieu_Setup_GlobalPharma.docx", text);
    expect(plan.suggestedBlueprintId).toBe("pharma_healthcare");
    expect(plan.companyName).toContain("GlobalPharma");
    expect(plan.minMarginPercent).toBe(22);
    expect(plan.monthlyBudgetCapUsd).toBe(200);
    expect(plan.employees.length).toBe(3);

    const ceoWeb = { channel: "web" as const, isWebAdmin: true, email: "huy@globalpharma.vn" };
    const action = engine.createPendingAction(ceoWeb, {
      kind: "apply_blueprint",
      title: "Setup GlobalPharma",
      summaryLines: ["Auto setup"],
      payload: {
        blueprintId: plan.suggestedBlueprintId,
        companyName: plan.companyName,
        minMarginPercent: plan.minMarginPercent,
        monthlyBudgetCapUsd: plan.monthlyBudgetCapUsd,
        employees: plan.employees,
        setupDocFilename: "Phieu_Setup_GlobalPharma.docx",
        setupDocText: text,
      },
    });
    const applied = engine.confirmPendingAction(action.id, ceoWeb);
    expect(applied.blockedReason).toBeUndefined();
    expect(applied.reply).toContain("GlobalPharma");
    expect(Object.keys(getEnterpriseGovernanceStore().getState().employees).length).toBe(3);
    expect(Object.keys(getEnterpriseTeamOrchestrator().getState().reminders).length).toBeGreaterThanOrEqual(2);
  });

  it("ignores normal chat text so standard AI bot conversation stays 100% intact", () => {
    const res = engine.handleMessage("Chào bot, tư vấn giúp mình cách bán sữa Nutricomp cho bệnh viện nhé", {
      channel: "zalo_personal",
      externalUserId: "customer-123",
    });
    expect(res.handled).toBe(false);
  });

  it("rejects expired pending actions, blocks CEO self-offboard, and supports unbind + task + reminder", () => {
    const ceoWeb = { channel: "web" as const, isWebAdmin: true, email: "ceo@globalpharma.vn" };
    // Provision CEO into governance so self-offboard check can match
    getEnterpriseGovernanceStore().upsertEmployee(
      { email: "ceo@globalpharma.vn", name: "CEO", role: "owner", zone: "all", maxDataTier: "confidential" },
      "system",
    );
    const selfOff = engine.handleMessage("Khóa quyền ceo@globalpharma.vn", ceoWeb);
    expect(selfOff.blockedReason).toBe("self_offboard_forbidden");

    // Task creation via 2-step confirmation
    const taskPrep = engine.handleMessage("Giao phòng Marketing viết 3 bài Nutricomp gấp", ceoWeb);
    expect(taskPrep.pendingAction?.kind).toBe("create_task");
    const taskConf = engine.confirmPendingAction(taskPrep.pendingAction!.id, ceoWeb);
    expect(taskConf.blockedReason).toBeUndefined();
    expect(Object.keys(getEnterpriseTeamOrchestrator().getState().workItems).length).toBeGreaterThanOrEqual(1);

    // Reminder creation via 2-step confirmation
    const remPrep = engine.handleMessage("Nhắc lịch thứ 2: tổng hợp doanh số tuần", ceoWeb);
    expect(remPrep.pendingAction?.kind).toBe("create_reminder");
    const remConf = engine.confirmPendingAction(remPrep.pendingAction!.id, ceoWeb);
    expect(remConf.blockedReason).toBeUndefined();
    expect(Object.keys(getEnterpriseTeamOrchestrator().getState().reminders).length).toBeGreaterThanOrEqual(1);

    // Expired pending action must be rejected
    const expAction = engine.createPendingAction(ceoWeb, {
      kind: "update_dlp",
      title: "Expired DLP",
      summaryLines: ["test"],
      payload: { dlpEnabled: false },
    });
    expAction.expiresAt = Date.now() - 1000;
    const expRes = engine.confirmPendingAction(expAction.id, ceoWeb);
    expect(expRes.blockedReason).toBe("expired");
  });
});
