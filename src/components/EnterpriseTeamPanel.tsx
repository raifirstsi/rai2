import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, BellRing, CheckCircle2, GitBranch, Play, Plus, RefreshCw, Users, XCircle } from "lucide-react";
import { cn } from "@/lib/cn";

type WorkStatus = "pending" | "in_progress" | "review_needed" | "approved" | "rejected" | "blocked" | "completed" | "cancelled";

interface WorkItem {
  id: string;
  title: string;
  description: string;
  zone: string;
  priority: "normal" | "high" | "urgent";
  assignedBotId: string;
  assignedBotName: string;
  leadBotId?: string;
  parentTaskId?: string;
  status: WorkStatus;
  progressPct: number;
  blockerReason?: string;
  deliverable?: string;
  reviewedBy?: string;
}

interface DagStep {
  id: string;
  title: string;
  kind: "agent_task" | "condition" | "human_approval" | "notify";
}

interface DagWorkflow {
  id: string;
  name: string;
  description: string;
  scopeZone: string;
  maxHops: number;
  budgetCapUsd: number;
  steps: DagStep[];
}

interface DagRun {
  id: string;
  workflowId: string;
  workflowName: string;
  status: "running" | "waiting_approval" | "completed" | "failed" | "budget_exceeded";
  currentStepId: string | null;
  hopCount: number;
  spentUsd: number;
  stepCheckpoints?: Record<string, { status: string }>;
}

interface EscalationCard {
  id: string;
  kind: string;
  title: string;
  summaryLines: string[];
  zone: string;
  status: "open" | "approved" | "reassigned" | "dismissed";
}

interface ReminderRule {
  id: string;
  title: string;
  schedule: string;
  targetZone: string;
  ianaTimezone?: string;
  workStartHour?: number;
  workEndHour?: number;
  ownerEmail?: string;
  lastTriggeredAt?: string | null;
  nextRunAt?: string | null;
}

interface TeamState {
  workItems: Record<string, WorkItem>;
  workflows: Record<string, DagWorkflow>;
  dagRuns: Record<string, DagRun>;
  escalations: Record<string, EscalationCard>;
  pendingApprovals?: Record<string, { id: string; kind: string; title: string; detail: string; requestedBy: string; status: string }>;
  delegationLinks?: Record<string, string[]>;
  botProfiles?: Record<string, { botId: string; botName: string; botMode: "predefined" | "open"; isSystemBot?: boolean }>;
  reminders: Record<string, ReminderRule>;
}

const STATUS_STYLE: Record<WorkStatus, { label: string; cls: string }> = {
  pending: { label: "Chờ nhận", cls: "bg-raised text-ink-secondary" },
  in_progress: { label: "Đang chạy", cls: "bg-sky-500/15 text-sky-600" },
  review_needed: { label: "Chờ duyệt", cls: "bg-amber-500/15 text-amber-600" },
  approved: { label: "Đã duyệt", cls: "bg-emerald-500/15 text-emerald-600" },
  rejected: { label: "Làm lại", cls: "bg-danger/15 text-danger" },
  blocked: { label: "Bị kẹt", cls: "bg-danger/15 text-danger" },
  completed: { label: "Hoàn tất", cls: "bg-emerald-500/15 text-emerald-600" },
  cancelled: { label: "Đã hủy", cls: "bg-raised text-ink-tertiary line-through" },
};

