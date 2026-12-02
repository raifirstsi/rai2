import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  ClipboardCopy,
  FileUp,
  Loader2,
  Mic,
  QrCode,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  TrendingUp,
  X,
} from "lucide-react";

import { api } from "@/state/store";

interface PendingAction {
  id: string;
  kind: string;
  title: string;
  summaryLines: string[];
  expiresAt: number;
  status: string;
}

interface BlueprintItem {
  id: "pharma_healthcare" | "ecommerce_retail" | "b2b_agency" | "sme_standard";
  name: string;
  badge: string;
  description: string;
  zones: string[];
  minMarginPercent: number;
  monthlyBudgetCapUsd: number;
}

interface CeoOwnerPublic {
  ceoEmail?: string;
  ceoName?: string;
  ceoZaloUid?: string;
  ceoZaloPhone?: string;
  hasZaloBound: boolean;
  hasTelegramBound: boolean;
  activeOtpCount: number;
}

interface ZaloPersonalQuickStatus {
  state: "connected" | "not-connected";
  displayName?: string;
  phone?: string;
}

type DrawerTab = "blueprints" | "file" | "zalo";

const chipCls =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-card px-2.5 py-1 text-[11.5px] font-medium text-ink shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all hover:border-accent/50 hover:bg-raised hover:text-accent-text active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50";

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Không đọc được tệp"));
    reader.readAsDataURL(file);
  });
}

