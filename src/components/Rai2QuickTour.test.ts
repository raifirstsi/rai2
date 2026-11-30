import { describe, expect, it, vi } from "vitest";
import { QUICK_TOUR_STEPS, toggleRai2QuickTour } from "./Rai2QuickTour";

describe("Rai2QuickTour", () => {
  it("provides 5 non-technical Vietnamese and English steps", () => {
    expect(QUICK_TOUR_STEPS).toHaveLength(5);
    for (const step of QUICK_TOUR_STEPS) {
      expect(step.titleVi.length).toBeGreaterThan(5);
      expect(step.descVi.length).toBeGreaterThan(15);
      expect(step.titleEn.length).toBeGreaterThan(5);
      expect(step.descEn.length).toBeGreaterThan(15);
    }
    expect(QUICK_TOUR_STEPS.some((s) => s.titleVi.includes("Zalo") && s.titleVi.includes("Telegram"))).toBe(true);
    expect(QUICK_TOUR_STEPS.some((s) => s.titleVi.includes("Doanh nghiệp"))).toBe(true);
  });

  it("dispatches toggle event when toggleRai2QuickTour is called", () => {
    const listener = vi.fn();
    if (typeof window !== "undefined") {
      window.addEventListener("rai2:toggle-quick-tour", listener);
      toggleRai2QuickTour();
      expect(listener).toHaveBeenCalledTimes(1);
      window.removeEventListener("rai2:toggle-quick-tour", listener);
    }
  });
});
