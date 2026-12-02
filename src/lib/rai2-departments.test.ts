import { describe, expect, it } from "vitest";
import { RAI2_DEPARTMENTS, getAgentByKey, isEnterpriseAgentKey, isEnterpriseBot } from "./rai2-departments";

describe("RAI2 Departments & Workforce Registry", () => {
  it("defines exactly 7 departments spanning Zones 1 to 7", () => {
    expect(RAI2_DEPARTMENTS.length).toBe(7);
    const zones = RAI2_DEPARTMENTS.map((d) => d.zone).sort((a, b) => a - b);
    expect(zones).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("contains exactly 13 digital workers across the 7 departments", () => {
    const allAgents = RAI2_DEPARTMENTS.flatMap((d) => d.agents);
    expect(allAgents.length).toBe(13);

    // Verify uniqueness of keys
    const keys = allAgents.map((a) => a.key);
    const uniqueKeys = new Set(keys);
    expect(uniqueKeys.size).toBe(13);
  });

  it("ensures every agent has prebaked 80% DNA and a measurable KPI commitment", () => {
    const allAgents = RAI2_DEPARTMENTS.flatMap((d) => d.agents);
    for (const agent of allAgents) {
      expect(agent.name).toBeTruthy();
      expect(agent.title).toBeTruthy();
      expect(agent.tagline).toBeTruthy();
      expect(agent.painPoint).toBeTruthy();
      expect(agent.prebakedDna.length).toBeGreaterThanOrEqual(2);
      expect(agent.kpiCommitment).toBeTruthy();
      expect(agent.color).toBeTruthy();
    }
  });

  it("retrieves agents correctly by key via getAgentByKey", () => {
    const closer = getAgentByKey("rai-close");
    expect(closer).toBeDefined();
    expect(closer?.name).toBe("RAI Close");
    expect(closer?.departmentCode).toBe("ZONE_3_SALES");

    const nonExistent = getAgentByKey("unknown-agent");
    expect(nonExistent).toBeUndefined();
  });

  it("identifies enterprise agents and isolates free bots from scratch", () => {
    // Enterprise agent keys
    expect(isEnterpriseAgentKey("rai-lead")).toBe(true);
    expect(isEnterpriseAgentKey("rai-close")).toBe(true);
    expect(isEnterpriseAgentKey("rai-strategy")).toBe(true);
    expect(isEnterpriseAgentKey("my-custom-bot")).toBe(false);
    expect(isEnterpriseAgentKey(null)).toBe(false);
    expect(isEnterpriseAgentKey(undefined)).toBe(false);

    // Enterprise bots (by zone or key)
    expect(isEnterpriseBot({ id: "b1", name: "RAI Lead", zone: 2 })).toBe(true);
    expect(isEnterpriseBot({ id: "rai-lead", name: "Custom Name" })).toBe(true);
    expect(isEnterpriseBot({ id: "b2", name: "Sales Bot", section: "Phòng Kinh Doanh & Chốt Hợp Đồng" })).toBe(true);

    // Free bots created from scratch: MUST return false!
    expect(isEnterpriseBot({ id: "b-custom-1", name: "Trợ lý viết code Python" })).toBe(false);
    expect(isEnterpriseBot({ id: "b-custom-2", name: "Bot cá nhân", section: "Dự án riêng" })).toBe(false);
    expect(isEnterpriseBot({ id: "b-custom-3", name: "Tự do", section: "Chung" })).toBe(false);
    expect(isEnterpriseBot(null)).toBe(false);
    expect(isEnterpriseBot(undefined)).toBe(false);
  });
});


describe("isEnterpriseSectionName unified alias coverage", () => {
  it("recognizes all HireAgentDialog, NewBotDialog, and Zone variants while excluding personal folders", async () => {
    const { isEnterpriseSectionName } = await import("./rai2-departments");
    for (const ent of [
      "Văn Phòng Điều Hành & Chiến Lược Của Chủ",
      "Văn Phòng Điều Hành & Chiến Lược",
      "Văn Phòng Điều Hành",
      "Phòng Marketing & Thu Hút Khách Hàng",
      "Phòng Marketing & Thu Hút Lead",
      "Phòng Marketing & Thu Hút",
      "Phòng Kinh Doanh & Bán Hàng",
      "Phòng Vận Hành & Thi Công",
      "Phòng Chăm Sóc Khách Hàng",
      "Phòng Tài Chính & Kế Toán",
      "Phòng Nhân Sự & Đào Tạo",
      "ZONE_3_SALES",
      "Z3",
      "Vùng 3",
      "Zone 2",
    ]) {
      expect(isEnterpriseSectionName(ent), `expected Enterprise: ${ent}`).toBe(true);
    }
    for (const personal of ["Học tập", "Gia đình", "Trợ lý Cá Nhân", "Side Project", ""]) {
      expect(isEnterpriseSectionName(personal), `expected Personal: ${personal}`).toBe(false);
    }
  });
});
