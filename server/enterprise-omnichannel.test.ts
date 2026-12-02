import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetEnterpriseGovernanceStoreForTest, getEnterpriseGovernanceStore } from "./enterprise-governance.ts";
import { EnterpriseOmnichannelGateway, resetEnterpriseOmnichannelGatewayForTest } from "./enterprise-omnichannel.ts";

describe("Enterprise Phase 4: Omnichannel (Zalo, Telegram, WhatsApp, Discord), OTP Binding & Least-Privilege Intersection", () => {
  const dirs: string[] = [];
  afterEach(() => {
    resetEnterpriseOmnichannelGatewayForTest();
    resetEnterpriseGovernanceStoreForTest();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("binds Telegram/Zalo identity via OTP, computes EffectiveScope intersection, and blocks offboarded users", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-"));
    dirs.push(dir);
    process.env.RAI2_DATA_DIR = dir;
    resetEnterpriseGovernanceStoreForTest();

    const gov = getEnterpriseGovernanceStore();
    gov.upsertEmployee({ email: "an@co.vn", name: "An", role: "manager", zone: "Zone 3", maxDataTier: "zone" }, "admin");

    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "telegram",
      name: "Nhóm Sales Zone 3",
      groupId: "-100999888",
      scopeZone: "Zone 3",
      maxChannelTier: "internal",
      allowExternalGuests: false,
      telegramBotToken: "123456:ABCDEF_SECRET_TOKEN",
    });

    // Secret token must be masked when read back
    const masked = gw.getStateMasked();
    expect(Object.values(masked.channels)[0]?.telegramBotToken).toBe("***OKEN");
    const rawDisk = readFileSync(join(dir, "enterprise-omnichannel.json"), "utf8");
    expect(rawDisk).not.toContain("123456:ABCDEF_SECRET_TOKEN");
    expect(rawDisk).toContain("enc:v1:");

    // Issue OTP and bind via `/bind <OTP>` right inside Telegram
    const otp = gw.issueBindingOtp("an@co.vn", "telegram", "an@co.vn");
    const bindRes = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999888",
      externalUserId: "tg-user-42",
      externalDisplayName: "An Nguyen",
      messageText: `/bind ${otp.code}`,
    });
    expect(bindRes.allowed).toBe(true);
    expect(bindRes.reason).toBe("identity_bound");

    // EffectiveScope = min(User="zone", Bot="confidential", Channel="internal") => "internal"
    const msgRes = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999888",
      externalUserId: "tg-user-42",
      messageText: "Kiểm tra đơn sk-1234567890abcdef123456",
      botMaxTier: "confidential",
      replyToExternalId: "msg-77",
    });
    expect(msgRes.allowed).toBe(true);
    expect(msgRes.effectiveTier).toBe("internal");
    expect(msgRes.sanitizedInboundText).toContain("[REDACTED_API_KEY]");
    expect(msgRes.syncEvent?.replyToExternalId).toBe("msg-77");

    // Unverified guest must be blocked when allowExternalGuests=false
    const guestBlocked = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999888",
      externalUserId: "stranger-99",
      messageText: "Cho xin bảng giá nội bộ",
    });
    expect(guestBlocked.allowed).toBe(false);
    expect(guestBlocked.reason).toBe("unverified_guest_blocked");

    // Offboarding revokes binding immediately
    const revokedCount = gw.revokeBindingsForEmployee("an@co.vn", "admin");
    expect(revokedCount).toBe(1);
    const afterRevoke = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999888",
      externalUserId: "tg-user-42",
      messageText: "Tôi thử nhắn lại",
    });
    expect(afterRevoke.allowed).toBe(false);
    expect(afterRevoke.reason).toBe("binding_revoked");
  });

  it("locks external guests down to public tier when allowExternalGuests=true (Confused Deputy protection)", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-guest-"));
    dirs.push(dir);
    process.env.RAI2_DATA_DIR = dir;
    resetEnterpriseGovernanceStoreForTest();

    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "zalo",
      name: "Zalo CSKH Công khai",
      groupId: "zalo-grp-1",
      scopeZone: "Zone 3",
      maxChannelTier: "zone",
      allowExternalGuests: true,
    });

    const guestRes = gw.processInboundMessage({
      platform: "zalo",
      channelGroupId: "zalo-grp-1",
      externalUserId: "zalo-guest-1",
      externalDisplayName: "Khách hàng Zalo",
      messageText: "Tư vấn sản phẩm giúp mình",
    });
    expect(guestRes.allowed).toBe(true);
    expect(guestRes.isGuestMode).toBe(true);
    expect(guestRes.effectiveTier).toBe("public");

    // Even an internal employee in a mixed group (allowExternalGuests=true) must be capped at public!
    const gov = getEnterpriseGovernanceStore();
    gov.upsertEmployee({ email: "vip@co.vn", name: "VIP", role: "admin", zone: "Zone 3", maxDataTier: "confidential" }, "admin");
    const otp = gw.issueBindingOtp("vip@co.vn", "zalo", "admin");
    gw.verifyBindingOtp(otp.code, "zalo-vip-1", "VIP");
    const mixedEmpRes = gw.processInboundMessage({
      platform: "zalo",
      channelGroupId: "zalo-grp-1",
      externalUserId: "zalo-vip-1",
      messageText: "Kiểm tra doanh thu",
      botMaxTier: "confidential",
    });
    expect(mixedEmpRes.effectiveTier).toBe("public");
  });
  it("verifies Telegram webhook secret via timingSafeEqual, deduplicates update_id, and locks OTP after 5 failed guesses", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-sec-"));
    dirs.push(dir);
    process.env.RAI2_DATA_DIR = dir;
    resetEnterpriseGovernanceStoreForTest();

    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "telegram",
      name: "TG Secure",
      groupId: "-100111",
      webhookSecret: "top-secret-hmac",
      telegramBotToken: "999:tok",
    });

    expect(gw.verifyTelegramWebhookSecret("-100111", "wrong-secret").ok).toBe(false);
    expect(gw.verifyTelegramWebhookSecret("-100111", "top-secret-hmac").ok).toBe(true);
    expect(gw.claimWebhookUpdateOnce("tg:-100111:1001")).toBe(true);
    expect(gw.claimWebhookUpdateOnce("tg:-100111:1001")).toBe(false);

    const otp = gw.issueBindingOtp("sec@co.vn", "telegram", "admin");
    for (let i = 0; i < 5; i++) {
      expect(gw.verifyBindingOtp("000000", "u1")).toBeNull();
    }
    // Real OTP must be invalidated after 5 failed attempts
    expect(gw.verifyBindingOtp(otp.code, "u1")).toBeNull();
  });

  it("verifies Zalo Enterprise webhook secret fail-closed and deduplicates updateId", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-zalo-"));
    dirs.push(dir);
    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "zalo",
      name: "Zalo Nhóm Kinh Doanh",
      groupId: "zalo-grp-88",
      scopeZone: "Zone 3",
      maxChannelTier: "internal",
      webhookSecret: "zalo-ent-secret-xyz",
    });

    expect(gw.verifyZaloWebhookSecret("zalo-grp-88", "wrong").ok).toBe(false);
    expect(gw.verifyZaloWebhookSecret("zalo-grp-88", "").ok).toBe(false);
    expect(gw.verifyZaloWebhookSecret("unknown-grp", "zalo-ent-secret-xyz").ok).toBe(false);
    expect(gw.verifyZaloWebhookSecret("zalo-grp-88", "zalo-ent-secret-xyz").ok).toBe(true);

    expect(gw.claimWebhookUpdateOnce("zalo:zalo-grp-88:msg-1")).toBe(true);
    expect(gw.claimWebhookUpdateOnce("zalo:zalo-grp-88:msg-1")).toBe(false);
  });

  it("rate limits excessive webhook bursts per channel bucket", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-rl-"));
    dirs.push(dir);
    const gw = new EnterpriseOmnichannelGateway(dir);
    expect(gw.checkWebhookRateLimit("zalo:grp-1", 2)).toBe(true);
    expect(gw.checkWebhookRateLimit("zalo:grp-1", 2)).toBe(true);
    expect(gw.checkWebhookRateLimit("zalo:grp-1", 2)).toBe(false);
  });

  it("supports Telegram Forum Topics, @mention filtering, admin_approve Pairing, contact blocking & session reset", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-batch1-"));
    dirs.push(dir);
    const gw = new EnterpriseOmnichannelGateway(dir);

    gw.upsertChannel({
      platform: "telegram",
      name: "Topic Kinh Doanh",
      groupId: "-100999",
      topicId: "42",
      scopeZone: "Zone 3",
      maxChannelTier: "internal",
      replyMode: "mention_only",
      botMentions: ["@TuvanAI"],
      pairingMode: "admin_approve",
    });

    // Ignored when not @mentioned
    const chatty = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999",
      topicId: "42",
      externalUserId: "guest-77",
      externalDisplayName: "Khách Mới",
      messageText: "Hôm nay trời đẹp quá",
    });
    expect(chatty.allowed).toBe(false);
    expect(chatty.reason).toBe("mention_required");

    // First @mention creates pending pairing request
    const pair1 = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999",
      topicId: "42",
      externalUserId: "guest-77",
      externalDisplayName: "Khách Mới",
      messageText: "@TuvanAI cho xin bảng giá",
    });
    expect(pair1.allowed).toBe(false);
    expect(pair1.reason).toBe("pairing_pending");

    const reqId = Object.keys(gw.getStateMasked().pairingRequests)[0]!;
    gw.approvePairingRequest(reqId, "approved", "ceo@tmv.vn");

    const afterApprove = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999",
      topicId: "42",
      externalUserId: "guest-77",
      externalDisplayName: "Khách Mới",
      messageText: "@TuvanAI cho xin bảng giá",
      simulatedReply: "Dạ đây là bảng giá công khai ạ",
    });
    expect(afterApprove.allowed).toBe(true);
    expect(afterApprove.effectiveTier).toBe("public");

    // Block contact immediately stops future messages
    gw.blockChannelContact("telegram", "guest-77", "Khách Mới", true, "ceo@tmv.vn");
    const blocked = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100999",
      topicId: "42",
      externalUserId: "guest-77",
      messageText: "@TuvanAI alo",
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("contact_blocked");

    const epoch = gw.resetChannelSession("telegram", "-100999", "42", "ceo@tmv.vn");
    expect(epoch).toBe(1);
    expect(gw.getStateMasked().syncEvents).toHaveLength(0);
  });

  it("findChannelConfig routes distinct Telegram topics to distinct botIds and increments session epoch on reset", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-topic-"));
    dirs.push(dir);
    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "telegram",
      name: "Topic Sales",
      groupId: "-100999888",
      topicId: "101",
      botId: "bot-sales-topic",
      botName: "Sales Bot",
      scopeZone: "sales",
      maxChannelTier: "internal",
      allowExternalGuests: true,
      enabled: true,
    });
    gw.upsertChannel({
      platform: "telegram",
      name: "Topic HR",
      groupId: "-100999888",
      topicId: "202",
      botId: "bot-hr-topic",
      botName: "HR Bot",
      scopeZone: "hr",
      maxChannelTier: "internal",
      allowExternalGuests: true,
      enabled: true,
    });
    expect(gw.findChannelConfig("telegram", "-100999888", "101")?.botId).toBe("bot-sales-topic");
    expect(gw.findChannelConfig("telegram", "-100999888", "202")?.botId).toBe("bot-hr-topic");
    expect(gw.getSessionEpoch("telegram", "-100999888", "101")).toBe(0);
    gw.resetChannelSession("telegram", "-100999888", "101", "admin");
    expect(gw.getSessionEpoch("telegram", "-100999888", "101")).toBe(1);
    expect(gw.getSessionEpoch("telegram", "-100999888", "202")).toBe(0);
  });

  it("verifyTelegramWebhookSecret validates per-topic secrets and returns topic bot token", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-tgsec-"));
    dirs.push(dir);
    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "telegram",
      name: "Topic 1",
      groupId: "-100555",
      topicId: "1",
      telegramBotToken: "111:TOKEN_A",
      webhookSecret: "sec-topic-1",
      enabled: true,
    });
    gw.upsertChannel({
      platform: "telegram",
      name: "Topic 2",
      groupId: "-100555",
      topicId: "2",
      telegramBotToken: "222:TOKEN_B",
      webhookSecret: "sec-topic-2",
      enabled: true,
    });
    const r1 = gw.verifyTelegramWebhookSecret("-100555", "sec-topic-1", "1");
    expect(r1.ok).toBe(true);
    expect(r1.telegramBotToken).toBe("111:TOKEN_A");
    const r2 = gw.verifyTelegramWebhookSecret("-100555", "sec-topic-2", "2");
    expect(r2.ok).toBe(true);
    expect(r2.telegramBotToken).toBe("222:TOKEN_B");
    expect(gw.verifyTelegramWebhookSecret("-100555", "sec-topic-1", "2").ok).toBe(false);
  });

  it("prevents cross-group pairing bypass and false @mention substring matches", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-omni-sec-"));
    dirs.push(dir);
    const gw = new EnterpriseOmnichannelGateway(dir);
    gw.upsertChannel({
      platform: "telegram",
      name: "Group A Public",
      groupId: "-100111",
      replyMode: "mention_only",
      botMentions: ["@ai"],
      pairingMode: "admin_approve",
      allowExternalGuests: false,
      enabled: true,
    });
    gw.upsertChannel({
      platform: "telegram",
      name: "Group B Private",
      groupId: "-100222",
      replyMode: "always",
      pairingMode: "strict_block",
      allowExternalGuests: false,
      enabled: true,
    });
    // email@ai.com must NOT falsely trigger @ai mention
    const falseMention = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100111",
      externalUserId: "guest-cross",
      messageText: "Liên hệ email@ai.com nhé",
    });
    expect(falseMention.allowed).toBe(false);
    expect(falseMention.reason).toBe("mention_required");

    // Approve guest-cross in Group A
    gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100111",
      externalUserId: "guest-cross",
      messageText: "@ai xin chào",
    });
    const reqId = Object.keys(gw.getStateMasked().pairingRequests ?? {})[0]!;
    gw.approvePairingRequest(reqId, "approved", "admin");

    // guest-cross MUST still be blocked in Group B (strict_block)
    const crossGroup = gw.processInboundMessage({
      platform: "telegram",
      channelGroupId: "-100222",
      externalUserId: "guest-cross",
      messageText: "truy cập dữ liệu nội bộ",
    });
    expect(crossGroup.allowed).toBe(false);
    expect(crossGroup.reason).toBe("unverified_guest_blocked");
  });
});