export function EnterpriseTeamPanel() {
  const [subTab, setSubTab] = useState<"tasks" | "dag" | "escalations" | "reminders">("tasks");
  const [team, setTeam] = useState<TeamState | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [taskTitle, setTaskTitle] = useState("");
  const [taskZone, setTaskZone] = useState("Zone 3");
  const [taskAssignee, setTaskAssignee] = useState("Trợ lý Sales");
  const [taskLead, setTaskLead] = useState("Trưởng nhóm Kinh doanh");
  const [taskPriority, setTaskPriority] = useState<"normal" | "high" | "urgent">("normal");
  const [taskDueHours, setTaskDueHours] = useState("24");
  const [taskDependsOnId, setTaskDependsOnId] = useState("");
  const [linkSourceBot, setLinkSourceBot] = useState("bot-lead");
  const [linkTargetsText, setLinkTargetsText] = useState("tro-ly-sales");
  const [profileBotId, setProfileBotId] = useState("tro-ly-sales");
  const [profileBotName, setProfileBotName] = useState("Trợ lý Sales");
  const [profileBotMode, setProfileBotMode] = useState<"predefined" | "open">("predefined");

  const [dagName, setDagName] = useState("");
  const [dagZone, setDagZone] = useState("Zone 3");

  const [remTitle, setRemTitle] = useState("");
  const [remZone, setRemZone] = useState("all");
  const [remTz, setRemTz] = useState("Asia/Ho_Chi_Minh");
  const [remStartHour, setRemStartHour] = useState(8);
  const [remEndHour, setRemEndHour] = useState(20);
  const [dagBuilderSteps, setDagBuilderSteps] = useState<Array<{ title: string; kind: "agent_task" | "human_approval" }>>([
    { title: "AI Tổng hợp & Soạn thảo", kind: "agent_task" },
    { title: "Cổng phê duyệt của Trưởng phòng / CEO", kind: "human_approval" },
  ]);
  const [digestMd, setDigestMd] = useState("");
  const [inspectedRunId, setInspectedRunId] = useState<string | null>(null);

  const loadTeam = useCallback(async () => {
    try {
      const resp = await fetch("/api/enterprise/team");
      const data = (await resp.json()) as { team?: TeamState; error?: string };
      if (!resp.ok || !data.team) {
        setErr(data.error || "Không thể tải trạng thái Giao việc & Quy trình.");
        return;
      }
      setTeam(data.team);
    } catch {
      setErr("Lỗi kết nối máy chủ.");
    }
  }, []);

  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskTitle.trim()) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: taskTitle,
          zone: taskZone,
          assignedBotId: taskAssignee.toLowerCase().replace(/\s+/g, "-"),
          assignedBotName: taskAssignee,
          leadBotId: taskLead,
          priority: taskPriority,
          ...(taskDependsOnId ? { dependsOnTaskIds: [taskDependsOnId] } : {}),
          dueAt: Number(taskDueHours) > 0 ? Date.now() + Number(taskDueHours) * 3_600_000 : undefined,
        }),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể giao việc.");
        return;
      }
      if (data.team) setTeam(data.team);
      setTaskTitle("");
      setTaskDependsOnId("");
      setMsg("Đã giao việc cho Đội ngũ AI & đồng bộ lên Cross-Bot Awareness Bus.");
    } finally {
      setBusy(false);
    }
  };

  const handleDelegateSub = async (parentId: string, zone: string, assignedBotName: string) => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentTaskId: parentId,
          subtasks: [{ title: `Bước triển khai con (${zone})`, assignedBotId: assignedBotName.toLowerCase().replace(/\s+/g, "-"), assignedBotName }],
        }),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể phân rã việc con.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg("Đã phân rã thêm việc con cho Thành viên AI.");
    } finally {
      setBusy(false);
    }
  };

  const handleTaskAction = async (
    taskId: string,
    payload: { action?: "progress" | "approved" | "rejected"; status?: WorkStatus; progressPct?: number; deliverable?: string; blockerReason?: string; notes?: string },
  ) => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/tasks/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId, ...payload }),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể cập nhật công việc.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg("Đã cập nhật trạng thái công việc.");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateDag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dagName.trim()) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: dagName,
          scopeZone: dagZone,
          steps: dagBuilderSteps.map((s, idx) => ({ id: `step-${idx + 1}`, title: s.title, kind: s.kind })),
          publish: true,
        }),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể tạo quy trình mới.");
        return;
      }
      if (data.team) setTeam(data.team);
      setDagName("");
      setMsg("Đã lưu và phát hành quy trình vào Thư viện Công ty.");
    } finally {
      setBusy(false);
    }
  };

  const handleRunDag = async (opts: { workflowId?: string; runId?: string; action?: "continue" | "approve" | "reject" }) => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/workflows/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(opts),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể chạy quy trình.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg("Đã cập nhật tiến trình quy trình.");
    } finally {
      setBusy(false);
    }
  };

  const handleResolveEsc = async (id: string, decision: "approved" | "reassigned" | "dismissed") => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/escalations/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, decision }),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể xử lý cảnh báo.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg(`Đã xử lý thẻ cảnh báo (${decision}).`);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remTitle.trim()) return;
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: remTitle,
          schedule: "daily_1700",
          targetZone: remZone,
          targetChannel: "dashboard",
          ianaTimezone: remTz,
          workStartHour: remStartHour,
          workEndHour: remEndHour,
        }),
      });
      const data = (await resp.json()) as { success?: boolean; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể tạo nhắc việc.");
        return;
      }
      if (data.team) setTeam(data.team);
      setRemTitle("");
      setMsg("Đã tạo lịch nhắc việc & báo cáo định kỳ.");
    } finally {
      setBusy(false);
    }
  };

  const handleSweep = async () => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/sweep", { method: "POST" });
      const data = (await resp.json()) as { success?: boolean; sweep?: { digestMarkdown: string }; team?: TeamState; error?: string };
      if (!resp.ok || !data.success) {
        setErr(data.error || "Không thể quét nhắc việc.");
        return;
      }
      if (data.team) setTeam(data.team);
      if (data.sweep?.digestMarkdown) setDigestMd(data.sweep.digestMarkdown);
      setMsg("Đã quét toàn bộ đầu việc quá hạn / bị kẹt & tổng hợp báo cáo.");
    } finally {
      setBusy(false);
    }
  };

  const tasks = Object.values(team?.workItems ?? {});
  const workflows = Object.values(team?.workflows ?? {});
  const runs = Object.values(team?.dagRuns ?? {});
  const escalations = Object.values(team?.escalations ?? {}).sort((a) => (a.status === "open" ? -1 : 1));
  const openEscCount = escalations.filter((e) => e.status === "open").length;
  const reminders = Object.values(team?.reminders ?? {});

  const handleSaveDelegationLinks = async () => {
    const targets = linkTargetsText.split(",").map((s) => s.trim()).filter(Boolean);
    if (!linkSourceBot.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/delegation-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceBotId: linkSourceBot.trim(), targetBotIds: targets }),
      });
      const data = (await resp.json()) as { team?: TeamState; error?: string };
      if (!resp.ok) {
        setErr(data.error || "Không thể lưu ma trận giao việc.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg(`Đã cập nhật quyền giao việc: ${linkSourceBot} → ${targets.join(", ") || "(không)"}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBotProfile = async () => {
    if (!profileBotId.trim() || !profileBotName.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/bot-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: profileBotId.trim(), botName: profileBotName.trim(), botMode: profileBotMode }),
      });
      const data = (await resp.json()) as { team?: TeamState; error?: string };
      if (!resp.ok) {
        setErr(data.error === "system_bot_readonly" ? "System Bot ở chế độ chỉ đọc, không thể mở khóa." : data.error || "Không thể lưu cấu hình Bot.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg(`Đã lưu chế độ Bot ${profileBotName} (${profileBotMode}).`);
    } finally {
      setBusy(false);
    }
  };

  const handleSteerOrCancel = async (taskId: string, action: "steer" | "cancel", note = "") => {
    setBusy(true);
    setErr(null);
    try {
      const resp = await fetch("/api/enterprise/team/tasks/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId, action, note }),
      });
      const data = (await resp.json()) as { team?: TeamState; error?: string };
      if (!resp.ok) {
        setErr(data.error || "Không thể cập nhật tác vụ.");
        return;
      }
      if (data.team) setTeam(data.team);
      setMsg(action === "cancel" ? "Đã hủy tác vụ con." : "Đã điều hướng lại tác vụ.");
    } finally {
      setBusy(false);
    }
  };

  const handleResolvePendingApproval = async (approvalId: string, decision: "approved" | "rejected") => {
    setBusy(true);
    try {
      const resp = await fetch("/api/enterprise/team/approvals/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId, decision }),
      });
      const data = (await resp.json()) as { error?: string };
      if (!resp.ok) {
        setErr(data.error || "Không thể xử lý yêu cầu duyệt.");
        return;
      }
      setMsg(decision === "approved" ? "Đã phê duyệt yêu cầu." : "Đã từ chối yêu cầu.");
      await loadTeam();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {[
          { id: "tasks", label: `Đội ngũ & Bảng việc (${tasks.length})`, icon: Users },
          { id: "dag", label: `Quy trình Tự động (${workflows.length})`, icon: GitBranch },
          { id: "escalations", label: `Việc cần bạn duyệt${openEscCount > 0 ? ` (${openEscCount})` : ""}`, icon: AlertTriangle },
          { id: "reminders", label: `Nhắc việc & Báo cáo (${reminders.length})`, icon: BellRing },
        ].map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSubTab(item.id as "tasks" | "dag" | "escalations" | "reminders")}
              className={cn(
                "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                subTab === item.id ? "bg-accent text-white" : "bg-raised text-ink-secondary hover:text-ink",
              )}
            >
              <Icon size={13} />
              {item.label}
            </button>
          );
        })}
        <button type="button" disabled={busy} onClick={() => void loadTeam()} className="ml-auto inline-flex items-center gap-1 rounded-lg bg-raised px-2.5 py-1.5 text-xs text-ink-secondary hover:text-ink">
          <RefreshCw size={12} /> Làm mới
        </button>
      </div>

      {msg && <div className="rounded-lg bg-emerald-500/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-400">{msg}</div>}
      
      {Object.values(team?.pendingApprovals ?? {}).some((a) => a.status === "pending") && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-xs space-y-2">
          <div className="font-semibold text-ink">Yêu cầu Chờ sếp duyệt</div>
          {Object.values(team?.pendingApprovals ?? {})
            .filter((a) => a.status === "pending")
            .map((a) => (
              <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card p-2.5 border border-hairline/40">
                <div className="min-w-0">
                  <div className="font-medium text-ink">{a.title}</div>
                  <div className="text-[11px] text-ink-secondary truncate">{a.detail}</div>
                </div>
                <div className="flex gap-1.5 shrink-0">
                  <button type="button" disabled={busy} onClick={() => void handleResolvePendingApproval(a.id, "approved")} className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] text-white">Duyệt</button>
                  <button type="button" disabled={busy} onClick={() => void handleResolvePendingApproval(a.id, "rejected")} className="rounded bg-rose-600 px-2.5 py-1 text-[11px] text-white">Từ chối</button>
                </div>
              </div>
            ))}
        </div>
      )}

      {err && <div className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{err}</div>}

      {subTab === "tasks" && (
        <div className="space-y-4">
          <form onSubmit={(e) => void handleCreateTask(e)} className="space-y-2 rounded-xl border border-hairline/40 bg-card p-3 text-xs">
            <div className="font-medium text-ink">Giao việc cho Đội ngũ AI (Trưởng nhóm → Thành viên)</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} placeholder="Tên đầu việc..." className="sm:col-span-2 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input value={taskAssignee} onChange={(e) => setTaskAssignee(e.target.value)} placeholder="AI Thực hiện" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input value={taskZone} onChange={(e) => setTaskZone(e.target.value)} placeholder="Phòng ban (VD: Kinh doanh)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <input value={taskLead} onChange={(e) => setTaskLead(e.target.value)} placeholder="Trưởng nhóm AI duyệt bài" className="w-52 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1 text-ink" />
                <select value={taskPriority} onChange={(e) => setTaskPriority(e.target.value as "normal" | "high" | "urgent")} className="rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-ink">
                  <option value="normal">Ưu tiên: Thường</option>
                  <option value="high">Ưu tiên: Cao</option>
                  <option value="urgent">Ưu tiên: Khẩn</option>
                </select>
                <input type="number" min={1} max={720} value={taskDueHours} onChange={(e) => setTaskDueHours(e.target.value)} className="w-24 rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-ink" title="Hạn chót (giờ)" />
                <select value={taskDependsOnId} onChange={(e) => setTaskDependsOnId(e.target.value)} className="max-w-[200px] rounded-lg border border-hairline/40 bg-inset px-2 py-1 text-ink" title="Phụ thuộc vào việc trước">
                  <option value="">Không phụ thuộc việc trước</option>
                  {tasks.filter((t) => t.status !== "completed" && t.status !== "approved").map((t) => (
                    <option key={t.id} value={t.id}>Chờ: {t.title.slice(0, 32)}</option>
                  ))}
                </select>
              </div>
              <button type="submit" disabled={busy || !taskTitle.trim()} className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 font-medium text-white hover:brightness-110 disabled:opacity-50">
                <Plus size={13} /> Giao việc
              </button>
            </div>
          </form>

          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-2.5">
            <div className="font-medium text-ink">Ma trận Giao việc Có hướng & Chế độ Bot (Controlled Delegation)</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <input value={linkSourceBot} onChange={(e) => setLinkSourceBot(e.target.value)} placeholder="Bot nguồn (VD: bot-lead)" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input value={linkTargetsText} onChange={(e) => setLinkTargetsText(e.target.value)} placeholder="Bot được nhận (cách nhau dấu phẩy)" className="sm:col-span-2 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <button type="button" disabled={busy} onClick={() => void handleSaveDelegationLinks()} className="rounded-lg bg-accent px-3 py-1.5 font-medium text-white">Lưu liên kết giao việc</button>
            </div>
            {Object.entries(team?.delegationLinks ?? {}).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(team?.delegationLinks ?? {}).map(([src, tgts]) => (
                  <span key={src} className="rounded bg-raised px-2 py-0.5 text-[11px] text-ink-secondary">
                    <strong className="text-ink">{src}</strong> → {tgts.join(", ") || "(không)"}
                  </span>
                ))}
              </div>
            )}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4 pt-1 border-t border-hairline/30">
              <input value={profileBotId} onChange={(e) => setProfileBotId(e.target.value)} placeholder="ID Bot" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <input value={profileBotName} onChange={(e) => setProfileBotName(e.target.value)} placeholder="Tên Bot" className="rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
              <select value={profileBotMode} onChange={(e) => setProfileBotMode(e.target.value as "predefined" | "open")} className="rounded-lg border border-hairline/40 bg-inset px-2 py-1.5 text-ink">
                <option value="predefined">Predefined (Chuẩn Công ty)</option>
                <option value="open">Open (Linh hoạt)</option>
              </select>
              <button type="button" disabled={busy} onClick={() => void handleSaveBotProfile()} className="rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-inset">Lưu chế độ Bot</button>
            </div>
            {Object.values(team?.botProfiles ?? {}).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Object.values(team?.botProfiles ?? {}).map((bp) => (
                  <span key={bp.botId} className="rounded bg-raised px-2 py-0.5 text-[11px] text-ink-secondary">
                    {bp.botName} ({bp.botMode}){bp.isSystemBot ? " 🔒 System" : ""}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2">
            {tasks.map((t) => {
              const badge = STATUS_STYLE[t.status];
              return (
                <div key={t.id} className={cn("rounded-xl border border-hairline/40 bg-card p-3 text-xs", t.parentTaskId && "ml-6 border-l-2 border-l-accent/60")}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-ink">{t.parentTaskId ? "↳ " : ""}{t.title}</span>
                    <div className="flex items-center gap-1.5">
                      {t.blockerReason?.startsWith("waiting_dependencies:") && (
                        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-600">Đang chờ việc trước</span>
                      )}
                      <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", badge.cls)}>{badge.label} ({t.progressPct}%)</span>
                    </div>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-tertiary">
                    <span>Zone: <strong>{t.zone}</strong> · Thực hiện: {t.assignedBotName}{t.leadBotId ? ` · Duyệt: ${t.leadBotId}` : ""}{t.reviewedBy ? ` · Đã duyệt: ${t.reviewedBy}` : ""}{t.blockerReason ? ` · Kẹt: ${t.blockerReason}` : ""}</span>
                    <div className="flex gap-1.5">
                      {t.status === "in_progress" && (
                        <>
                          <button type="button" disabled={busy} onClick={() => void handleTaskAction(t.id, { status: "review_needed", progressPct: 95, deliverable: "Hoàn tất theo SOP" })} className="rounded-md bg-amber-500/15 px-2 py-0.5 font-medium text-amber-600">
                            Nộp duyệt
                          </button>
                          <button type="button" disabled={busy} onClick={() => void handleDelegateSub(t.id, t.zone, t.assignedBotName)} className="rounded-md bg-sky-500/15 px-2 py-0.5 font-medium text-sky-600">
                            + Việc con
                          </button>
                          <button type="button" disabled={busy} onClick={() => void handleTaskAction(t.id, { status: "blocked", blockerReason: "Cần Trưởng phòng hỗ trợ tháo gỡ" })} className="rounded-md bg-danger/15 px-2 py-0.5 font-medium text-danger">
                            Báo kẹt
                          </button>
                        </>
                      )}
                      {t.parentTaskId && (t.status === "pending" || t.status === "in_progress" || t.status === "blocked") && (
                        <button type="button" disabled={busy} onClick={() => void handleSteerOrCancel(t.id, "cancel", "Hủy từ bảng điều phối")} className="rounded-md bg-raised px-2 py-0.5 font-medium text-ink-secondary hover:text-danger">
                          Hủy
                        </button>
                      )}
                      {t.status === "review_needed" && (
                        <>
                          <button type="button" disabled={busy} onClick={() => void handleTaskAction(t.id, { action: "approved", notes: "Đạt chuẩn" })} className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-600">
                            <CheckCircle2 size={12} /> Duyệt
                          </button>
                          <button type="button" disabled={busy} onClick={() => void handleTaskAction(t.id, { action: "rejected", notes: "Cần bổ sung số liệu" })} className="inline-flex items-center gap-1 rounded-md bg-danger/15 px-2 py-0.5 font-medium text-danger">
                            <XCircle size={12} /> Làm lại
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {subTab === "dag" && (
        <div className="space-y-4">
          <div className="rounded-xl border border-hairline/40 bg-card p-3 text-xs space-y-2">
            <div className="font-medium text-ink">Visual Workflow Builder (Thiết kế Quy trình Trực quan)</div>
            <div className="flex flex-wrap items-center gap-1.5">
              {dagBuilderSteps.map((st, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <span className={cn("rounded-lg border px-2.5 py-1 font-medium", st.kind === "human_approval" ? "border-amber-500/40 bg-amber-500/10 text-amber-600" : "border-sky-500/40 bg-sky-500/10 text-sky-600")}>
                    {st.kind === "human_approval" ? "[Sếp duyệt] " : "[AI] "}{st.title}
                  </span>
                  {idx < dagBuilderSteps.length - 1 && <span className="text-ink-tertiary">→</span>}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setDagBuilderSteps((p) => [...p, { title: `Bước AI #${p.length + 1}`, kind: "agent_task" }])} className="rounded-lg bg-sky-500/15 px-2.5 py-1 text-sky-600">+ Thêm bước AI</button>
              {dagBuilderSteps.length > 1 && (
                <button type="button" onClick={() => setDagBuilderSteps((p) => p.slice(0, -1))} className="rounded-lg bg-raised px-2.5 py-1 text-ink-secondary hover:text-danger">− Bỏ bước cuối</button>
              )}
              <button type="button" onClick={() => setDagBuilderSteps((p) => [...p, { title: "Chờ sếp duyệt", kind: "human_approval" }])} className="rounded-lg bg-amber-500/15 px-2.5 py-1 text-amber-600">+ Thêm bước Chờ sếp duyệt</button>
            </div>
          </div>

          <form onSubmit={(e) => void handleCreateDag(e)} className="flex flex-wrap gap-2 rounded-xl border border-hairline/40 bg-card p-3 text-xs">
            <input value={dagName} onChange={(e) => setDagName(e.target.value)} placeholder="Tên quy trình tự động (VD: Chốt đơn & Duyệt chi)..." className="flex-1 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
            <input value={dagZone} onChange={(e) => setDagZone(e.target.value)} placeholder="Zone" className="w-28 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
            <button type="submit" disabled={busy || !dagName.trim()} className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 font-medium text-white disabled:opacity-50">
              <Plus size={13} /> Lưu Quy trình
            </button>
          </form>

          <div className="space-y-2">
            {workflows.map((wf) => (
              <div key={wf.id} className="flex items-center justify-between rounded-xl border border-hairline/40 bg-card p-3 text-xs">
                <div>
                  <div className="font-semibold text-ink">{wf.name} ({wf.scopeZone})</div>
                  <div className="text-[11px] text-ink-tertiary">{wf.steps.map((s) => s.title).join(" → ")} · Giới hạn vòng lặp: {wf.maxHops} bước · Ngân sách tối đa: ${wf.budgetCapUsd}</div>
                </div>
                <button type="button" disabled={busy} onClick={() => void handleRunDag({ workflowId: wf.id })} className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-600 hover:bg-emerald-500/25">
                  <Play size={12} /> Chạy Quy trình
                </button>
              </div>
            ))}
          </div>

          {runs.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-medium text-ink">Tiến độ Quy trình đang chạy</div>
              {runs.map((r) => (
                <div key={r.id} className="flex items-center justify-between rounded-xl border border-hairline/40 bg-inset p-2.5 text-xs">
                  <span><strong>{r.workflowName}</strong> · Trạng thái: <code>{r.status}</code> · Bước đã chạy: {r.hopCount} · Hoàn thành: {Object.values(r.stepCheckpoints ?? {}).filter((c) => c.status === "completed").length}/{Object.keys(r.stepCheckpoints ?? {}).length}</span>
                  {r.status === "waiting_approval" && (
                    <div className="flex gap-1.5">
                      <button type="button" disabled={busy} onClick={() => void handleRunDag({ runId: r.id, action: "approve" })} className="rounded-md bg-emerald-500/15 px-2 py-0.5 text-emerald-600">Duyệt chạy tiếp</button>
                      <button type="button" disabled={busy} onClick={() => void handleRunDag({ runId: r.id, action: "reject" })} className="rounded-md bg-danger/15 px-2 py-0.5 text-danger">Dừng</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {inspectedRunId && team?.dagRuns?.[inspectedRunId] && (
            <div className="rounded-xl border border-accent/40 bg-card p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between font-semibold text-ink">
                <span>Run Inspector · {team.dagRuns[inspectedRunId].workflowName} ({inspectedRunId})</span>
                <button type="button" onClick={() => setInspectedRunId(null)} className="text-ink-tertiary hover:text-ink">Đóng</button>
              </div>
              <div className="text-ink-secondary">Trạng thái: <strong>{team.dagRuns[inspectedRunId].status}</strong> · Bước hiện tại: <code>{team.dagRuns[inspectedRunId].currentStepId ?? "done"}</code> · Chi phí: ${team.dagRuns[inspectedRunId].spentUsd.toFixed(4)}</div>
              <div className="grid gap-1 pt-1 sm:grid-cols-2">
                {Object.entries(team.dagRuns[inspectedRunId].stepCheckpoints ?? {}).map(([stepId, cp]) => (
                  <div key={stepId} className="rounded-lg border border-hairline/30 bg-inset px-2 py-1 text-[11px]">
                    <code>{stepId}</code> → <strong>{cp.status}</strong>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {subTab === "escalations" && (
        <div className="space-y-2">
          {escalations.length === 0 ? (
            <p className="text-xs text-ink-secondary">Không có cảnh báo nào cần con người xử lý.</p>
          ) : (
            escalations.map((e) => (
              <div key={e.id} className="rounded-xl border border-hairline/40 bg-card p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-ink">{e.title}</span>
                  <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", e.status === "open" ? "bg-danger/15 text-danger" : "bg-raised text-ink-tertiary")}>{e.status}</span>
                </div>
                <ul className="mt-1 list-disc pl-4 text-ink-secondary">
                  {e.summaryLines.map((line, i) => <li key={i}>{line}</li>)}
                </ul>
                {e.status === "open" && (
                  <div className="mt-2 flex gap-2">
                    <button type="button" disabled={busy} onClick={() => void handleResolveEsc(e.id, "approved")} className="rounded-md bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-600">Duyệt</button>
                    <button type="button" disabled={busy} onClick={() => void handleResolveEsc(e.id, "reassigned")} className="rounded-md bg-amber-500/15 px-2.5 py-1 font-medium text-amber-600">Giao lại</button>
                    <button type="button" disabled={busy} onClick={() => void handleResolveEsc(e.id, "dismissed")} className="rounded-md bg-raised px-2.5 py-1 text-ink-secondary">Đóng</button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {subTab === "reminders" && (
        <div className="space-y-4">
          <form onSubmit={(e) => void handleCreateReminder(e)} className="flex flex-wrap gap-2 rounded-xl border border-hairline/40 bg-card p-3 text-xs">
            <input value={remTitle} onChange={(e) => setRemTitle(e.target.value)} placeholder="Nội dung nhắc việc / báo cáo định kỳ..." className="flex-1 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
            <input value={remZone} onChange={(e) => setRemZone(e.target.value)} placeholder="Zone" className="w-24 rounded-lg border border-hairline/40 bg-inset px-2.5 py-1.5 text-ink" />
            <select value={remTz} onChange={(e) => setRemTz(e.target.value)} className="rounded-lg border border-hairline/40 bg-inset px-2 py-1.5 text-ink">
              <option value="Asia/Ho_Chi_Minh">Asia/Ho_Chi_Minh (VN)</option>
              <option value="America/New_York">America/New_York (US)</option>
              <option value="Europe/London">Europe/London (UK)</option>
              <option value="Asia/Tokyo">Asia/Tokyo (JP)</option>
            </select>
            <input type="number" min={0} max={23} value={remStartHour} onChange={(e) => setRemStartHour(Number(e.target.value))} className="w-16 rounded-lg border border-hairline/40 bg-inset px-2 py-1.5 text-ink" title="Giờ bắt đầu" />
            <input type="number" min={1} max={24} value={remEndHour} onChange={(e) => setRemEndHour(Number(e.target.value))} className="w-16 rounded-lg border border-hairline/40 bg-inset px-2 py-1.5 text-ink" title="Giờ kết thúc" />
            <button type="submit" disabled={busy || !remTitle.trim()} className="rounded-lg bg-accent px-3 py-1.5 font-medium text-white disabled:opacity-50">Tạo lịch</button>
            <button type="button" disabled={busy} onClick={() => void handleSweep()} className="inline-flex items-center gap-1 rounded-lg bg-raised px-3 py-1.5 font-medium text-ink hover:bg-control">
              <RefreshCw size={12} /> Quét & Tổng hợp
            </button>
          </form>
          {digestMd && (
            <pre className="whitespace-pre-wrap rounded-xl border border-hairline/40 bg-inset p-3 font-mono text-[11px] text-ink-secondary">{digestMd}</pre>
          )}
          <div className="space-y-1.5">
            {reminders.map((r) => (
              <div key={r.id} className="rounded-lg border border-hairline/40 bg-card px-3 py-2 text-xs text-ink-secondary">
                <strong className="text-ink">{r.title}</strong> · Phụ trách: <strong>{r.ownerEmail ?? r.targetZone}</strong> · Lịch: <code>{r.schedule}</code> · Giờ làm việc: {r.workStartHour ?? 8}:00–{r.workEndHour ?? 20}:00 ({r.ianaTimezone ?? "Asia/Ho_Chi_Minh"}) · Last run: {r.lastTriggeredAt ? new Date(r.lastTriggeredAt).toLocaleString("vi-VN") : "Chưa chạy"} · Next run: {r.nextRunAt ? new Date(r.nextRunAt).toLocaleString("vi-VN") : "Theo chu kỳ"}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
