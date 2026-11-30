import { describe, expect, it, vi } from "vitest";
import { ENTERPRISE_TOUR_STEPS, QUICK_TOUR_STEPS, selectEnterpriseTourTab, toggleRai2QuickTour } from "./Rai2QuickTour";

describe("Rai2QuickTour", () => {
  it("provides 5 basic and 8 enterprise non-technical Vietnamese/English steps", () => {
    expect(QUICK_TOUR_STEPS).toHaveLength(5);
    expect(ENTERPRISE_TOUR_STEPS).toHaveLength(8);
    for (const step of [...QUICK_TOUR_STEPS, ...ENTERPRISE_TOUR_STEPS]) {
      expect(step.titleVi.length).toBeGreaterThan(5);
      expect(step.descVi.length).toBeGreaterThan(15);
      expect(step.titleEn.length).toBeGreaterThan(5);
      expect(step.descEn.length).toBeGreaterThan(15);
    }
    expect(ENTERPRISE_TOUR_STEPS.map((s) => s.enterpriseTab)).toEqual([
      "ceo",
      "governance",
      "governance",
      "brain",
      "team",
      "omnichannel",
      "ceo",
      "ceo",
    ]);
  });

  it("dispatches toggle and enterprise tab sync events cleanly", () => {
    const toggleListener = vi.fn();
    const tabListener = vi.fn();
    if (typeof window !== "undefined") {
      window.addEventListener("rai2:toggle-quick-tour", toggleListener);
      window.addEventListener("rai2:enterprise-select-tab", tabListener);
      toggleRai2QuickTour("enterprise");
      selectEnterpriseTourTab("brain");
      expect(toggleListener).toHaveBeenCalledTimes(1);
      expect(tabListener).toHaveBeenCalledTimes(1);
      window.removeEventListener("rai2:toggle-quick-tour", toggleListener);
      window.removeEventListener("rai2:enterprise-select-tab", tabListener);
    }
  });
});
