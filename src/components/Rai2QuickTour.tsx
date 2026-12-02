import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Building2, CheckCircle2, HelpCircle, MessageSquare, ShieldCheck, Smartphone, Sparkles, X } from "lucide-react";
import { effectiveLanguage, useLanguageChoice } from "@/lib/language-preference";
import { useStore } from "@/state/store";
import { useRai2Mode } from "@/lib/rai2-mode";
import { openRai2VipUpgradeModal } from "./Rai2ModeSwitcher";

const STORAGE_KEY = "rai2_quick_tour_done_v1";
const TOGGLE_EVENT = "rai2:toggle-quick-tour";
export const ENTERPRISE_TAB_EVENT = "rai2:enterprise-select-tab";

export type TourMode = "general" | "enterprise";

export function toggleRai2QuickTour(mode?: TourMode) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(TOGGLE_EVENT, { detail: { mode } }));
  }
}

export function selectEnterpriseTourTab(tab: string) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ENTERPRISE_TAB_EVENT, { detail: { tab } }));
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
  enterpriseTab?: "ceo" | "governance" | "brain" | "team" | "omnichannel";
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

export const ENTERPRISE_TOUR_STEPS: QuickTourStep[] = [
  {
    id: "ent-start-ceo-tools",
    enterpriseTab: "ceo",
    titleVi: "Bước 1/8: Khởi động với 3 Công cụ Giám đốc (Menu +)",
    titleEn: "Step 1/8: Start with CEO Tools (+ Menu)",
    descVi: "Khi mới vào, hãy bấm dấu + ở cột trái -> chọn 'Thu âm tạo Quy trình (SOP)' (nói miệng 2 phút để tạo SOP), và mở 'Công cụ Giám đốc & AI' để dùng 'Tìm Điểm Nghẽn Kinh Doanh' và 'Bảo Vệ Biên Lợi Nhuận (P&L)'.",
    descEn: "Open the + menu at the left sidebar to record a Voice SOP in 2 minutes, find business bottlenecks, and lock your P&L Margin Guard.",
    tipVi: "Mẹo cho CEO mới: Chỉ cần thu âm 1 quy trình bán hàng/CSKH đầu tiên và đặt mức giảm giá tối đa (VD: 15%) là hệ thống đã có luật chuẩn.",
    tipEn: "CEO tip: Record your first sales/support SOP by voice and set a max discount floor before inviting staff.",
    icon: "sparkles",
  },
  {
    id: "ent-hire-bots",
    enterpriseTab: "governance",
    titleVi: "Bước 2/8: Tuyển Đội ngũ Trợ lý AI (7 Phòng ban)",
    titleEn: "Step 2/8: Hire AI Assistants (7 Departments)",
    descVi: "Bấm dấu + -> chọn 'Tuyển Trợ lý AI (7 Phòng ban)' để tạo ngay các bot chuyên trách cho công ty như Tư vấn, CSKH, Marketing, Kế toán hoặc Quản lý vận hành.",
    descEn: "Click + -> 'Hire AI Assistants' to create specialized bots for Sales, Support, Marketing, Finance, or Operations.",
    tipVi: "Mẹo: Bạn có thể lập 1 Bot Trưởng nhóm để kiểm tra chéo kết quả của các bot nhân viên.",
    tipEn: "Tip: Create a Lead AI bot to cross-check member bot outputs before staff review.",
    icon: "enterprise",
  },
  {
    id: "ent-gov",
    enterpriseTab: "governance",
    titleVi: "Bước 3/8: Thêm Nhân sự thật & Phân quyền",
    titleEn: "Step 3/8: Add Employees & Permissions",
    descVi: "Tại tab 'Nhân sự & Trợ lý AI', thêm email nhân viên và chọn quyền dễ hiểu: Nhân viên (chỉ xem phòng mình), Trưởng phòng (duyệt việc), hoặc Giám đốc (toàn quyền). Khi có người nghỉ việc, bấm 1 nút để thu hồi quyền ngay.",
    descEn: "In 'Employees & AI Assistants', add staff with plain roles (Employee, Manager, Admin) and offboard departing staff in 1 click.",
    tipVi: "Bảo mật: Dữ liệu riêng tư của nhân viên và dữ liệu công việc công ty luôn được tách biệt hoàn toàn.",
    tipEn: "Security: Personal memory and company work context remain strictly isolated.",
    icon: "shield",
  },
  {
    id: "ent-brain",
    enterpriseTab: "brain",
    titleVi: "Bước 4/8: Lưu Quyết định & Tri thức Công ty",
    titleEn: "Step 4/8: Company Decisions & Knowledge",
    descVi: "Tại tab 'Quyết định & Tri thức', bấm 'Điền mẫu ví dụ' để lưu các quyết định họp, bảng giá hoặc quy trình SOP vừa thu âm. Khi Trưởng phòng bấm Duyệt, toàn bộ Trợ lý AI của nhân viên đều tự nhớ và làm đúng theo.",
    descEn: "Record approved meeting decisions and SOPs (try the 1-click example button). Approved items automatically guide every employee's AI.",
    tipVi: "Lợi ích: Nhân viên mới vào chỉ cần hỏi AI là nắm ngay quy trình chuẩn và quyết định tuần trước.",
    tipEn: "Benefit: New hires ask their AI and immediately learn standard SOPs and recent decisions.",
    icon: "sparkles",
  },
  {
    id: "ent-team",
    enterpriseTab: "team",
    titleVi: "Bước 5/8: Giao việc, Quy trình & Kiểm tra Độ tin cậy AI",
    titleEn: "Step 5/8: Tasks, Workflows & AI Reliability",
    descVi: "Tại tab 'Giao việc & Quy trình', giao việc cho đội ngũ AI kèm giới hạn ngân sách để không tốn tiền quá mức. Trước khi thả chạy tự động, vào '+ -> Công cụ Giám đốc & AI -> Kiểm Tra Độ Tin Cậy AI' để sát hạch chất lượng.",
    descEn: "Assign tasks and workflows with budget caps in 'Tasks & Workflows'. Run 'AI Reliability Check' in CEO Tools before full automation.",
    tipVi: "An toàn chi phí: Quy trình tự động dừng nếu chạm ngưỡng bước tối đa hoặc ngân sách bạn đã đặt.",
    tipEn: "Cost safety: Workflows stop automatically if they hit your max steps or budget cap.",
    icon: "chat",
  },
  {
    id: "ent-omni",
    enterpriseTab: "omnichannel",
    titleVi: "Bước 6/8: Đưa AI vào Nhóm Zalo & Telegram",
    titleEn: "Step 6/8: Connect Zalo & Telegram Groups",
    descVi: "Tại tab 'Zalo / Telegram Nhóm', kết nối nhóm chat công ty, sau đó cấp mã OTP 6 số cho từng nhân viên gõ /bind <mã> trong nhóm. Từ đó cả đội làm việc với AI ngay trên điện thoại.",
    descEn: "Connect company Zalo/Telegram groups, issue 6-digit OTPs, and let staff type /bind <code> in chat to collaborate from mobile.",
    tipVi: "Chống lộ dữ liệu: Nếu nhóm có khách lạ chưa xác thực, AI tự động khóa quyền đọc tài liệu mật.",
    tipEn: "Anti-leak: Unverified guests in a group automatically lock confidential data access.",
    icon: "omni",
  },
  {
    id: "ent-ceo-vault",
    enterpriseTab: "ceo",
    titleVi: "Bước 7/8: Báo cáo 17:00 & Két sắt Giám đốc",
    titleEn: "Step 7/8: 17:00 Daily Pulse & CEO Vault",
    descVi: "Cuối ngày mở 'Báo Cáo Cuối Ngày 17:00' để xem doanh thu, lãi ròng, điểm nghẽn; vào 'Tổng quan Giám đốc' để cất mật khẩu vào Két sắt và tải toàn bộ dữ liệu ra .pdf, Excel (.csv), .sqlite hoặc bản sao lưu mã hóa.",
    descEn: "Check your 17:00 Daily Report for revenue, net margin, and bottlenecks; use 'CEO Overview' to store secrets and export .pdf/.csv/.sqlite.",
    tipVi: "Ghi chú: Nhân viên thường mở mục này sẽ thấy thẻ chào mừng thân thiện thay vì thông báo lỗi.",
    tipEn: "Note: Regular employees see a friendly welcome card instead of an error screen.",
    icon: "shield",
  },
  {
    id: "ent-done",
    enterpriseTab: "ceo",
    titleVi: "Bước 8/8: Gọn nhẹ hằng ngày & Mở rộng 9 mục",
    titleEn: "Step 8/8: Simple Daily Mode & Full 9 Tabs",
    descVi: "Mặc định giao diện chỉ hiện 5 mục chính để ai cũng dùng được ngay. Khi Giám đốc cần xem thêm bảng tính chuyên sâu, bấm 'Mở rộng (9 mục)' hoặc bấm 'Hướng dẫn Enterprise' bất cứ lúc nào.",
    descEn: "Only 5 core tabs show by default so everyone can start easily. Click 'Expand (9 tabs)' or 'Enterprise Guide' anytime.",
    tipVi: "Chúc doanh nghiệp của bạn vận hành trơn tru và tăng trưởng cùng RAI²!",
    tipEn: "Your business is ready to scale smoothly with RAI²!",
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
  const { enterpriseAllowed } = useRai2Mode();
  const [mode, setMode] = useState<TourMode>("general");
  const [stepIdx, setStepIdx] = useState(0);

  useEffect(() => {
    if (!enterpriseAllowed && mode === "enterprise") {
      setMode("general");
      setStepIdx(0);
    }
  }, [enterpriseAllowed, mode]);

  useEffect(() => {
    const onToggle = (ev: Event) => {
      const rawMode = (ev as CustomEvent<{ mode?: TourMode }>).detail?.mode;
      const requestedMode: TourMode | undefined =
        rawMode === "enterprise" && !enterpriseAllowed ? "general" : rawMode;
      setOpen((prev) => {
        if (requestedMode && prev && mode !== requestedMode) {
          setMode(requestedMode);
          setStepIdx(0);
          const firstTab = requestedMode === "enterprise" ? ENTERPRISE_TOUR_STEPS[0]?.enterpriseTab : undefined;
          if (firstTab) selectEnterpriseTourTab(firstTab);
          return true;
        }
        const next = !prev;
        if (next) {
          const nextMode = requestedMode ?? mode;
          setMode(nextMode);
          setStepIdx(0);
          const firstTab = nextMode === "enterprise" ? ENTERPRISE_TOUR_STEPS[0]?.enterpriseTab : undefined;
          if (firstTab) selectEnterpriseTourTab(firstTab);
        }
        return next;
      });
    };
    window.addEventListener(TOGGLE_EVENT, onToggle);
    return () => window.removeEventListener(TOGGLE_EVENT, onToggle);
  }, [mode, enterpriseAllowed]);

  const steps = mode === "enterprise" ? ENTERPRISE_TOUR_STEPS : QUICK_TOUR_STEPS;
  const step = steps[stepIdx] ?? steps[0];

  useEffect(() => {
    if (open && mode === "enterprise" && step?.enterpriseTab) {
      selectEnterpriseTourTab(step.enterpriseTab);
    }
  }, [open, mode, step]);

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

  const switchMode = (nextMode: TourMode) => {
    if (nextMode === "enterprise" && !enterpriseAllowed) {
      openRai2VipUpgradeModal();
      return;
    }
    setMode(nextMode);
    setStepIdx(0);
    if (nextMode === "enterprise" && ENTERPRISE_TOUR_STEPS[0]?.enterpriseTab) {
      selectEnterpriseTourTab(ENTERPRISE_TOUR_STEPS[0].enterpriseTab);
    }
  };

  if (!open) return null;

  const total = steps.length;
  const isFirst = stepIdx === 0;
  const isLast = stepIdx === total - 1;
  const progressPct = Math.round(((stepIdx + 1) / total) * 100);

  return (
    <div
      role="dialog"
      aria-modal="false"
      aria-label={isVi ? "Hướng dẫn sử dụng RAI²" : "RAI² Quick Tour"}
      className="fixed inset-x-2 bottom-2 z-50 sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[430px]"
    >
      <div className="overflow-hidden rounded-2xl border border-accent/30 bg-card shadow-2xl">
        {/* Progress bar */}
        <div className="h-1 w-full bg-raised">
          <div className="h-full bg-accent transition-all duration-300" style={{ width: `${progressPct}%` }} />
        </div>

        <div className="p-4 sm:p-5 space-y-3">
          {/* Mode Switcher */}
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex rounded-lg bg-inset p-0.5 border border-hairline/40 text-[11px]">
              <button
                type="button"
                onClick={() => switchMode("general")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  mode === "general" ? "bg-accent text-white" : "text-ink-secondary hover:text-ink"
                }`}
              >
                {isVi ? "Cơ bản (5 bước)" : "Basic (5)"}
              </button>
              <button
                type="button"
                onClick={() => switchMode("enterprise")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  mode === "enterprise" ? "bg-accent text-white" : "text-ink-secondary hover:text-ink"
                }`}
              >
                {enterpriseAllowed
                  ? (isVi ? "Chuyên sâu Enterprise (8 bước)" : "Enterprise Deep Dive (8)")
                  : (isVi ? "Enterprise (VIP)" : "Enterprise (VIP)")}
              </button>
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

          {/* Header */}
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/10">
              <StepIcon icon={step.icon} />
            </div>
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-accent">
                {mode === "enterprise"
                  ? isVi
                    ? `Hướng dẫn Enterprise · ${stepIdx + 1}/${total}`
                    : `Enterprise Guide · ${stepIdx + 1}/${total}`
                  : isVi
                    ? `Hướng dẫn nhanh · ${stepIdx + 1}/${total}`
                    : `Quick Tour · ${stepIdx + 1}/${total}`}
              </div>
              <h3 className="text-sm sm:text-base font-semibold text-ink leading-snug">
                {isVi ? step.titleVi : step.titleEn}
              </h3>
            </div>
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
            {steps.map((s, idx) => (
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

          {/* Footer actions - 40px+ height for easy mobile touch */}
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

export function TourGuideToggleButton({ compact = false, mode }: { compact?: boolean; mode?: TourMode }) {
  const { state } = useStore();
  const lang = effectiveLanguage(useLanguageChoice(), state.config?.language);
  const isVi = lang === "vi" || lang.startsWith("vi-");
  const label = mode === "enterprise" ? (isVi ? "Hướng dẫn Enterprise" : "Enterprise Guide") : isVi ? "Hướng dẫn" : "Guide";
  return (
    <button
      type="button"
      data-testid={mode === "enterprise" ? "enterprise-tour-guide-toggle" : "tour-guide-toggle"}
      onClick={() => toggleRai2QuickTour(mode)}
      title={isVi ? "Bật / Tắt Hướng dẫn sử dụng" : "Toggle Tour Guide"}
      aria-label={label}
      className={
        compact
          ? "flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink"
          : "inline-flex items-center gap-1.5 rounded-full border border-hairline/40 bg-raised px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-control hover:text-ink"
      }
    >
      <HelpCircle size={15} className="text-accent shrink-0" />
      {!compact && <span className="max-sm:hidden">{label}</span>}
    </button>
  );
}
