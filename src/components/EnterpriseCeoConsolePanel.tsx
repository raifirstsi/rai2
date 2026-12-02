import { useCallback, useEffect, useState } from "react";
import { BarChart3, Download, KeyRound, Lock, RefreshCw, ShieldCheck } from "lucide-react";

interface CeoConsoleSnap {
  tenantId: string;
  generatedAt: string;
  organization: {
    activeEmployees: number;
    offboardedEmployees: number;
    zones: Array<{
      zone: string;
      employees: number;
      openTasks: number;
      completedTasks: number;
      blockedTasks: number;
      decisions: number;
      knowledge: number;
    }>;
  };
  productivity: {
    totalTasks: number;
    completedTasks: number;
    reviewNeededTasks: number;
    blockedTasks: number;
    completionRatePct: number;
    totalDagWorkflows: number;
    totalDagRuns: number;
    completedDagRuns: number;
  };
  knowledge: {
    approvedDecisions: number;
    proposedDecisions: number;
    approvedKnowledge: number;
    proposedKnowledge: number;
    totalKnowledgeUsage: number;
    handoversCount: number;
  };
  security: {
    dlpEventsCount: number;
    confidentialReroutesCount: number;
    offboardBlocksCount: number;
    dekKeyVersion: number;
    dekRotatedAt: number;
    sealedSecretsCount: number;
    sealedSecretNames: string[];
    omnichannelCount: number;
    activeChannelBindings: number;
    merkleIntegrityValid: boolean;
  };
  aiSpend: {
    totalCostUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    byModel: Array<{ model: string; turns: number; costUsd: number }>;
  };
  telemetry?: {
    totalRequests: number;
    avgLatencyMs: number;
    errorRatePct: number;
    totalTokens: number;
  };
  runtimeHealth?: {
    zaloGateway: "ok" | "idle";
    telegramBot: "ok" | "idle";
    llmProviders: "ok" | "degraded";
    diskFreeGb: number;
    ramUsedPct: number;
  };
  activityLog?: Array<{ ts: number; actor: string; action: string; summaryVi: string }>;
  recentTraces?: Array<{
    id: string;
    ts: number;
    botId: string;
    modelProvider: string;
    reasoningEffort: string;
    durationMs: number;
    tokenCount: number;
    stages: string[];
    blockedReason?: string;
  }>;
}

