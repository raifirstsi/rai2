import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Building2, CheckCircle2, HelpCircle, MessageSquare, ShieldCheck, Smartphone, Sparkles, X } from "lucide-react";
import { effectiveLanguage, useLanguageChoice } from "@/lib/language-preference";
import { useStore } from "@/state/store";

const STORAGE_KEY = "rai2_quick_tour_done_v1";
const TOGGLE_EVENT = "rai2:toggle-quick-tour";

export function toggleRai2QuickTour() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(TOGGLE_EVENT));
  }
}

export interface QuickTourStep {
  id: string;
  titleVi: string;
  titleEn: string;
  descVi: string;
  descEn: string;
  tipVi: string;
  tipEn: string;
  icon: "sparkles" | "chat" | "omni" | "enterprise" | "shield";
}

export const QUICK_TOUR_STEPS: QuickTourStep[] = [
  {
    id: "welcome",
    titleVi: "Bước 1: Chọn Trợ lý AI của bạn",
    titleEn: "Step 1: Pick your AI Assistant",
    descVi: "Chạm vào tên Trợ lý AI ở cột bên trái (trên điện thoại, bấm nút menu ☰ ở góc trên trái) để mở khung trò chuyện riêng.",
    descEn: "Tap an AI Assistant in the left sidebar (on mobile, tap the ☰ menu button at top-left) to open your workspace.",
    tipVi: "Mẹo: Bạn có thể tạo nhiều Trợ lý cho từng việc như Kinh doanh, Kế toán hoặc Hỗ trợ cá nhân.",
    tipEn: "Tip: You can keep separate assistants for Sales, Operations, or personal work.",
    icon: "sparkles",
  },
  {
    id: "chat",
    titleVi: "Bước 2: Nhắn tin & Giao việc tự nhiên",
    titleEn: "Step 2: Chat & Delegate Naturally",
    descVi: "Gõ yêu cầu bằng tiếng Việt đời thường vào ô chat bên dưới — ví dụ: \"Tóm tắt file này\", \"Viết email báo giá\", hoặc bấm Micro để nói.",
    descEn: "Type your request naturally in the chat box below — for example, \"Summarize this file\" or \"Draft a client reply\".",
    tipVi: "Mẹo: Bạn có thể kéo thả hoặc đính kèm file PDF, Word, Excel để AI đọc và xử lý ngay.",
    tipEn: "Tip: Attach PDFs, docs, or spreadsheets anytime for instant analysis.",
    icon: "chat",
  },
  {
    id: "zalo-tg",
    titleVi: "Bước 3: Kết nối Zalo & Telegram",
    titleEn: "Step 3: Connect Zalo & Telegram",
    descVi: "Vào mục Zalo / Telegram Nhóm để lấy mã OTP 6 số, sau đó gõ /bind <mã> trong nhóm chat để AI hỗ trợ trực tiếp ngay trên điện thoại.",
    descEn: "Open the Zalo / Telegram tab to get a 6-digit OTP code, then send /bind <code> in your group chat.",
    tipVi: "An toàn: Nếu nhóm có người lạ chưa định danh, AI tự động khóa dữ liệu mật của công ty.",
    tipEn: "Safe by default: Unverified guests in a group automatically stay blocked from private company data.",
    icon: "omni",
  },
  {
    id: "enterprise",
    titleVi: "Bước 4: Dùng Chế độ Doanh nghiệp",
    titleEn: "Step 4: Use Enterprise Mode",
    descVi: "Bấm nút Không gian Doanh nghiệp (5 mục đơn giản) để xem Tổng quan Giám đốc, phân quyền nhân viên, lưu Quyết định công ty và Giao việc tự động.",
    descEn: "Open Enterprise Mode (5 simple tabs) for CEO overview, team permissions, Company Decisions, and automated tasks.",
    tipVi: "Mẹo: Nhân viên mới vào chỉ cần đọc mục Quyết định & Tri thức là nắm được toàn bộ quy trình công ty.",
    tipEn: "Tip: New hires can read Company Decisions & Knowledge to get up to speed in minutes.",
    icon: "enterprise",
  },
  {
    id: "safety",
    titleVi: "Bước 5: Bật / Tắt Hướng dẫn bất kỳ lúc nào",
    titleEn: "Step 5: Toggle This Guide Anytime",
    descVi: "Mọi mật khẩu và dữ liệu nhạy cảm được tự động bảo vệ. Bất cứ khi nào cần xem lại, bạn chỉ cần bấm nút \"Hướng dẫn\" ở thanh trên cùng.",
    descEn: "Sensitive data is protected automatically. Click the \"Guide\" button in the top bar anytime to reopen or hide this tour.",
    tipVi: "Chúc bạn làm việc thật nhẹ nhàng và hiệu quả cùng RAI²!",
    tipEn: "You are ready to go with RAI²!",
    icon: "shield",
  },
];

function StepIcon({ icon }: { icon: QuickTourStep["icon"] }) {
  switch (icon) {
    case "sparkles":
      return <Sparkles size={18} className="text-accent" />;
    case "chat":
      return <MessageSquare size={18} className="text-accent" />;
    case "omni":
      return <Smartphone size={18} className="text-accent" />;
    case "enterprise":
      return <Building2 size={18} className="text-accent" />;
    case "shield":
      return <ShieldCheck size={18} className="text-emerald-500" />;
  }
}