export function EnterpriseCeoCommandBar({
  onInsertPrompt,
}: {
  onInsertPrompt?: (prompt: string) => void;
}) {
  const [isAdminAllowed, setIsAdminAllowed] = useState<boolean | null>(null);
  const [pending, setPending] = useState<PendingAction[]>([]);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err" | "info"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Inline quick command box
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdText, setCmdText] = useState("");

  // Zero-touch Setup Drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("blueprints");
  const [blueprints, setBlueprints] = useState<BlueprintItem[]>([]);
  const [selectedBp, setSelectedBp] = useState<BlueprintItem["id"]>("pharma_healthcare");
  const [companyName, setCompanyName] = useState("");
  const [minMargin, setMinMargin] = useState("18");

  // CEO Owner + Zalo QR inside drawer
  const [ceoOwner, setCeoOwner] = useState<CeoOwnerPublic | null>(null);
  const [otpCode, setOtpCode] = useState<string | null>(null);
  const [copiedOtp, setCopiedOtp] = useState(false);
  const [zaloStatus, setZaloStatus] = useState<ZaloPersonalQuickStatus | null>(null);
  const [zaloQrData, setZaloQrData] = useState<string | null>(null);
  const qrPollRef = useRef<number | null>(null);

  // Knowledge quick upload + Setup file upload refs
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const setupFileInputRef = useRef<HTMLInputElement | null>(null);
  const [docZone, setDocZone] = useState("sales");

  // Voice recording state
  const [recording, setRecording] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const loadPending = useCallback(async () => {
    try {
      const res = (await api("/api/enterprise/chat-commands/pending")) as { pending?: PendingAction[] };
      if (Array.isArray(res?.pending)) setPending(res.pending);
      setIsAdminAllowed(true);
    } catch {
      setIsAdminAllowed(false);
    }
  }, []);

  const loadDrawerData = useCallback(async () => {
    try {
      const [bpRes, ownerRes, zaloRes] = await Promise.all([
        api("/api/enterprise/blueprints").catch(() => null),
        api("/api/enterprise/ceo-owner").catch(() => null),
        api("/api/zalo/personal").catch(() => null),
      ]);
      if (bpRes && Array.isArray((bpRes as { blueprints?: BlueprintItem[] }).blueprints)) {
        setBlueprints((bpRes as { blueprints: BlueprintItem[] }).blueprints);
      }
      if (ownerRes && (ownerRes as { owner?: CeoOwnerPublic }).owner) {
        setCeoOwner((ownerRes as { owner: CeoOwnerPublic }).owner);
      }
      if (zaloRes && typeof zaloRes === "object") {
        setZaloStatus(zaloRes as ZaloPersonalQuickStatus);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadPending();
    return () => {
      if (qrPollRef.current) {
        clearInterval(qrPollRef.current);
        qrPollRef.current = null;
      }
    };
  }, [loadPending]);

  useEffect(() => {
    if (drawerOpen) {
      void loadDrawerData();
    }
  }, [drawerOpen, loadDrawerData]);

  const runCommand = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setBusyId("exec");
    setFeedback(null);
    try {
      const res = (await api("/api/enterprise/chat-commands/execute", {
        method: "POST",
        body: JSON.stringify({ text: trimmed }),
      })) as {
        handled?: boolean;
        reply?: string;
        pendingAction?: PendingAction;
        blockedReason?: string;
      };
      if (res.pendingAction) {
        await loadPending();
        setFeedback({ kind: "info", text: res.reply || `Đã tạo yêu cầu xác nhận: ${res.pendingAction.title}` });
      } else if (res.handled && res.reply) {
        setFeedback({ kind: res.blockedReason ? "err" : "ok", text: res.reply });
        await loadPending();
      } else if (onInsertPrompt) {
        onInsertPrompt(trimmed);
        setFeedback({ kind: "info", text: "Đã chuyển câu hỏi vào khung chat AI chính." });
      }
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không thể thực thi lệnh." });
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirm = async (actionId: string) => {
    setBusyId(actionId);
    setFeedback(null);
    try {
      const res = (await api("/api/enterprise/chat-commands/confirm", {
        method: "POST",
        body: JSON.stringify({ actionId }),
      })) as { reply?: string; blockedReason?: string };
      setFeedback({ kind: res.blockedReason ? "err" : "ok", text: res.reply || "✅ Đã thực thi thành công." });
      await loadPending();
      if (drawerOpen) void loadDrawerData();
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Xác nhận thất bại." });
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (actionId: string) => {
    setBusyId(actionId);
    try {
      const res = (await api("/api/enterprise/chat-commands/cancel", {
        method: "POST",
        body: JSON.stringify({ actionId }),
      })) as { reply?: string };
      setFeedback({ kind: "info", text: res.reply || "Đã hủy thao tác." });
      await loadPending();
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không hủy được." });
    } finally {
      setBusyId(null);
    }
  };

  const prepareBlueprint = async () => {
    setBusyId("blueprint");
    setFeedback(null);
    try {
      const parsedMargin = Number(minMargin);
      const res = (await api("/api/enterprise/blueprints/prepare", {
        method: "POST",
        body: JSON.stringify({
          blueprintId: selectedBp,
          companyName: companyName.trim() || undefined,
          minMarginPercent: Number.isFinite(parsedMargin) && parsedMargin > 0 ? parsedMargin : undefined,
        }),
      })) as { pendingAction?: PendingAction };
      if (res.pendingAction) {
        await loadPending();
        setDrawerOpen(false);
        setFeedback({
          kind: "info",
          text: `Đã tạo bản xem trước "${res.pendingAction.title}". Bấm ✅ Xác nhận bên dưới để áp dụng ngay.`,
        });
      }
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không tạo được bản xem trước." });
    } finally {
      setBusyId(null);
    }
  };

  const handleSetupFile = async (file: File) => {
    setBusyId("setup-file");
    setFeedback(null);
    try {
      const contentBase64 = await fileToBase64(file);
      const res = (await api("/api/enterprise/blueprints/parse-file", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, contentBase64 }),
      })) as { pendingAction?: PendingAction };
      if (res.pendingAction) {
        await loadPending();
        setDrawerOpen(false);
        setFeedback({
          kind: "info",
          text: `Đã phân tích tệp "${file.name}". Kiểm tra tóm tắt và bấm ✅ Xác nhận bên dưới để thiết lập tự động.`,
        });
      }
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không đọc được tệp thiết lập." });
    } finally {
      setBusyId(null);
    }
  };

  const handleKnowledgeUpload = async (file: File) => {
    setBusyId("doc-upload");
    setFeedback(null);
    try {
      const contentBase64 = await fileToBase64(file);
      await api("/api/enterprise/memory/upload", {
        method: "POST",
        body: JSON.stringify({
          filename: file.name,
          contentBase64,
          zone: docZone,
          dataTier: docZone === "finance" ? "confidential" : "zone",
          preloadMode: "on_demand",
        }),
      });
      setFeedback({
        kind: "ok",
        text: `✅ Đã nạp tài liệu "${file.name}" vào Trí nhớ Doanh nghiệp (Phòng: ${docZone.toUpperCase()}). AI đã sẵn sàng tra cứu ngay!`,
      });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Tải tài liệu thất bại." });
    } finally {
      setBusyId(null);
    }
  };

  const issueCeoOtp = async () => {
    setBusyId("otp");
    try {
      const res = (await api("/api/enterprise/ceo-owner/otp", {
        method: "POST",
        body: JSON.stringify({ channel: "zalo" }),
      })) as { challenge?: { code: string } };
      if (res.challenge?.code) {
        setOtpCode(res.challenge.code);
        setCopiedOtp(false);
      }
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không tạo được mã OTP CEO." });
    } finally {
      setBusyId(null);
    }
  };

  const revokeCeoZalo = async () => {
    setBusyId("revoke-ceo");
    try {
      await api("/api/enterprise/ceo-owner", {
        method: "POST",
        body: JSON.stringify({ ceoZaloUid: null }),
      });
      await loadDrawerData();
      setFeedback({ kind: "info", text: "Đã gỡ liên kết Zalo CEO. Bạn có thể tạo mã OTP mới để xác thực lại." });
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không gỡ được liên kết." });
    } finally {
      setBusyId(null);
    }
  };

  const startZaloQr = async () => {
    setBusyId("zalo-qr");
    try {
      await api("/api/zalo/personal/qr", { method: "POST" });
      if (qrPollRef.current) clearInterval(qrPollRef.current);
      qrPollRef.current = window.setInterval(async () => {
        try {
          const res = (await api("/api/zalo/personal/qr")) as {
            connected?: boolean;
            qrStatus?: string;
            qrData?: string | null;
          };
          if (res.qrData) setZaloQrData(res.qrData);
          if (res.connected || res.qrStatus === "ready") {
            if (qrPollRef.current) {
              clearInterval(qrPollRef.current);
              qrPollRef.current = null;
            }
            setZaloQrData(null);
            await loadDrawerData();
            setFeedback({ kind: "ok", text: "✅ Đã kết nối Zalo Bot thành công! Tiếp theo hãy xác thực mã OTP CEO bên dưới." });
          }
        } catch {
          // ignore poll blip
        }
      }, 2000);
    } catch (err) {
      setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Không khởi tạo được mã QR Zalo." });
    } finally {
      setBusyId(null);
    }
  };

  const toggleVoiceCommand = async () => {
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setFeedback({ kind: "err", text: "Trình duyệt không hỗ trợ thu âm giọng nói." });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      chunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" });
        setBusyId("voice");
        try {
          const reader = new FileReader();
          const b64: string = await new Promise((resolve, reject) => {
            reader.onload = () => {
              const s = String(reader.result || "");
              const idx = s.indexOf(",");
              resolve(idx >= 0 ? s.slice(idx + 1) : s);
            };
            reader.onerror = () => reject(new Error("Lỗi đọc âm thanh"));
            reader.readAsDataURL(blob);
          });
          const res = (await api("/api/enterprise/voice-transcribe", {
            method: "POST",
            body: JSON.stringify({ audioBase64: b64, mimeType: blob.type || "audio/webm" }),
          })) as { text?: string };
          const transcript = res.text?.trim();
          if (transcript) {
            setCmdOpen(true);
            setCmdText(transcript);
            await runCommand(transcript);
          } else {
            setFeedback({ kind: "info", text: "Không nghe rõ nội dung giọng nói, bạn thử nói lại nhé." });
          }
        } catch (err) {
          setFeedback({ kind: "err", text: err instanceof Error ? err.message : "Chuyển giọng nói thất bại." });
        } finally {
          setBusyId(null);
        }
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
    } catch {
      setFeedback({ kind: "err", text: "Vui lòng cấp quyền Micro cho trình duyệt để dùng Nói lệnh." });
    }
  };

  if (isAdminAllowed !== true) return null;

  return (
    <div data-enterprise-ceo-bar className="mx-auto mb-1.5 flex w-full max-w-[var(--chat-composer-max,48rem)] flex-col gap-2 px-3">
      {/* 1. Pending 2-Step Confirmation Cards */}
      {pending.map((act) => (
        <div
          key={act.id}
          data-enterprise-action-card={act.id}
          className="rounded-xl border border-accent/40 bg-card p-3 text-[12.5px] text-ink shadow-sm"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-ink">
              <ShieldCheck size={15} className="shrink-0 text-accent" />
              <span>Xác nhận lệnh CEO: {act.title}</span>
            </div>
            <span className="shrink-0 rounded-full bg-raised px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary">
              Hiệu lực 5 phút
            </span>
          </div>
          {act.summaryLines.length > 0 && (
            <ul className="mt-1.5 space-y-0.5 pl-5 text-[12px] text-ink-secondary list-disc">
              {act.summaryLines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => void handleConfirm(act.id)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-accent px-3.5 py-1 text-[12px] font-semibold text-white shadow-sm transition hover:brightness-110 disabled:opacity-50"
            >
              {busyId === act.id ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
              Xác nhận thực thi
            </button>
            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => void handleCancel(act.id)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-hairline bg-raised px-3 py-1 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-50"
            >
              <X size={13} />
              Hủy
            </button>
          </div>
        </div>
      ))}

      {/* 2. Instant Feedback / Executive Report Card */}
      {feedback && (
        <div
          className={`relative rounded-xl border px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap shadow-sm ${
            feedback.kind === "err"
              ? "border-danger/40 bg-danger/10 text-danger"
              : feedback.kind === "ok"
                ? "border-success/40 bg-card text-ink"
                : "border-accent/30 bg-card text-ink"
          }`}
        >
          <button
            type="button"
            aria-label="Đóng thông báo"
            onClick={() => setFeedback(null)}
            className="absolute right-2 top-2 rounded-full p-0.5 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={13} />
          </button>
          <div className="pr-5">{feedback.text}</div>
        </div>
      )}

      {/* 3. Zero-Touch Setup Drawer (Blueprints / 1-File Upload / Zalo QR & CEO OTP) */}
      {drawerOpen && (
        <div
          data-enterprise-setup-drawer
          className="rounded-2xl border border-hairline bg-card p-3.5 text-ink shadow-md"
        >
          <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-hairline pb-2">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Sparkles size={15} className="text-accent" />
              <span>Thiết lập Doanh nghiệp Nhanh (Không cần cấu hình phức tạp)</span>
            </div>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              className="rounded-full p-1 text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <X size={14} />
            </button>
          </div>

          <div className="mb-3 flex flex-wrap gap-1.5">
            {(
              [
                { id: "blueprints", label: "1. Mẫu Ngành 1 Chạm" },
                { id: "file", label: "2. Thả 1 File Setup (.docx/.txt)" },
                { id: "zalo", label: "3. Zalo Bot & Xác thực CEO" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setDrawerTab(t.id)}
                className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-semibold transition ${
                  drawerTab === t.id
                    ? "bg-accent text-white shadow-sm"
                    : "border border-hairline bg-raised text-ink hover:border-accent/40"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {drawerTab === "blueprints" && (
            <div className="flex flex-col gap-2.5">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {blueprints.map((bp) => {
                  const active = selectedBp === bp.id;
                  return (
                    <button
                      key={bp.id}
                      type="button"
                      onClick={() => {
                        setSelectedBp(bp.id);
                        setMinMargin(String(bp.minMarginPercent));
                      }}
                      className={`cursor-pointer rounded-xl border p-2.5 text-left transition ${
                        active
                          ? "border-accent bg-raised shadow-sm"
                          : "border-hairline bg-app hover:border-accent/40"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[12.5px] font-semibold text-ink">{bp.name}</span>
                        <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[10px] font-semibold text-accent-text">
                          {bp.badge}
                        </span>
                      </div>
                      <p className="mt-1 text-[11.5px] leading-snug text-ink-secondary">{bp.description}</p>
                    </button>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="Tên công ty (vd: Công Ty Cổ Phần GlobalPharma)"
                  className="h-8 min-w-[200px] flex-1 rounded-lg border border-hairline bg-inset px-2.5 text-[12px] text-ink placeholder:text-ink-secondary focus:border-accent focus:outline-none"
                />
                <input
                  type="number"
                  min={5}
                  max={80}
                  value={minMargin}
                  onChange={(e) => setMinMargin(e.target.value)}
                  placeholder="Biên lãi %"
                  title="Ngưỡng cảnh báo biên lợi nhuận (%)"
                  className="h-8 w-24 rounded-lg border border-hairline bg-inset px-2.5 text-[12px] text-ink focus:border-accent focus:outline-none"
                />
                <button
                  type="button"
                  disabled={busyId !== null}
                  onClick={() => void prepareBlueprint()}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-accent px-4 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50"
                >
                  {busyId === "blueprint" ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  Xem trước & Áp dụng
                </button>
              </div>
            </div>
          )}

          {drawerTab === "file" && (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-accent/40 bg-raised/40 p-4 text-center">
              <FileUp size={22} className="text-accent" />
              <p className="text-[12.5px] font-medium text-ink">
                Tải lên 1 tệp Thông tin Doanh nghiệp (.docx, .txt, .md, .csv)
              </p>
              <p className="text-[11.5px] text-ink-secondary">
                Hệ thống tự bóc tách tên công ty, phòng ban, danh sách nhân sự, ngưỡng lãi ròng và nạp hồ sơ vào Trí nhớ Doanh nghiệp — bạn chỉ cần bấm 1 nút Xác nhận!
              </p>
              <input
                ref={setupFileInputRef}
                type="file"
                accept=".docx,.txt,.md,.csv,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleSetupFile(f);
                  e.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => setupFileInputRef.current?.click()}
                className="mt-1 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-accent px-4 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-50"
              >
                {busyId === "setup-file" ? <Loader2 size={13} className="animate-spin" /> : <FileUp size={13} />}
                Chọn tệp Thiết lập từ máy
              </button>
            </div>
          )}

          {drawerTab === "zalo" && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {/* Part A: Zalo Bot QR */}
              <div className="rounded-xl border border-hairline bg-app p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink">Bước A: Nick Zalo của Bot</span>
                  {zaloStatus?.state === "connected" && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-success">
                      <CheckCircle2 size={12} /> Đã kết nối
                    </span>
                  )}
                </div>
                {zaloStatus?.state === "connected" ? (
                  <p className="mt-1.5 text-[11.5px] text-ink-secondary">
                    Đang chạy nick: <strong className="text-ink">{zaloStatus.displayName || zaloStatus.phone}</strong>.
                  </p>
                ) : (
                  <div className="mt-2 flex flex-col items-center gap-2">
                    {zaloQrData ? (
                      <img src={zaloQrData} alt="Zalo QR" className="size-36 rounded-lg bg-white p-1.5 shadow" />
                    ) : (
                      <button
                        type="button"
                        disabled={busyId !== null}
                        onClick={() => void startZaloQr()}
                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-accent px-3.5 text-[11.5px] font-semibold text-white hover:brightness-110"
                      >
                        {busyId === "zalo-qr" ? <Loader2 size={12} className="animate-spin" /> : <QrCode size={13} />}
                        Hiện mã QR kết nối Zalo Bot
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Part B: CEO Owner OTP Verification */}
              <div className="rounded-xl border border-hairline bg-app p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-ink">Bước B: Xác thực Zalo Chính chủ CEO</span>
                  {ceoOwner?.hasZaloBound && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-success">
                      <ShieldCheck size={12} /> Đã khóa CEO
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[11.5px] text-ink-secondary">
                  Chỉ duy nhất Zalo CEO đã xác thực mới được gõ <code>@RAI2 gắn nhóm này cho phòng ...</code> và ra lệnh quản trị qua Zalo.
                </p>
                {ceoOwner?.hasZaloBound ? (
                  <div className="mt-2 flex items-center justify-between gap-2 text-[11.5px]">
                    <span className="truncate text-ink">
                      UID CEO: <strong>{ceoOwner.ceoZaloUid}</strong>
                    </span>
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void revokeCeoZalo()}
                      className="cursor-pointer text-[11px] font-medium text-danger hover:underline"
                    >
                      Đổi Zalo CEO
                    </button>
                  </div>
                ) : (
                  <div className="mt-2 flex flex-col gap-1.5">
                    {otpCode ? (
                      <div className="flex items-center justify-between rounded-lg border border-accent/40 bg-raised px-2.5 py-1.5">
                        <code className="text-[13px] font-bold tracking-wider text-ink">{otpCode}</code>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(otpCode);
                            setCopiedOtp(true);
                          }}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-card px-2 py-0.5 text-[11px] font-medium text-accent-text"
                        >
                          <ClipboardCopy size={11} />
                          {copiedOtp ? "Đã chép" : "Chép"}
                        </button>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void issueCeoOtp()}
                      className="inline-flex h-8 w-fit cursor-pointer items-center gap-1.5 rounded-full bg-accent px-3.5 text-[11.5px] font-semibold text-white hover:brightness-110"
                    >
                      {busyId === "otp" ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={13} />}
                      {otpCode ? "Tạo mã OTP mới" : "Tạo mã OTP xác thực CEO"}
                    </button>
                    {otpCode && (
                      <span className="text-[11px] text-ink-secondary">
                        Dùng Zalo cá nhân của Sếp nhắn đúng mã <strong>{otpCode}</strong> cho nick Zalo Bot (hiệu lực 10 phút).
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4. Optional 1-Line CEO Direct Command Bar */}
      {cmdOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const q = cmdText.trim();
            if (!q) return;
            setCmdText("");
            void runCommand(q);
          }}
          className="flex items-center gap-1.5 rounded-xl border border-accent/40 bg-card px-2.5 py-1.5 shadow-sm"
        >
          <Terminal size={14} className="shrink-0 text-accent" />
          <input
            type="text"
            value={cmdText}
            onChange={(e) => setCmdText(e.target.value)}
            placeholder="Ra lệnh quản trị (vd: Thêm nhân viên Lan phòng Sales email lan@cty.vn | Bật chặn lộ giá vốn | Giao phòng Marketing ...)"
            className="min-w-0 flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <button
            type="submit"
            disabled={busyId !== null || !cmdText.trim()}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-accent px-3 text-[11.5px] font-semibold text-white hover:brightness-110 disabled:opacity-40"
          >
            {busyId === "exec" ? <Loader2 size={12} className="animate-spin" /> : <Send size={11} />}
            Chạy
          </button>
          <button
            type="button"
            onClick={() => setCmdOpen(false)}
            className="rounded-full p-1 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={13} />
          </button>
        </form>
      )}

      {/* 5. Compact 1-Row CEO Quick Action Strip */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            setDrawerTab("blueprints");
            setDrawerOpen((v) => !v);
          }}
          className={chipCls}
        >
          <Sparkles size={12} className="text-accent" />
          <span>Thiết lập 3 phút</span>
        </button>

        <button type="button" onClick={() => setCmdOpen((v) => !v)} className={chipCls}>
          <Terminal size={12} className="text-accent" />
          <span>Ra lệnh CEO</span>
        </button>

        <button type="button" disabled={busyId !== null} onClick={() => void runCommand("Báo cáo P&L")} className={chipCls}>
          <TrendingUp size={12} className="text-success" />
          <span>P&amp;L hôm nay</span>
        </button>

        <button type="button" disabled={busyId !== null} onClick={() => void runCommand("Việc chờ duyệt")} className={chipCls}>
          <CheckCircle2 size={12} className="text-warning" />
          <span>Việc chờ duyệt</span>
        </button>

        <button
          type="button"
          onClick={() => {
            setDrawerTab("zalo");
            setDrawerOpen(true);
          }}
          className={chipCls}
        >
          <QrCode size={12} className="text-accent" />
          <span>Zalo &amp; CEO</span>
        </button>

        <input
          ref={docInputRef}
          type="file"
          accept=".pdf,.docx,.txt,.md,.csv"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleKnowledgeUpload(f);
            e.currentTarget.value = "";
          }}
        />
        <span className="inline-flex items-center overflow-hidden rounded-full border border-hairline bg-card shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
          <button
            type="button"
            disabled={busyId !== null}
            onClick={() => docInputRef.current?.click()}
            className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-raised hover:text-accent-text"
          >
            {busyId === "doc-upload" ? <Loader2 size={12} className="animate-spin" /> : <FileUp size={12} className="text-accent" />}
            <span>Nạp tài liệu</span>
          </button>
          <select
            aria-label="Phòng ban cho tài liệu"
            value={docZone}
            onChange={(e) => setDocZone(e.target.value)}
            className="border-l border-hairline bg-raised/60 px-1.5 py-1 text-[11px] font-medium text-ink focus:outline-none"
          >
            <option value="all">Toàn Cty</option>
            <option value="sales">Sales</option>
            <option value="finance">Tài chính</option>
            <option value="operations">Kho/VH</option>
            <option value="marketing">Marketing</option>
            <option value="hr">Nhân sự</option>
          </select>
        </span>

        <button
          type="button"
          disabled={busyId === "voice"}
          onClick={() => void toggleVoiceCommand()}
          className={
            recording
              ? "inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-danger bg-danger px-2.5 py-1 text-[11.5px] font-semibold text-white shadow-sm animate-pulse"
              : chipCls
          }
          title="Nhấn để nói lệnh bằng giọng nói, nhấn lần nữa để gửi"
        >
          {busyId === "voice" ? (
            <Loader2 size={12} className="animate-spin" />
          ) : recording ? (
            <Square size={11} />
          ) : (
            <Mic size={12} className="text-accent" />
          )}
          <span>{recording ? "Đang nghe..." : "Nói lệnh"}</span>
        </button>
      </div>
    </div>
  );
}
