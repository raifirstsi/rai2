import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EnterpriseTeamOrchestrator, isWithinWorkingHours } from "./enterprise-team.ts";

describe("Enterprise Stage 6: Working Hours IANA Timezone", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("enforces IANA timezone working hours for proactive reminders", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-wh-"));
    dirs.push(dir);
    const orch = new EnterpriseTeamOrchestrator(dir);
    const vnRule = orch.createReminder({
      title: "Báo cáo 17:00 VN",
      ianaTimezone: "Asia/Ho_Chi_Minh",
      workStartHour: 8,
      workEndHour: 20,
    });

    // 2026-12-02T03:00:00Z = 10:00 Asia/Ho_Chi_Minh (inside 08..20), 22:00 prev day America/New_York
    const morningVnUtc = new Date("2026-12-02T03:00:00Z");
    expect(orch.shouldTriggerReminder(vnRule.id, morningVnUtc).allowed).toBe(true);

    // 2026-12-02T16:00:00Z = 23:00 Asia/Ho_Chi_Minh (outside 08..20)
    const nightVnUtc = new Date("2026-12-02T16:00:00Z");
    const blocked = orch.shouldTriggerReminder(vnRule.id, nightVnUtc);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("outside_working_hours");

    // Same 16:00Z is 11:00 AM in America/New_York (inside 08..20)
    expect(isWithinWorkingHours({ ianaTimezone: "America/New_York", workStartHour: 8, workEndHour: 20 }, nightVnUtc)).toBe(true);
  });
});