export function Rai2QuickTour() {
  const { state } = useStore();
  const langChoice = useLanguageChoice();
  const lang = effectiveLanguage(langChoice, state.config?.language);
  const isVi = lang === "vi" || lang.startsWith("vi-");

  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) !== "1";
    } catch {
      return false;
    }
  });
  const [stepIdx, setStepIdx] = useState(0);

  useEffect(() => {
    const onToggle = () => {
      setOpen((prev) => {
        const next = !prev;
        if (next) setStepIdx(0);
        return next;
      });
    };
    window.addEventListener(TOGGLE_EVENT, onToggle);
    return () => window.removeEventListener(TOGGLE_EVENT, onToggle);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        try {
          localStorage.setItem(STORAGE_KEY, "1");
        } catch {}
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const closeTour = () => {
    setOpen(false);
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {}
  };

  if (!open) return null;

  const step = QUICK_TOUR_STEPS[stepIdx] ?? QUICK_TOUR_STEPS[0];
  const total = QUICK_TOUR_STEPS.length;
  const isFirst = stepIdx === 0;
  const isLast = stepIdx === total - 1;
  const progressPct = Math.round(((stepIdx + 1) / total) * 100);

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={isVi ? "Hướng dẫn sử dụng RAI²" : "RAI² Quick Tour"}
      className="fixed inset-x-2 bottom-2 z-50 sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[410px]"
    >
      <div className="overflow-hidden rounded-2xl border border-accent/30 bg-card shadow-2xl">
        {/* Progress bar */}
        <div className="h-1 w-full bg-raised">
          <div className="h-full bg-accent transition-all duration-300" style={{ width: `${progressPct}%` }} />
        </div>

        <div className="p-4 sm:p-5 space-y-3">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/10">
                <StepIcon icon={step.icon} />
              </div>
              <div className="min-w-0">
                <div className="text-[11px] font-medium text-accent">
                  {isVi ? `Hướng dẫn nhanh · ${stepIdx + 1}/${total}` : `Quick Tour · ${stepIdx + 1}/${total}`}
                </div>
                <h3 className="text-sm sm:text-base font-semibold text-ink leading-snug">
                  {isVi ? step.titleVi : step.titleEn}
                </h3>
              </div>
            </div>
            <button
              type="button"
              onClick={closeTour}
              aria-label={isVi ? "Tắt hướng dẫn" : "Close guide"}
              className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <X size={16} />
            </button>
          </div>

          {/* Body */}
          <p className="text-xs sm:text-sm text-ink-secondary leading-relaxed">
            {isVi ? step.descVi : step.descEn}
          </p>

          <div className="rounded-xl bg-inset px-3 py-2 text-xs text-ink-secondary border border-hairline/40">
            {isVi ? step.tipVi : step.tipEn}
          </div>

          {/* Step Dots */}
          <div className="flex items-center justify-center gap-1.5 pt-0.5">
            {QUICK_TOUR_STEPS.map((s, idx) => (
              <button
                key={s.id}
                type="button"
                aria-label={`${idx + 1}`}
                onClick={() => setStepIdx(idx)}
                className={`h-2 rounded-full transition-all ${
                  idx === stepIdx ? "w-6 bg-accent" : "w-2 bg-hairline hover:bg-ink-tertiary"
                }`}
              />
            ))}
          </div>

          {/* Footer actions - 44px min height for easy mobile touch */}
          <div className="flex items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={closeTour}
              className="min-h-[40px] rounded-xl px-3 text-xs font-medium text-ink-tertiary hover:bg-raised hover:text-ink"
            >
              {isVi ? "Tắt hướng dẫn" : "Skip"}
            </button>

            <div className="flex items-center gap-2">
              {!isFirst && (
                <button
                  type="button"
                  onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-xl border border-hairline/50 bg-raised px-3 text-xs font-medium text-ink hover:bg-control"
                >
                  <ArrowLeft size={14} />
                  {isVi ? "Quay lại" : "Back"}
                </button>
              )}
              {!isLast ? (
                <button
                  type="button"
                  onClick={() => setStepIdx((i) => Math.min(total - 1, i + 1))}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-xl bg-accent px-4 text-xs font-semibold text-white hover:opacity-90"
                >
                  {isVi ? "Tiếp theo" : "Next"}
                  <ArrowRight size={14} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={closeTour}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700"
                >
                  <CheckCircle2 size={14} />
                  {isVi ? "Hoàn tất" : "Done"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TourGuideToggleButton({ compact = false }: { compact?: boolean }) {
  const { state } = useStore();
  const lang = effectiveLanguage(useLanguageChoice(), state.config?.language);
  const isVi = lang === "vi" || lang.startsWith("vi-");
  return (
    <button
      type="button"
      data-testid="tour-guide-toggle"
      onClick={() => toggleRai2QuickTour()}
      title={isVi ? "Bật / Tắt Hướng dẫn sử dụng" : "Toggle Tour Guide"}
      aria-label={isVi ? "Bật / Tắt Hướng dẫn sử dụng" : "Toggle Tour Guide"}
      className={
        compact
          ? "flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink"
          : "inline-flex items-center gap-1.5 rounded-full border border-hairline/40 bg-raised px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-control hover:text-ink"
      }
    >
      <HelpCircle size={15} className="text-accent shrink-0" />
      {!compact && <span className="max-sm:hidden">{isVi ? "Hướng dẫn" : "Guide"}</span>}
    </button>
  );
}