function triggerDownload(filename: string, content: BlobPart, mime: string) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function EnterpriseCeoConsolePanel() {
  const [snap, setSnap] = useState<CeoConsoleSnap | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [isNonAdmin, setIsNonAdmin] = useState(false);

  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [tools, setTools] = useState<Array<{ id: string; name: string; url: string; method: string; hasApiKey: boolean; apiKeyMasked: string }>>([]);
  const [toolName, setToolName] = useState("");
  const [toolUrl, setToolUrl] = useState("");
  const [toolKey, setToolKey] = useState("");
  const [policyBotId, setPolicyBotId] = useState("bot-cskh");
  const [policyEffort, setPolicyEffort] = useState<"low" | "medium" | "high">("medium");
  const [policyFallbacks, setPolicyFallbacks] = useState("ollama-local");

  const loadConsole = useCallback(async () => {
    try {
      const resp = await fetch("/api/enterprise/ceo-console");
      const data = (await resp.json()) as { console?: CeoConsoleSnap; error?: string };
      if (resp.status === 403) {
        setIsNonAdmin(true);
        return;
      }
      if (!resp.ok || !data.console) {
        setErr(data.error || "Không thể tải bảng tổng quan. Vui lòng thử lại.");
        return;
      }
      setSnap(data.console);
      try {
        const tResp = await fetch("/api/enterprise/tools");
        if (tResp.ok) {
          const tData = (await tResp.json()) as { tools?: Array<{ id: string; name: string; url: string; method: string; hasApiKey: boolean; apiKeyMasked: string }> };
          if (tData.tools) setTools(tData.tools);
        }
      } catch {}
    } catch {
      setErr("Lỗi kết nối máy chủ.");
    }
  }, []);

  useEffect(() => {
    void loadConsole();
  }, [loadConsole]);

  const handleSealSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretName.trim() || !secretValue.trim()) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/sovereignty/secrets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secretName, plaintext: secretValue }),
      });
      const data = (await resp.json()) as { success?: boolean; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể mã hóa secret.");
        return;
      }
      setSecretName("");
      setSecretValue("");
      setMsg("Đã mã hóa an toàn và cất vào két sắt công ty.");
      void loadConsole();
    } finally {
      setBusy(false);
    }
  };

  const handleRotateDek = async () => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/sovereignty/rotate-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId: "default" }),
      });
      const data = (await resp.json()) as { success?: boolean; rotated?: { keyVersion: number; reencryptedSecrets: number }; error?: string };
      if (!resp.ok || !data.success || !data.rotated) {
        setErr(data.error || "Không thể đổi chìa khóa bảo mật.");
        return;
      }
      setMsg(`Đã tạo chìa khóa bảo mật mới (phiên bản v${data.rotated.keyVersion}) và khóa lại ${data.rotated.reencryptedSecrets} mật khẩu.`);
      void loadConsole();
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSecret = async (name: string) => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/sovereignty/secrets", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secretName: name }),
      });
      const data = (await resp.json()) as { success?: boolean; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể xóa secret.");
        return;
      }
      setMsg(`Đã thu hồi secret "${name}".`);
      void loadConsole();
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const parsed = JSON.parse(await file.text()) as { tenantId?: string; keyVersion?: number; ciphertext?: string };
      const resp = await fetch("/api/enterprise/sovereignty/verify-backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed),
      });
      const data = (await resp.json()) as { valid?: boolean; schema?: string };
      if (!resp.ok || !data.valid) {
        setErr("File sao lưu không hợp lệ hoặc đã bị chỉnh sửa!");
        return;
      }
      setMsg(`File sao lưu hợp lệ và nguyên vẹn 100%!`);
    } catch {
      setErr("Tệp JSON không đúng định dạng .rai2enc.json.");
    } finally {
      e.target.value = "";
      setBusy(false);
    }
  };

  const handleSaveBotPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!policyBotId.trim()) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const resp = await fetch("/api/enterprise/governance/bot-policy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          botId: policyBotId.trim(),
          reasoningEffort: policyEffort,
          fallbackEngineIds: policyFallbacks.split(",").map((s) => s.trim()).filter(Boolean),
        }),
      });
      const data = (await resp.json()) as { error?: string };
      if (!resp.ok) {
        setErr(data.error || "Không thể lưu cấu hình Reasoning Effort / Failover.");
        return;
      }
      setMsg(`Đã lưu cấu hình Bot ${policyBotId} (Effort: ${policyEffort}).`);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateTool = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!toolName.trim() || !toolUrl.trim()) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const resp = await fetch("/api/enterprise/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: toolName, url: toolUrl, method: "POST", apiKey: toolKey || undefined }),
      });
      const data = (await resp.json()) as { tools?: typeof tools; error?: string };
      if (!resp.ok) {
        setErr(data.error || "Không thể lưu công cụ API (kiểm tra HTTPS & Anti-SSRF).");
        return;
      }
      if (data.tools) setTools(data.tools);
      setToolName("");
      setToolUrl("");
      setToolKey("");
      setMsg("Đã mã hóa API Key (DEK) và lưu công cụ ngoài an toàn.");
    } finally {
      setBusy(false);
    }
  };

  const handleTestTool = async (id: string, name: string) => {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const resp = await fetch("/api/enterprise/tools/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolId: id, payload: { ping: true } }),
      });
      const data = (await resp.json()) as { ok?: boolean; status?: number; error?: string };
      if (!resp.ok || !data.ok) {
        setErr(`Test công cụ ${name} thất bại: ${data.error || resp.status}`);
        return;
      }
      setMsg(`Test công cụ ${name} thành công (HTTP ${data.status ?? 200}).`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTool = async (id: string) => {
    setBusy(true);
    setErr(null);
    try {
      const resp = await fetch(`/api/enterprise/tools/${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = (await resp.json()) as { tools?: typeof tools; error?: string };
      if (!resp.ok) {
        setErr(data.error || "Không thể xóa công cụ.");
        return;
      }
      if (data.tools) setTools(data.tools);
      setMsg("Đã xóa công cụ ngoài.");
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async (format: "json" | "markdown" | "csv" | "pdf" | "sqlite" | "encrypted") => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch(`/api/enterprise/sovereignty/export?format=${format}`);
      if (!resp.ok) {
        const errData = (await resp.json().catch(() => ({}))) as { error?: string };
        setErr(errData.error || "Không thể xuất dữ liệu.");
        return;
      }
      const dateStr = new Date().toISOString().slice(0, 10);
      if (format === "pdf") {
        const blob = await resp.blob();
        triggerDownload(`rai2-sovereign-export-${dateStr}.pdf`, blob, "application/pdf");
        setMsg("Đã xuất gói dữ liệu chủ quyền (PDF).");
        return;
      }
      if (format === "sqlite") {
        const blob = await resp.blob();
        triggerDownload(`rai2-sovereign-export-${dateStr}.sqlite`, blob, "application/vnd.sqlite3");
        setMsg("Đã xuất gói dữ liệu chủ quyền (SQLite).");
        return;
      }
      const data = (await resp.json()) as { content?: string; bundle?: unknown; package?: unknown; error?: string };
      if (format === "markdown" && data.content) {
        triggerDownload(`rai2-sovereign-export-${dateStr}.md`, data.content, "text/markdown");
      } else if (format === "csv" && data.content) {
        triggerDownload(`rai2-sovereign-export-${dateStr}.csv`, data.content, "text/csv;charset=utf-8");
      } else if (format === "encrypted" && data.package) {
        triggerDownload(`rai2-envelope-backup-${dateStr}.rai2enc.json`, JSON.stringify(data.package, null, 2), "application/json");
      } else {
        triggerDownload(`rai2-open-export-${dateStr}.json`, JSON.stringify(data.bundle ?? data, null, 2), "application/json");
      }
      setMsg(`Đã xuất gói dữ liệu chủ quyền (${format.toUpperCase()}).`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-ink">
          <BarChart3 size={15} /> Bảng Tổng quan Giám đốc & An toàn Dữ liệu
        </div>
        <button type="button" disabled={busy} onClick={() => void loadConsole()} className="inline-flex items-center gap-1 rounded-lg bg-raised px-2.5 py-1 text-xs text-ink-secondary hover:text-ink">
          <RefreshCw size={12} /> Làm mới
        </button>
      </div>

      {msg && <div className="rounded-lg bg-emerald-500/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400">{msg}</div>}
      {isNonAdmin && (
        <div className="rounded-xl border border-accent/30 bg-accent/5 p-4 text-xs space-y-2.5">
          <div className="text-sm font-semibold text-ink">Chào mừng bạn đến với Không gian Doanh nghiệp RAI²</div>
          <p className="text-ink-secondary">
            Bảng Tổng quan &amp; Két sắt Bảo mật chỉ hiển thị với Giám đốc / Quản trị viên. Bạn có thể dùng ngay các mục dành cho nhân viên ở thanh phía trên:
          </p>
          <ul className="list-disc pl-4 space-y-1 text-ink-secondary">
            <li><strong>Quyết định &amp; Tri thức</strong>: Xem các quyết định mới nhất của công ty và đề xuất quy trình hay.</li>
            <li><strong>Giao việc &amp; Quy trình</strong>: Theo dõi công việc được giao và bấm duyệt các thẻ cần xác nhận.</li>
            <li><strong>Zalo / Telegram Nhóm</strong>: Lấy mã OTP 6 số để kết nối tài khoản Zalo/Telegram của bạn với Trợ lý AI.</li>
          </ul>
        </div>
      )}
      {err && <div className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{err}</div>}

      {snap && (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-xs">
            <div className="rounded-xl border border-hairline/40 bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Nhân sự hoạt động</div>
              <div className="mt-1 text-lg font-bold text-ink">{snap.organization.activeEmployees}</div>
              <div className="text-[10px] text-ink-tertiary">Đã offboard: {snap.organization.offboardedEmployees}</div>
            </div>
            <div className="rounded-xl border border-hairline/40 bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Hiệu suất Đội ngũ AI</div>
              <div className="mt-1 text-lg font-bold text-emerald-600">{snap.productivity.completionRatePct}%</div>
              <div className="text-[10px] text-ink-tertiary">{snap.productivity.completedTasks}/{snap.productivity.totalTasks} việc · {snap.productivity.totalDagWorkflows} DAG</div>
            </div>
            <div className="rounded-xl border border-hairline/40 bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Tri thức Tích lũy</div>
              <div className="mt-1 text-lg font-bold text-ink">{snap.knowledge.approvedDecisions + snap.knowledge.approvedKnowledge}</div>
              <div className="text-[10px] text-ink-tertiary">Dùng lại {snap.knowledge.totalKnowledgeUsage} lần · {snap.knowledge.handoversCount} bàn giao</div>
            </div>
            <div className="rounded-xl border border-hairline/40 bg-card p-3">
              <div className="text-[11px] text-ink-tertiary">Bảo mật & Chi phí LLM</div>
              <div className="mt-1 text-lg font-bold text-ink">${snap.aiSpend.totalCostUsd.toFixed(4)}</div>
              <div className="text-[10px] text-ink-tertiary">DLP: {snap.security.dlpEventsCount} · Merkle: {snap.security.merkleIntegrityValid ? "Nguyên vẹn" : "Lỗi Hash"}</div>
            </div>
          </div>

          {snap.organization.zones.length > 0 && (
            <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs">
              <div className="mb-2 font-medium text-ink">Hiệu suất theo Phòng ban / Zone</div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {snap.organization.zones.map((z) => (
                  <div key={z.zone} className="flex items-center justify-between rounded-lg bg-inset px-2.5 py-1.5 text-[11px]">
                    <span><strong>{z.zone}</strong> ({z.employees} NV)</span>
                    <span className="text-ink-secondary">Việc: {z.completedTasks} xong / {z.openTasks} mở · Tri thức: {z.decisions + z.knowledge}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs">
            <div className="mb-1.5 font-medium text-ink">
              Chi phí &amp; Token LLM theo Model ({snap.aiSpend.totalInputTokens.toLocaleString("vi-VN")} in / {snap.aiSpend.totalOutputTokens.toLocaleString("vi-VN")} out)
            </div>
            {snap.aiSpend.byModel.length === 0 ? (
              <div className="text-[11px] text-ink-tertiary">Chưa phát sinh lượt chạy LLM tính phí trong sổ Merkle Audit.</div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {snap.aiSpend.byModel.map((m) => (
                  <div key={m.model} className="flex items-center justify-between rounded-lg bg-inset px-2.5 py-1.5 text-[11px]">
                    <span><code>{m.model}</code> ({m.turns} lượt)</span>
                    <strong>${m.costUsd.toFixed(4)}</strong>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 font-medium text-ink">
                <KeyRound size={14} /> Két sắt Mã hóa Riêng của Công ty (v{snap.security.dekKeyVersion})
              </div>
              <button type="button" disabled={busy} onClick={() => void handleRotateDek()} className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-3 py-1 font-medium text-amber-600 hover:bg-amber-500/25">
                <Lock size={12} /> Đổi Khóa Bảo mật Mới
              </button>
            </div>
            {Date.now() - snap.security.dekRotatedAt > 90 * 86_400_000 && (
              <div className="rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                Khuyến nghị bảo mật: Đã quá 90 ngày chưa đổi chìa khóa bảo mật. Hãy bấm "Đổi Khóa Bảo mật Mới".
              </div>
            )}
            <form onSubmit={(e) => void handleSealSecret(e)} className="flex flex-wrap gap-2">
              <input value={secretName} onChange={(e) => setSecretName(e.target.value)} placeholder="Tên Credential (VD: OPENAI_KEY)" className="w-44 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input type="password" value={secretValue} onChange={(e) => setSecretValue(e.target.value)} placeholder="Nhập mật khẩu / API Key cần giữ bí mật" className="flex-1 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <button type="submit" disabled={busy || !secretName.trim() || !secretValue.trim()} className="rounded-lg bg-accent px-3 py-1.5 font-medium text-white disabled:opacity-50">
                Mã hóa & Lưu
              </button>
            </form>
            <div className="text-[11px] text-ink-tertiary">
              <div className="flex flex-wrap items-center gap-1.5">
                <span>Đã mã hóa {snap.security.sealedSecretsCount} secrets:</span>
                {snap.security.sealedSecretNames.length === 0 ? (
                  <span>Chưa có</span>
                ) : (
                  snap.security.sealedSecretNames.map((n) => (
                    <span key={n} className="inline-flex items-center gap-1 rounded bg-inset px-1.5 py-0.5 text-ink">
                      <code>{n}</code>
                      <button type="button" onClick={() => void handleDeleteSecret(n)} className="text-danger hover:underline">×</button>
                    </span>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 text-xs">
            <div className="rounded-xl border border-hairline/40 bg-card p-2.5">
              <div className="text-ink-tertiary">Lượt yêu cầu AI</div>
              <div className="text-base font-semibold text-ink">{snap.telemetry?.totalRequests ?? 0}</div>
            </div>
            <div className="rounded-xl border border-hairline/40 bg-card p-2.5">
              <div className="text-ink-tertiary">Tốc độ phản hồi (Latency)</div>
              <div className="text-base font-semibold text-ink">{snap.telemetry?.avgLatencyMs ?? 0} ms</div>
            </div>
            <div className="rounded-xl border border-hairline/40 bg-card p-2.5">
              <div className="text-ink-tertiary">Tỉ lệ lỗi (Error Rate)</div>
              <div className="text-base font-semibold text-ink">{snap.telemetry?.errorRatePct ?? 0}%</div>
            </div>
            <div className="rounded-xl border border-hairline/40 bg-card p-2.5">
              <div className="text-ink-tertiary">Runtime Health</div>
              <div className="text-[11px] text-ink mt-0.5">
                Zalo: <strong>{snap.runtimeHealth?.zaloGateway ?? "idle"}</strong> · TG: <strong>{snap.runtimeHealth?.telegramBot ?? "idle"}</strong> · RAM: <strong>{snap.runtimeHealth?.ramUsedPct ?? 0}%</strong> · Disk trống: <strong>{snap.runtimeHealth?.diskFreeGb ?? 0}GB</strong>
              </div>
            </div>
          </div>

          {(snap.activityLog?.length ?? 0) > 0 && (
            <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-1.5">
              <div className="font-medium text-ink">Nhật ký Hoạt động Hệ thống (Tiếng Việt)</div>
              {snap.activityLog?.slice(0, 6).map((a, idx) => (
                <div key={idx} className="flex items-center justify-between gap-2 border-t border-hairline/30 pt-1 text-[11px]">
                  <span className="text-ink">{a.summaryVi}</span>
                  <span className="text-ink-tertiary shrink-0">{new Date(a.ts).toLocaleTimeString("vi-VN")}</span>
                </div>
              ))}
            </div>
          )}

          {(snap.recentTraces?.length ?? 0) > 0 && (
            <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-1.5">
              <div className="font-medium text-ink">Structured Execution Traces (20 lượt gần nhất)</div>
              {snap.recentTraces?.slice(0, 6).map((tr) => (
                <div key={tr.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline/30 pt-1 text-[11px]">
                  <span className="text-ink">
                    <strong>{tr.botId}</strong> · {tr.modelProvider} ({tr.reasoningEffort}) · {tr.stages.join(" → ")}
                  </span>
                  <span className="text-ink-tertiary">{tr.durationMs}ms · {tr.tokenCount} tok{tr.blockedReason ? ` · ⛔ ${tr.blockedReason}` : ""}</span>
                </div>
              ))}
            </div>
          )}

          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-2">
            <div className="font-medium text-ink">Cấu hình Reasoning Effort & Auto Failover theo Bot</div>
            <form onSubmit={(e) => void handleSaveBotPolicy(e)} className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input value={policyBotId} onChange={(e) => setPolicyBotId(e.target.value)} placeholder="ID Bot (VD: bot-cskh)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <select value={policyEffort} onChange={(e) => setPolicyEffort(e.target.value as "low" | "medium" | "high")} className="rounded-lg border border-hairline/40 bg-inset px-2 py-1.5 text-ink">
                <option value="low">Effort: Thấp (Nhanh/Rẻ)</option>
                <option value="medium">Effort: Trung bình</option>
                <option value="high">Effort: Cao (Chuyên sâu)</option>
              </select>
              <input value={policyFallbacks} onChange={(e) => setPolicyFallbacks(e.target.value)} placeholder="Fallback Engines (cách dấu phẩy)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <button type="submit" disabled={busy || !policyBotId.trim()} className="rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">Lưu chính sách Bot</button>
            </form>
          </div>

          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-2">
            <div className="font-medium text-ink">Kết nối Phần mềm Ngoài (Custom API Tool · DEK + Anti-SSRF)</div>
            <form onSubmit={(e) => void handleCreateTool(e)} className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input value={toolName} onChange={(e) => setToolName(e.target.value)} placeholder="Tên (VD: KiotViet Sync)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input value={toolUrl} onChange={(e) => setToolUrl(e.target.value)} placeholder="URL HTTPS (https://api...)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input type="password" value={toolKey} onChange={(e) => setToolKey(e.target.value)} placeholder="API Key (mã hóa DEK)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <button type="submit" disabled={busy || !toolName.trim() || !toolUrl.trim()} className="rounded-lg bg-accent px-3 py-1.5 font-medium text-white disabled:opacity-50">Thêm công cụ</button>
            </form>
            {tools.length > 0 && (
              <div className="space-y-1">
                {tools.map((t) => (
                  <div key={t.id} className="flex items-center justify-between gap-2 border-t border-hairline/30 pt-1 text-[11px]">
                    <span className="text-ink"><strong>{t.name}</strong> ({t.method}) · <code>{t.url}</code> · Key: {t.hasApiKey ? t.apiKeyMasked : "không"}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <button type="button" disabled={busy} onClick={() => void handleTestTool(t.id, t.name)} className="text-sky-600 hover:underline">Test</button>
                      <button type="button" disabled={busy} onClick={() => void handleDeleteTool(t.id)} className="text-rose-600 hover:underline">Xóa</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-2">
            <div className="flex items-center gap-1.5 font-medium text-ink">
              <ShieldCheck size={14} /> Tải Dữ liệu Công ty & Sao lưu An toàn
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => void handleExport("markdown")} className="inline-flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">
                <Download size={13} /> Tải Hồ sơ Văn bản (.md)
              </button>
              <button type="button" disabled={busy} onClick={() => void handleExport("json")} className="inline-flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">
                <Download size={13} /> Tải Dữ liệu Mở (.json)
              </button>
              <button type="button" disabled={busy} onClick={() => void handleExport("csv")} className="inline-flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">
                <Download size={13} /> Tải Bảng Excel (.csv)
              </button>
              <button type="button" disabled={busy} onClick={() => void handleExport("pdf")} className="inline-flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">
                <Download size={13} /> Tải Báo cáo (.pdf)
              </button>
              <button type="button" disabled={busy} onClick={() => void handleExport("sqlite")} className="inline-flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">
                <Download size={13} /> Tải Cơ sở dữ liệu (.sqlite)
              </button>
              <button type="button" disabled={busy} onClick={() => void handleExport("encrypted")} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 px-3 py-1.5 font-medium text-emerald-600 hover:bg-emerald-500/25">
                <Lock size={13} /> Tải File Sao lưu Mã hóa (.rai2enc.json)
              </button>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-hairline/40 bg-inset px-3 py-1.5 font-medium text-ink hover:bg-control">
                <ShieldCheck size={13} /> Kiểm tra File Sao lưu
                <input type="file" accept=".json" onChange={(e) => void handleVerifyBackupFile(e)} className="hidden" />
              </label>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
