import { getEnterpriseMemoryIndex } from "./enterprise-memory-index.js";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getWorkspaceAuditLedger } from "./agent/merkle-audit.ts";
import { getEnterpriseBrainStore, matchesZone } from "./enterprise-brain.ts";
import { scanAndRedactText } from "./enterprise-dlp.ts";
import { getEnterpriseGovernanceStore } from "./enterprise-governance.ts";

export type WorkItemStatus =
  | "pending"
  | "in_progress"
  | "review_needed"
  | "approved"
  | "rejected"
  | "blocked"
  | "completed"
  | "cancelled";

export type WorkPriority = "normal" | "high" | "urgent";

export interface TeamWorkItem {
  id: string;
  title: string;
  description: string;
  zone: string;
  priority: WorkPriority;
  assignedBotId: string;
  assignedBotName: string;
  leadBotId?: string;
  parentTaskId?: string;
  dependsOnTaskIds?: string[];
  maxConcurrentPerBot?: number;
  spawnDepth?: number;
  hopDepth: number;
  status: WorkItemStatus;
  progressPct: number;
  blockerReason?: string;
  deliverable?: string;
  reviewedBy?: string;
  reviewNotes?: string;
  dueAt?: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export type DagStepKind = "agent_task" | "condition" | "human_approval" | "notify";

export interface DagWorkflowStep {
  id: string;
  title: string;
  kind: DagStepKind;
  assigneeBotId?: string;
  zone?: string;
  nextOnPass?: string;
  nextOnFail?: string;
}

export interface DagWorkflowPackage {
  id: string;
  name: string;
  description: string;
  scopeZone: string;
  trigger: "manual" | "schedule" | "event";
  maxHops: number;
  budgetCapUsd: number;
  steps: DagWorkflowStep[];
  status: "draft" | "published";
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface DagStepCheckpoint {
  status: "pending" | "completed" | "waiting_approval" | "failed";
  output?: string;
  actor?: string;
  completedAt?: number;
}

export type DagAgentStepRunner = (input: {
  botId: string;
  workflowId: string;
  workflowName: string;
  stepId: string;
  stepTitle: string;
  zone: string;
  previousOutputs: Array<{ stepId: string; output: string }>;
  actor: string;
}) => Promise<{ output: string; costUsd?: number } | null>;

export interface DagRunInstance {
  id: string;
  workflowId: string;
  workflowName: string;
  scopeZone: string;
  status: "running" | "waiting_approval" | "completed" | "failed" | "budget_exceeded";
  currentStepId: string | null;
  stepCheckpoints: Record<string, DagStepCheckpoint>;
  hopCount: number;
  spentUsd: number;
  startedBy: string;
  startedAt: number;
  updatedAt: number;
}

export type EscalationKind =
  | "approval_needed"
  | "blocker"
  | "margin_alert"
  | "deadline_overdue"
  | "loop_guard";

export interface ActionableEscalationCard {
  id: string;
  kind: EscalationKind;
  title: string;
  summaryLines: string[];
  zone: string;
  relatedTaskId?: string;
  relatedRunId?: string;
  assignedToEmail?: string;
  status: "open" | "approved" | "reassigned" | "dismissed";
  createdBy: string;
  createdAt: number;
  resolvedBy?: string;
  resolvedAt?: number;
  resolutionNote?: string;
}

export interface ProactiveReminderRule {
  id: string;
  title: string;
  schedule: "hourly" | "daily_0900" | "daily_1700" | "weekly_mon";
  targetZone: string;
  targetChannel: "dashboard" | "group_chat";
  ianaTimezone?: string;
  workStartHour?: number;
  workEndHour?: number;
  ownerEmail?: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  lastTriggeredAt?: number;
}

export function isWithinWorkingHours(rule: Pick<ProactiveReminderRule, "ianaTimezone" | "workStartHour" | "workEndHour">, now = new Date()): boolean {
  const tz = rule.ianaTimezone?.trim() || "Asia/Ho_Chi_Minh";
  const start = rule.workStartHour ?? 8;
  const end = rule.workEndHour ?? 20;
  let hour = now.getHours();
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hour12: false }).formatToParts(now);
    const hPart = parts.find((p) => p.type === "hour")?.value;
    if (hPart !== undefined) hour = Number.parseInt(hPart, 10) % 24;
  } catch {}
  if (start <= end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export interface EnterpriseBotProfile {
  botId: string;
  botName: string;
  botMode: "predefined" | "open";
  isSystemBot: boolean;
  updatedAt: number;
}

export interface EnterprisePendingApproval {
  id: string;
  kind: "skill_edit" | "pending_message" | "margin_override";
  title: string;
  detail: string;
  requestedBy: string;
  targetRef?: string;
  status: "pending" | "approved" | "rejected";
  createdAt: number;
  resolvedBy?: string;
  resolvedAt?: number;
}

export interface EnterpriseTeamState {
  workItems: Record<string, TeamWorkItem>;
  workflows: Record<string, DagWorkflowPackage>;
  dagRuns: Record<string, DagRunInstance>;
  escalations: Record<string, ActionableEscalationCard>;
  reminders: Record<string, ProactiveReminderRule>;
  delegationLinks?: Record<string, string[]>;
  botProfiles?: Record<string, EnterpriseBotProfile>;
  pendingApprovals?: Record<string, EnterprisePendingApproval>;
  updatedAt: number;
}

const MAX_TASK_DELEGATION_HOPS = 6;
const DEFAULT_DAG_MAX_HOPS = 12;

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function scrubTeamText(raw: string, actor: string): string {
  const text = raw.trim();
  if (!text) return "";
  try {
    const gov = getEnterpriseGovernanceStore().getState();
    return scanAndRedactText(text, {
      dlpEnabled: gov.constitution.dlpEnabled,
      censorshipEnabled: gov.constitution.censorshipEnabled,
      forbiddenTopics: gov.constitution.forbiddenTopics,
      blockOnForbiddenTopic: false,
      auditActor: actor,
      auditAction: "enterprise.team_dlp_scrub",
    }).sanitizedText;
  } catch {
    return text;
  }
}

export class EnterpriseTeamOrchestrator {
  private readonly filePath: string;
  private state: EnterpriseTeamState;

  constructor(dataDir?: string) {
    const baseDir =
      dataDir ||
      process.env.RAI2_DATA_DIR ||
      process.env.OMB_DATA_DIR ||
      process.env.DATA_DIR ||
      "/tmp";
    this.filePath = join(baseDir, "enterprise-team.json");
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): EnterpriseTeamState {
    if (existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<EnterpriseTeamState>;
        return {
          workItems: parsed.workItems ?? {},
          workflows: parsed.workflows ?? {},
          dagRuns: parsed.dagRuns ?? {},
          escalations: parsed.escalations ?? {},
          reminders: parsed.reminders ?? {},
          delegationLinks: parsed.delegationLinks ?? {},
          botProfiles: parsed.botProfiles ?? {},
          pendingApprovals: parsed.pendingApprovals ?? {},
          updatedAt: parsed.updatedAt ?? Date.now(),
        };
      } catch {
        // Fallback to clean state
      }
    }
    return {
      workItems: {},
      workflows: {},
      dagRuns: {},
      escalations: {},
      reminders: {},
      delegationLinks: {},
      botProfiles: {},
      pendingApprovals: {},
      updatedAt: Date.now(),
    };
  }

  private saveToDisk(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  public getState(): EnterpriseTeamState {
    return structuredClone(this.state);
  }

  public getScopedState(opts: {
    isAdmin: boolean;
    employeeZone?: string;
    employeeEmail?: string;
  }): EnterpriseTeamState {
    if (opts.isAdmin) return this.getState();
    const zone = opts.employeeZone?.trim();
    const email = opts.employeeEmail?.trim().toLowerCase();
    const filterMap = <T extends { zone?: string; scopeZone?: string; targetZone?: string; createdBy?: string }>(
      rec: Record<string, T>,
    ): Record<string, T> => {
      const out: Record<string, T> = {};
      for (const [k, v] of Object.entries(rec)) {
        const z = v.zone ?? v.scopeZone ?? v.targetZone ?? "all";
        const isOwner = Boolean(email && v.createdBy?.toLowerCase() === email);
        if (isOwner || matchesZone(z, zone)) {
          out[k] = structuredClone(v);
        }
      }
      return out;
    };
    return {
      workItems: filterMap(this.state.workItems),
      workflows: filterMap(this.state.workflows),
      dagRuns: filterMap(this.state.dagRuns),
      escalations: filterMap(this.state.escalations),
      reminders: filterMap(this.state.reminders),
      updatedAt: this.state.updatedAt,
    };
  }

  // ── 1. Cross-Bot Work Graph & Hierarchical Team Delegation ──


  public setDelegationLinks(sourceBotId: string, targetBotIds: string[], actor = "admin"): string[] {
    const src = sourceBotId.trim();
    const cleanTargets = [...new Set(targetBotIds.map((t) => t.trim()).filter(Boolean))];
    this.state.delegationLinks = this.state.delegationLinks ?? {};
    this.state.delegationLinks[src] = cleanTargets;
    this.state.updatedAt = Date.now();
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.delegation_links_updated", {
      sourceBotId: src,
      targetBotIds: cleanTargets,
    });
    return cleanTargets;
  }

  public upsertBotProfile(
    input: { botId: string; botName: string; botMode?: "predefined" | "open"; isSystemBot?: boolean },
    actor = "admin",
  ): EnterpriseBotProfile {
    const id = input.botId.trim();
    this.state.botProfiles = this.state.botProfiles ?? {};
    const existing = this.state.botProfiles[id];
    if (existing?.isSystemBot) {
      throw new Error("system_bot_readonly");
    }
    const profile: EnterpriseBotProfile = {
      botId: id,
      botName: input.botName.trim().slice(0, 80) || existing?.botName || id,
      botMode: input.botMode ?? existing?.botMode ?? "open",
      isSystemBot: existing?.isSystemBot ?? Boolean(input.isSystemBot),
      updatedAt: Date.now(),
    };
    this.state.botProfiles[id] = profile;
    this.state.updatedAt = profile.updatedAt;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.bot_profile_updated", {
      botId: id,
      botMode: profile.botMode,
      isSystemBot: profile.isSystemBot,
    });
    return structuredClone(profile);
  }

  public createPendingApproval(input: {
    kind: EnterprisePendingApproval["kind"];
    title: string;
    detail: string;
    requestedBy: string;
    targetRef?: string;
  }): EnterprisePendingApproval {
    const rec: EnterprisePendingApproval = {
      id: makeId("appr"),
      kind: input.kind,
      title: scrubTeamText(input.title.trim().slice(0, 180), input.requestedBy),
      detail: scrubTeamText(input.detail.trim().slice(0, 1500), input.requestedBy),
      requestedBy: input.requestedBy.trim() || "bot",
      ...(input.targetRef ? { targetRef: input.targetRef.trim().slice(0, 160) } : {}),
      status: "pending",
      createdAt: Date.now(),
    };
    this.state.pendingApprovals = this.state.pendingApprovals ?? {};
    const allApprs = Object.values(this.state.pendingApprovals);
    const dup = allApprs.find((a) => a.status === "pending" && a.kind === rec.kind && a.title === rec.title);
    if (dup) return structuredClone(dup);
    const pendingCount = allApprs.filter((a) => a.status === "pending").length;
    if (pendingCount >= 100) {
      throw new Error("pending_approvals_queue_full");
    }
    if (allApprs.length > 200) {
      allApprs
        .filter((a) => a.status !== "pending")
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, allApprs.length - 150)
        .forEach((a) => {
          delete this.state.pendingApprovals![a.id];
        });
    }
    this.state.pendingApprovals[rec.id] = rec;
    this.state.updatedAt = rec.createdAt;
    this.saveToDisk();
    return structuredClone(rec);
  }

  public resolvePendingApproval(
    approvalId: string,
    decision: "approved" | "rejected",
    actor = "admin",
  ): EnterprisePendingApproval | null {
    this.state.pendingApprovals = this.state.pendingApprovals ?? {};
    const cur = this.state.pendingApprovals[approvalId];
    if (!cur) return null;
    if (cur.status !== "pending") return structuredClone(cur);
    const now = Date.now();
    const updated: EnterprisePendingApproval = {
      ...cur,
      status: decision,
      resolvedBy: actor,
      resolvedAt: now,
    };
    this.state.pendingApprovals[approvalId] = updated;
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, `enterprise.pending_approval_${decision}`, {
      approvalId,
      kind: updated.kind,
      title: updated.title,
    });
    return structuredClone(updated);
  }

  public delegateWithTaskGate(input: {
    parentTaskId?: string;
    sourceBotId: string;
    targetBotId: string;
    targetBotName?: string;
    title: string;
    description?: string;
    zone?: string;
    dependsOnTaskIds?: string[];
    maxConcurrentPerBot?: number;
    actor?: string;
  }): { allowed: boolean; reason?: string; task?: TeamWorkItem } {
    const actor = input.actor || input.sourceBotId;
    const parentId = (input.parentTaskId ?? "").trim();
    const parent = parentId ? this.state.workItems[parentId] : undefined;
    if (!parent) {
      getWorkspaceAuditLedger().append("default", actor, "enterprise.delegation_rejected", {
        reason: "missing_task_id",
        sourceBotId: input.sourceBotId,
        targetBotId: input.targetBotId,
      });
      return { allowed: false, reason: "missing_task_id" };
    }

    const allowedTargets = (this.state.delegationLinks ?? {})[input.sourceBotId];
    const isPredefined = this.state.botProfiles?.[input.sourceBotId]?.botMode === "predefined";
    if ((isPredefined && (!Array.isArray(allowedTargets) || !allowedTargets.includes(input.targetBotId))) || (Array.isArray(allowedTargets) && !allowedTargets.includes(input.targetBotId))) {
      getWorkspaceAuditLedger().append("default", actor, "enterprise.delegation_rejected", {
        reason: "delegation_link_denied",
        sourceBotId: input.sourceBotId,
        targetBotId: input.targetBotId,
      });
      return { allowed: false, reason: "delegation_link_denied" };
    }

    const currentDepth = parent.spawnDepth ?? parent.hopDepth ?? 0;
    const MAX_SPAWN_DEPTH = 2;
    if (currentDepth >= MAX_SPAWN_DEPTH) {
      getWorkspaceAuditLedger().append("default", actor, "enterprise.delegation_rejected", {
        reason: "max_spawn_depth_exceeded",
        parentTaskId: parent.id,
        depth: currentDepth,
      });
      return { allowed: false, reason: "max_spawn_depth_exceeded" };
    }

    const cap = Math.max(1, Math.min(20, input.maxConcurrentPerBot ?? 3));
    const activeCount = Object.values(this.state.workItems).filter(
      (t) => t.assignedBotId === input.targetBotId && (t.status === "pending" || t.status === "in_progress"),
    ).length;
    if (activeCount >= cap) {
      return { allowed: false, reason: "max_concurrent_per_bot_exceeded" };
    }

    const deps = (input.dependsOnTaskIds ?? []).filter((d) => Boolean(this.state.workItems[d]));
    const unfinishedDeps = deps.filter((d) => {
      const st = this.state.workItems[d]?.status;
      return st !== "approved" && st !== "completed";
    });

    const child = this.createTask(
      {
        title: input.title,
        description: input.description || `Chuyển giao từ ${input.sourceBotId}`,
        zone: input.zone || parent.zone,
        priority: parent.priority,
        assignedBotId: input.targetBotId,
        assignedBotName: input.targetBotName || input.targetBotId,
        leadBotId: parent.leadBotId || input.sourceBotId,
        parentTaskId: parent.id,
      },
      actor,
    );
    child.dependsOnTaskIds = deps;
    child.hopDepth = currentDepth + 1;
    child.spawnDepth = currentDepth + 1;
    child.maxConcurrentPerBot = cap;
    if (unfinishedDeps.length > 0) {
      child.status = "blocked";
      child.blockerReason = `waiting_dependencies:${unfinishedDeps.join(",")}`;
    }
    this.state.workItems[child.id] = child;
    this.state.updatedAt = Date.now();
    this.saveToDisk();
    return { allowed: true, task: structuredClone(child) };
  }

  public createTask(
    input: {
      title: string;
      description?: string;
      zone?: string;
      priority?: WorkPriority;
      assignedBotId: string;
      assignedBotName?: string;
      leadBotId?: string;
      parentTaskId?: string;
      dependsOnTaskIds?: string[];
      dueAt?: number;
    },
    actor = "manager",
  ): TeamWorkItem {
    const title = scrubTeamText(input.title, actor).slice(0, 180);
    if (!title) throw new Error("Task title must not be empty");
    const description = scrubTeamText(input.description ?? "", actor).slice(0, 2000);
    let hopDepth = 0;
    if (input.parentTaskId) {
      const parent = this.state.workItems[input.parentTaskId];
      if (!parent) throw new Error("Parent task not found");
      hopDepth = parent.hopDepth + 1;
      if (hopDepth > MAX_TASK_DELEGATION_HOPS) {
        this.createEscalation(
          {
            kind: "loop_guard",
            title: `Vượt giới hạn phân rã công việc (${MAX_TASK_DELEGATION_HOPS} tầng)`,
            summaryLines: [
              `Công việc gốc: ${parent.title}`,
              `Độ sâu phân rã chạm ngưỡng ${hopDepth} — dừng tự động để tránh lặp vô hạn.`,
              "Cần Trưởng phòng kiểm tra và gộp lại đầu việc.",
            ],
            zone: parent.zone,
            relatedTaskId: parent.id,
          },
          actor,
        );
        throw new Error(`Delegation loop guard exceeded max depth (${MAX_TASK_DELEGATION_HOPS})`);
      }
    }
    const now = Date.now();
    const item: TeamWorkItem = {
      id: makeId("task"),
      title,
      description,
      zone: (input.zone ?? "all").trim() || "all",
      priority: input.priority ?? "normal",
      assignedBotId: input.assignedBotId.trim() || "bot-unassigned",
      assignedBotName: (input.assignedBotName ?? input.assignedBotId).trim() || "AI Agent",
      ...(input.leadBotId?.trim() ? { leadBotId: input.leadBotId.trim() } : {}),
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      hopDepth,
      status: "in_progress",
      progressPct: 0,
      ...(typeof input.dueAt === "number" && Number.isFinite(input.dueAt) ? { dueAt: input.dueAt } : {}),
      ...(Array.isArray(input.dependsOnTaskIds) && input.dependsOnTaskIds.length > 0
        ? (() => {
            const deps = input.dependsOnTaskIds.filter((d) => Boolean(this.state.workItems[d]));
            const unfinished = deps.filter((d) => {
              const st = this.state.workItems[d]?.status;
              return st !== "approved" && st !== "completed";
            });
            return {
              dependsOnTaskIds: deps,
              ...(unfinished.length > 0 ? { status: "blocked" as const, blockerReason: "waiting_dependencies:" + unfinished.join(",") } : {}),
            };
          })()
        : {}),
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    };
    this.state.workItems[item.id] = item;
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.team_task_created", {
      taskId: item.id,
      title: item.title,
      zone: item.zone,
      assignedBotId: item.assignedBotId,
      leadBotId: item.leadBotId ?? null,
    });
    return structuredClone(item);
  }

  public delegateSubtasks(
    parentTaskId: string,
    subtasks: Array<{ title: string; description?: string; assignedBotId: string; assignedBotName?: string }>,
    actor = "lead-bot",
  ): TeamWorkItem[] {
    const parent = this.state.workItems[parentTaskId];
    if (!parent) throw new Error("Parent task not found");
    if (parent.status === "completed" || parent.status === "approved") {
      throw new Error("Cannot delegate subtasks under a completed parent task");
    }
    return subtasks.slice(0, 10).map((sub) =>
      this.createTask(
        {
          title: sub.title,
          description: sub.description,
          zone: parent.zone,
          priority: parent.priority,
          assignedBotId: sub.assignedBotId,
          assignedBotName: sub.assignedBotName,
          leadBotId: parent.leadBotId || parent.assignedBotId,
          parentTaskId: parent.id,
          dueAt: parent.dueAt,
        },
        actor,
      ),
    );
  }

  public steerOrCancelTask(
    taskId: string,
    action: "steer" | "cancel",
    note = "",
    actor = "manager",
  ): TeamWorkItem | null {
    const existing = this.state.workItems[taskId];
    if (!existing) return null;
    const now = Date.now();
    const cleanNote = scrubTeamText(note, actor).slice(0, 500);
    const updated: TeamWorkItem =
      action === "cancel"
        ? {
            ...existing,
            status: "cancelled",
            blockerReason: cleanNote || "Đã hủy tác vụ",
            updatedAt: now,
          }
        : {
            ...existing,
            status: existing.status === "blocked" ? "in_progress" : existing.status,
            ...(cleanNote ? { description: `${existing.description ? existing.description + "\n" : ""}[Điều hướng: ${cleanNote}]` } : {}),
            updatedAt: now,
          };
    this.state.workItems[taskId] = updated;
    this.rollupParentTaskProgress(updated.parentTaskId, actor);
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, action === "cancel" ? "enterprise.team_task_cancelled" : "enterprise.team_task_steered", {
      taskId,
      note: cleanNote,
    });
    return structuredClone(updated);
  }

  public updateTaskProgress(
    taskId: string,
    patch: { status?: WorkItemStatus; progressPct?: number; blockerReason?: string; deliverable?: string },
    actor = "bot",
  ): TeamWorkItem | null {
    const existing = this.state.workItems[taskId];
    if (!existing) return null;
    const now = Date.now();
    const nextStatus = patch.status ?? existing.status;
    const nextProgress =
      typeof patch.progressPct === "number" && Number.isFinite(patch.progressPct)
        ? Math.max(0, Math.min(100, Math.round(patch.progressPct)))
        : existing.progressPct;
    const updated: TeamWorkItem = {
      ...existing,
      status: nextStatus,
      progressPct: nextStatus === "completed" || nextStatus === "approved" ? 100 : nextProgress,
      ...(patch.blockerReason !== undefined
        ? { blockerReason: scrubTeamText(patch.blockerReason, actor).slice(0, 500) }
        : {}),
      ...(patch.deliverable !== undefined
        ? { deliverable: scrubTeamText(patch.deliverable, actor).slice(0, 3000) }
        : {}),
      updatedAt: now,
    };
    this.state.workItems[taskId] = updated;
    this.rollupParentTaskProgress(updated.parentTaskId, actor);
    if (nextStatus === "completed" || nextStatus === "approved") {
      this.unblockDependentTasks(taskId, actor);
    }
    this.state.updatedAt = now;
    this.saveToDisk();

    if (nextStatus === "blocked") {
      this.createEscalation(
        {
          kind: "blocker",
          title: `Công việc bị kẹt: ${updated.title}`,
          summaryLines: [
            `Phụ trách: ${updated.assignedBotName} (${updated.zone})`,
            `Lý do: ${updated.blockerReason || "Chưa rõ nguyên nhân, cần con người tháo gỡ."}`,
            `Tiến độ hiện tại: ${updated.progressPct}%`,
          ],
          zone: updated.zone,
          relatedTaskId: updated.id,
        },
        actor,
      );
    } else if (nextStatus === "review_needed") {
      this.createEscalation(
        {
          kind: "approval_needed",
          title: `Chờ duyệt kết quả: ${updated.title}`,
          summaryLines: [
            `Thực hiện: ${updated.assignedBotName} (${updated.zone})`,
            `Kết quả tóm tắt: ${(updated.deliverable || "Đã hoàn thành đầu việc").slice(0, 160)}`,
            "Bấm [Duyệt] để hoàn tất hoặc [Giao lại] để yêu cầu chỉnh sửa.",
          ],
          zone: updated.zone,
          relatedTaskId: updated.id,
        },
        actor,
      );
    }
    return structuredClone(updated);
  }

  public reviewTeamTask(
    taskId: string,
    decision: "approved" | "rejected",
    notes: string,
    actor = "lead-or-manager",
  ): TeamWorkItem | null {
    const existing = this.state.workItems[taskId];
    if (!existing) return null;
    const now = Date.now();
    const updated: TeamWorkItem = {
      ...existing,
      status: decision === "approved" ? "completed" : "rejected",
      progressPct: decision === "approved" ? 100 : Math.min(existing.progressPct, 75),
      reviewedBy: actor,
      reviewNotes: scrubTeamText(notes, actor).slice(0, 1000),
      updatedAt: now,
    };
    this.state.workItems[taskId] = updated;
    this.rollupParentTaskProgress(updated.parentTaskId, actor);
    if (decision === "approved") {
      this.unblockDependentTasks(taskId, actor);
    }
    // Auto-resolve matching open approval escalations
    for (const esc of Object.values(this.state.escalations)) {
      if (esc.relatedTaskId === taskId && esc.status === "open") {
        esc.status = decision === "approved" ? "approved" : "reassigned";
        esc.resolvedBy = actor;
        esc.resolvedAt = now;
        esc.resolutionNote = updated.reviewNotes;
      }
    }
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, `enterprise.team_task_${decision}`, {
      taskId,
      title: updated.title,
      notes: updated.reviewNotes ?? null,
    });
    if (decision === "approved" && updated.deliverable && updated.deliverable.trim().length >= 15) {
      try {
        getEnterpriseBrainStore().proposeKnowledge(
          {
            kind: "operational_pattern",
            title: `[Kết quả duyệt] ${updated.title}`,
            content: `${updated.deliverable}${updated.reviewNotes ? `\nGhi chú duyệt: ${updated.reviewNotes}` : ""}`,
            scopeZone: updated.zone,
            sourceRef: `team_task:${updated.id}`,
            autoApprove: false,
          },
          actor,
        );
      } catch {
        // Non-fatal: Brain flywheel capture must not fail task approval
      }
    }
    return structuredClone(updated);
  }

  private unblockDependentTasks(completedTaskId: string, actor: string): void {
    const now = Date.now();
    for (const item of Object.values(this.state.workItems)) {
      if (!item.dependsOnTaskIds?.includes(completedTaskId)) continue;
      const unfinished = item.dependsOnTaskIds.filter((d) => {
        const st = this.state.workItems[d]?.status;
        return st !== "approved" && st !== "completed";
      });
      if (unfinished.length === 0 && item.blockerReason?.startsWith("waiting_dependencies:")) {
        delete item.blockerReason;
        if (item.status === "blocked") item.status = "pending";
        item.updatedAt = now;
        getWorkspaceAuditLedger().append("default", actor, "enterprise.task_dependencies_unblocked", {
          taskId: item.id,
          unblockedByTaskId: completedTaskId,
        });
      }
    }
  }

  private rollupParentTaskProgress(parentId: string | undefined, actor: string): void {
    if (!parentId) return;
    const parent = this.state.workItems[parentId];
    if (!parent || parent.status === "completed" || parent.status === "approved") return;
    const children = Object.values(this.state.workItems).filter((t) => t.parentTaskId === parentId);
    if (children.length === 0) return;
    const avgPct = Math.round(children.reduce((sum, c) => sum + c.progressPct, 0) / children.length);
    const allDone = children.every((c) => c.status === "completed" || c.status === "approved");
    parent.progressPct = avgPct;
    parent.updatedAt = Date.now();
    if (allDone && parent.status !== "review_needed") {
      parent.status = "review_needed";
      parent.deliverable = parent.deliverable || `Đã hoàn tất toàn bộ ${children.length} việc con.`;
      this.createEscalation(
        {
          kind: "approval_needed",
          title: `Chờ duyệt tổng hợp: ${parent.title}`,
          summaryLines: [
            `Trưởng nhóm: ${parent.leadBotId || parent.assignedBotName} (${parent.zone})`,
            `Đã hoàn tất ${children.length}/${children.length} đầu việc con.`,
            "Bấm [Duyệt] để chốt hoàn thành công việc cha.",
          ],
          zone: parent.zone,
          relatedTaskId: parent.id,
        },
        actor,
      );
    }
    this.state.workItems[parentId] = parent;
  }

  public getAwarenessSummaryForBot(botSection?: string): TeamWorkItem[] {
    return Object.values(this.state.workItems)
      .filter(
        (t) =>
          t.status !== "completed" &&
          t.status !== "approved" &&
          matchesZone(t.zone, botSection),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 6);
  }

  // ── 2. Enterprise DAG Workflow Engine (Checkpointing + Loop Guard + Human Gate) ──

  public createDagWorkflow(
    input: {
      name: string;
      description?: string;
      scopeZone?: string;
      trigger?: "manual" | "schedule" | "event";
      maxHops?: number;
      budgetCapUsd?: number;
      steps: DagWorkflowStep[];
      publish?: boolean;
    },
    actor = "admin",
  ): DagWorkflowPackage {
    const name = scrubTeamText(input.name, actor).slice(0, 160);
    if (!name || !Array.isArray(input.steps) || input.steps.length === 0) {
      throw new Error("Workflow name and at least 1 step are required");
    }
    const now = Date.now();
    const pkg: DagWorkflowPackage = {
      id: makeId("dag"),
      name,
      description: scrubTeamText(input.description ?? "", actor).slice(0, 1000),
      scopeZone: (input.scopeZone ?? "all").trim() || "all",
      trigger: input.trigger ?? "manual",
      maxHops: Math.max(1, Math.min(30, input.maxHops ?? DEFAULT_DAG_MAX_HOPS)),
      budgetCapUsd: Math.max(0.1, Math.min(1000, input.budgetCapUsd ?? 10)),
      steps: input.steps.slice(0, 20).map((s, idx) => ({
        id: (s.id || `step-${idx + 1}`).trim(),
        title: scrubTeamText(s.title || `Bước ${idx + 1}`, actor).slice(0, 140),
        kind: (["agent_task", "condition", "human_approval", "notify"].includes(s.kind) ? s.kind : "agent_task") as DagStepKind,
        ...(s.assigneeBotId ? { assigneeBotId: s.assigneeBotId.trim() } : {}),
        ...(s.zone ? { zone: s.zone.trim() } : {}),
        ...(s.nextOnPass ? { nextOnPass: s.nextOnPass.trim() } : {}),
        ...(s.nextOnFail ? { nextOnFail: s.nextOnFail.trim() } : {}),
      })),
      status: input.publish ? "published" : "draft",
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
    };
    this.state.workflows[pkg.id] = pkg;
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.dag_workflow_saved", {
      workflowId: pkg.id,
      name: pkg.name,
      steps: pkg.steps.length,
      status: pkg.status,
    });
    return structuredClone(pkg);
  }

  public async startDagRunAsync(
    workflowId: string,
    actor = "user",
    runner?: DagAgentStepRunner,
  ): Promise<DagRunInstance> {
    if (!runner) return this.startDagRun(workflowId, actor);
    const wf = this.state.workflows[workflowId];
    if (!wf) throw new Error("DAG workflow not found");
    const firstStep = wf.steps[0];
    if (!firstStep) throw new Error("DAG workflow has no steps");
    const now = Date.now();
    const run: DagRunInstance = {
      id: makeId("run"),
      workflowId: wf.id,
      workflowName: wf.name,
      scopeZone: wf.scopeZone,
      status: "running",
      currentStepId: firstStep.id,
      hopCount: 0,
      spentUsd: 0,
      stepCheckpoints: {},
      startedBy: actor,
      startedAt: now,
      updatedAt: now,
    };
    this.state.dagRuns[run.id] = run;
    this.saveToDisk();
    return this.advanceDagRunAsync(run.id, "continue", actor, "Bắt đầu chạy DAG", runner);
  }

  public async advanceDagRunAsync(
    runId: string,
    action: "continue" | "approve" | "reject",
    actor = "system",
    notes?: string,
    runner?: DagAgentStepRunner,
  ): Promise<DagRunInstance> {
    if (!runner) return this.advanceDagRun(runId, action, actor, notes);
    const run = this.state.dagRuns[runId];
    if (!run) throw new Error("DAG run not found");
    const wf = this.state.workflows[run.workflowId];
    if (!wf) throw new Error("Workflow definition missing");
    if (run.status === "completed" || run.status === "failed" || run.status === "budget_exceeded") {
      return structuredClone(run);
    }
    while (run.currentStepId) {
      const now = Date.now();
      const step = wf.steps.find((st) => st.id === run.currentStepId);
      if (!step) {
        run.status = "completed";
        run.currentStepId = null;
        break;
      }
      if (run.hopCount >= wf.maxHops) {
        run.status = "failed";
        this.createEscalation(
          {
            kind: "loop_guard",
            title: `DAG Loop Guard: ${wf.name}`,
            summaryLines: [
              `Quy trình vượt ngưỡng ${wf.maxHops} bước (Hop limit).`,
              `Bước hiện tại: ${step.title}`,
              "Hệ thống tự động dừng để chống tiêu hao token.",
            ],
            zone: wf.scopeZone,
            relatedRunId: run.id,
          },
          actor,
        );
        break;
      }
      if (run.spentUsd >= wf.budgetCapUsd) {
        run.status = "budget_exceeded";
        break;
      }
      const existingCp = run.stepCheckpoints[step.id];
      if (existingCp?.status === "completed") {
        run.hopCount += 1;
        run.currentStepId = step.nextOnPass ?? this.findNextSequentialStepId(wf.steps, step.id);
        continue;
      }
      if (step.kind === "condition" && (action === "reject" || (notes && /^fail\b/i.test(notes.trim())))) {
        run.hopCount += 1;
        run.stepCheckpoints[step.id] = { status: "completed", output: scrubTeamText(notes || "Condition failed", actor).slice(0, 500), actor, completedAt: now };
        if (step.nextOnFail) {
          run.currentStepId = step.nextOnFail;
          action = "continue";
          continue;
        }
        run.status = "failed";
        run.currentStepId = null;
        break;
      }
      if (step.kind === "human_approval") {
        if (action === "continue" && existingCp?.status !== "waiting_approval") {
          run.stepCheckpoints[step.id] = { status: "waiting_approval", actor };
          run.status = "waiting_approval";
          this.createEscalation(
            {
              kind: "approval_needed",
              title: `DAG Chờ duyệt: ${step.title}`,
              summaryLines: [
                `Quy trình: ${wf.name} (${wf.scopeZone})`,
                "Đang dừng tại cổng phê duyệt của con người.",
                "Bấm [Duyệt] để chạy tiếp các bước còn lại.",
              ],
              zone: step.zone || wf.scopeZone,
              relatedRunId: run.id,
            },
            actor,
          );
          break;
        }
        if (action === "reject") {
          run.stepCheckpoints[step.id] = { status: "failed", output: notes || "Rejected by human", actor, completedAt: now };
          if (step.nextOnFail) {
            run.hopCount += 1;
            run.currentStepId = step.nextOnFail;
            action = "continue";
            continue;
          }
          run.status = "failed";
          run.currentStepId = null;
          break;
        }
        if (action !== "approve") break;
      }

      let stepOutput = scrubTeamText(notes || `Completed ${step.title}`, actor).slice(0, 500);
      let stepCost = 0;

      if (step.kind === "agent_task") {
        const botId = step.assigneeBotId || "enterprise-bot";
        const taskRec = this.createTask(
          {
            title: `[DAG] ${wf.name}: ${step.title}`,
            zone: step.zone || wf.scopeZone,
            assignedBotId: botId,
            assignedBotName: botId,
          },
          actor,
        );
        const previousOutputs = Object.entries(run.stepCheckpoints)
          .filter(([, cp]) => cp.status === "completed" && typeof cp.output === "string")
          .map(([sid, cp]) => ({ stepId: sid, output: cp.output || "" }));
        try {
          const aiRes = await runner({
            botId,
            workflowId: wf.id,
            workflowName: wf.name,
            stepId: step.id,
            stepTitle: step.title,
            zone: step.zone || wf.scopeZone,
            previousOutputs,
            actor,
          });
          if (!aiRes || !aiRes.output.trim()) {
            throw new Error("ai_step_empty_output");
          }
          stepOutput = scrubTeamText(aiRes.output, botId).slice(0, 1200);
          stepCost = typeof aiRes.costUsd === "number" && Number.isFinite(aiRes.costUsd) && aiRes.costUsd >= 0 ? aiRes.costUsd : 0;
          this.updateTaskProgress(taskRec.id, { status: "completed", progressPct: 100, deliverable: stepOutput }, botId);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : "agent_execution_failed";
          this.updateTaskProgress(taskRec.id, { status: "blocked", blockerReason: errMsg }, botId);
          run.stepCheckpoints[step.id] = { status: "failed", output: `Lỗi thực thi AI: ${errMsg}`, actor: botId, completedAt: Date.now() };
          run.status = "failed";
          this.createEscalation(
            {
              kind: "blocker",
              title: `DAG Lỗi bước AI: ${step.title}`,
              summaryLines: [`Quy trình: ${wf.name}`, `Bot phụ trách: ${botId}`, `Lỗi: ${errMsg}`],
              zone: step.zone || wf.scopeZone,
              relatedRunId: run.id,
            },
            botId,
          );
          break;
        }
      }

      run.hopCount += 1;
      run.spentUsd = Number((run.spentUsd + stepCost).toFixed(6));
      run.stepCheckpoints[step.id] = {
        status: "completed",
        output: stepOutput,
        actor: step.kind === "agent_task" ? (step.assigneeBotId || actor) : actor,
        completedAt: Date.now(),
      };
      run.status = "running";
      action = "continue";
      run.currentStepId = step.nextOnPass ?? this.findNextSequentialStepId(wf.steps, step.id);
    }

    if (!run.currentStepId && run.status === "running") {
      run.status = "completed";
    }
    run.updatedAt = Date.now();
    this.state.dagRuns[run.id] = run;
    this.state.updatedAt = run.updatedAt;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.dag_run_progressed", {
      runId: run.id,
      workflowId: wf.id,
      status: run.status,
      hopCount: run.hopCount,
      spentUsd: run.spentUsd,
    });
    return structuredClone(run);
  }

  public startDagRun(workflowId: string, actor = "user"): DagRunInstance {
    const wf = this.state.workflows[workflowId];
    if (!wf) throw new Error("DAG workflow not found");
    const firstStep = wf.steps[0];
    if (!firstStep) throw new Error("DAG workflow has no steps");
    const now = Date.now();
    const run: DagRunInstance = {
      id: makeId("run"),
      workflowId: wf.id,
      workflowName: wf.name,
      scopeZone: wf.scopeZone,
      status: "running",
      currentStepId: firstStep.id,
      stepCheckpoints: {},
      hopCount: 0,
      spentUsd: 0,
      startedBy: actor,
      startedAt: now,
      updatedAt: now,
    };
    this.state.dagRuns[run.id] = run;
    this.saveToDisk();
    return this.advanceDagRun(run.id, "continue", actor, "Bắt đầu chạy DAG");
  }

  public advanceDagRun(
    runId: string,
    action: "continue" | "approve" | "reject",
    actor = "system",
    notes?: string,
  ): DagRunInstance {
    const run = this.state.dagRuns[runId];
    if (!run) throw new Error("DAG run not found");
    const wf = this.state.workflows[run.workflowId];
    if (!wf) throw new Error("Workflow definition missing");

    if (run.status === "completed" || run.status === "failed" || run.status === "budget_exceeded") {
      return structuredClone(run);
    }

    const now = Date.now();
    while (run.currentStepId) {
      const step = wf.steps.find((s) => s.id === run.currentStepId);
      if (!step) {
        run.status = "completed";
        run.currentStepId = null;
        break;
      }

      // Loop Guard
      if (run.hopCount >= wf.maxHops) {
        run.status = "failed";
        this.createEscalation(
          {
            kind: "loop_guard",
            title: `DAG Loop Guard: ${wf.name}`,
            summaryLines: [
              `Quy trình vượt ngưỡng ${wf.maxHops} bước (Hop limit).`,
              `Bước hiện tại: ${step.title}`,
              "Hệ thống tự động dừng để chống tiêu hao token.",
            ],
            zone: wf.scopeZone,
            relatedRunId: run.id,
          },
          actor,
        );
        break;
      }

      // Budget Cap Guard
      if (run.spentUsd >= wf.budgetCapUsd) {
        run.status = "budget_exceeded";
        break;
      }

      // Idempotent checkpoint: skip already completed step (still counts a hop to prevent cycle DoS)
      const existingCp = run.stepCheckpoints[step.id];
      if (existingCp?.status === "completed") {
        run.hopCount += 1;
        run.currentStepId = step.nextOnPass ?? this.findNextSequentialStepId(wf.steps, step.id);
        continue;
      }

      // Condition step branching
      if (step.kind === "condition" && (action === "reject" || (notes && /^fail\b/i.test(notes.trim())))) {
        run.hopCount += 1;
        run.stepCheckpoints[step.id] = { status: "completed", output: scrubTeamText(notes || "Condition failed", actor).slice(0, 500), actor, completedAt: now };
        if (step.nextOnFail) {
          run.currentStepId = step.nextOnFail;
          action = "continue";
          continue;
        }
        run.status = "failed";
        run.currentStepId = null;
        break;
      }

      // Human Approval Gate
      if (step.kind === "human_approval") {
        if (action === "continue" && existingCp?.status !== "waiting_approval") {
          run.stepCheckpoints[step.id] = { status: "waiting_approval", actor };
          run.status = "waiting_approval";
          this.createEscalation(
            {
              kind: "approval_needed",
              title: `DAG Chờ duyệt: ${step.title}`,
              summaryLines: [
                `Quy trình: ${wf.name} (${wf.scopeZone})`,
                `Đang dừng tại cổng phê duyệt của con người.`,
                "Bấm [Duyệt] để chạy tiếp các bước còn lại.",
              ],
              zone: step.zone || wf.scopeZone,
              relatedRunId: run.id,
            },
            actor,
          );
          break;
        }
        if (action === "reject") {
          run.stepCheckpoints[step.id] = { status: "failed", output: notes || "Rejected by human", actor, completedAt: now };
          if (step.nextOnFail) {
            run.hopCount += 1;
            run.currentStepId = step.nextOnFail;
            action = "continue";
            continue;
          }
          run.status = "failed";
          run.currentStepId = null;
          break;
        }
        if (action !== "approve") {
          break;
        }
      }

      // Execute / checkpoint step
      if (step.kind === "agent_task" && step.assigneeBotId) {
        const taskRec = this.createTask(
          {
            title: `[DAG] ${wf.name}: ${step.title}`,
            zone: step.zone || wf.scopeZone,
            assignedBotId: step.assigneeBotId,
            assignedBotName: step.assigneeBotId,
          },
          actor,
        );
        this.updateTaskProgress(taskRec.id, { status: "completed", progressPct: 100, deliverable: notes || `Hoàn tất bước DAG ${step.title}` }, actor);
      }
      run.hopCount += 1;
      run.spentUsd = Number((run.spentUsd + 0.02).toFixed(4));
      run.stepCheckpoints[step.id] = {
        status: "completed",
        output: scrubTeamText(notes || `Completed ${step.title}`, actor).slice(0, 500),
        actor,
        completedAt: now,
      };
      run.status = "running";
      action = "continue";
      run.currentStepId = step.nextOnPass ?? this.findNextSequentialStepId(wf.steps, step.id);
    }

    if (!run.currentStepId && run.status === "running") {
      run.status = "completed";
    }
    run.updatedAt = Date.now();
    this.state.dagRuns[run.id] = run;
    this.state.updatedAt = run.updatedAt;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.dag_run_progressed", {
      runId: run.id,
      workflowId: wf.id,
      status: run.status,
      hopCount: run.hopCount,
    });
    return structuredClone(run);
  }

  private findNextSequentialStepId(steps: DagWorkflowStep[], currentId: string): string | null {
    const idx = steps.findIndex((s) => s.id === currentId);
    if (idx < 0 || idx + 1 >= steps.length) return null;
    return steps[idx + 1]!.id;
  }

  // ── 3. Actionable Escalation Cards & Proactive Reminders ──

  public createEscalation(
    input: {
      kind: EscalationKind;
      title: string;
      summaryLines: string[];
      zone?: string;
      relatedTaskId?: string;
      relatedRunId?: string;
      assignedToEmail?: string;
    },
    actor = "system",
  ): ActionableEscalationCard {
    const dup = Object.values(this.state.escalations).find(
      (e) =>
        e.status === "open" &&
        e.kind === input.kind &&
        ((input.relatedTaskId && e.relatedTaskId === input.relatedTaskId) ||
          (input.relatedRunId && e.relatedRunId === input.relatedRunId)),
    );
    if (dup) return structuredClone(dup);

    const now = Date.now();
    const card: ActionableEscalationCard = {
      id: makeId("esc"),
      kind: input.kind,
      title: scrubTeamText(input.title, actor).slice(0, 180),
      summaryLines: input.summaryLines.slice(0, 3).map((l) => scrubTeamText(l, actor).slice(0, 220)),
      zone: (input.zone ?? "all").trim() || "all",
      ...(input.relatedTaskId ? { relatedTaskId: input.relatedTaskId } : {}),
      ...(input.relatedRunId ? { relatedRunId: input.relatedRunId } : {}),
      ...(input.assignedToEmail ? { assignedToEmail: input.assignedToEmail.trim().toLowerCase() } : {}),
      status: "open",
      createdBy: actor,
      createdAt: now,
    };
    this.state.escalations[card.id] = card;
    this.state.updatedAt = now;
    this.saveToDisk();
    return structuredClone(card);
  }

  public resolveEscalation(
    id: string,
    decision: "approved" | "reassigned" | "dismissed",
    actor = "manager",
    note?: string,
  ): ActionableEscalationCard | null {
    const card = this.state.escalations[id];
    if (!card) return null;
    if (card.status !== "open") return structuredClone(card);
    const now = Date.now();
    card.status = decision;
    card.resolvedBy = actor;
    card.resolvedAt = now;
    if (note) card.resolutionNote = scrubTeamText(note, actor).slice(0, 500);

    if (card.relatedTaskId && this.state.workItems[card.relatedTaskId]) {
      if (decision === "approved") {
        this.reviewTeamTask(card.relatedTaskId, "approved", note || "Approved via Escalation Card", actor);
      } else if (decision === "reassigned") {
        this.reviewTeamTask(card.relatedTaskId, "rejected", note || "Reassigned via Escalation Card", actor);
      }
    }
    if (card.relatedRunId && this.state.dagRuns[card.relatedRunId]) {
      if (decision === "approved") {
        this.advanceDagRun(card.relatedRunId, "approve", actor, note);
      } else if (decision === "reassigned" || decision === "dismissed") {
        this.advanceDagRun(card.relatedRunId, "reject", actor, note);
      }
    }
    this.state.updatedAt = now;
    this.saveToDisk();
    getWorkspaceAuditLedger().append("default", actor, "enterprise.escalation_resolved", {
      escalationId: id,
      decision,
    });
    return structuredClone(card);
  }

  public shouldTriggerReminder(ruleId: string, now = new Date()): { allowed: boolean; reason?: string } {
    const rule = this.state.reminders[ruleId];
    if (!rule || !rule.enabled) return { allowed: false, reason: "reminder_disabled_or_missing" };
    if (!isWithinWorkingHours(rule, now)) {
      return { allowed: false, reason: "outside_working_hours" };
    }
    return { allowed: true };
  }

  public createReminder(
    input: {
      title: string;
      schedule?: ProactiveReminderRule["schedule"];
      targetZone?: string;
      targetChannel?: ProactiveReminderRule["targetChannel"];
      ianaTimezone?: string;
      workStartHour?: number;
      workEndHour?: number;
      ownerEmail?: string;
    },
    actor = "admin",
  ): ProactiveReminderRule {
    const title = scrubTeamText(input.title, actor).slice(0, 180);
    if (!title) throw new Error("Reminder title is required");
    const now = Date.now();
    const rule: ProactiveReminderRule = {
      id: makeId("rem"),
      title,
      schedule: input.schedule ?? "daily_1700",
      targetZone: (input.targetZone ?? "all").trim() || "all",
      targetChannel: input.targetChannel ?? "dashboard",
      ianaTimezone: input.ianaTimezone?.trim() || "Asia/Ho_Chi_Minh",
      workStartHour: typeof input.workStartHour === "number" ? Math.max(0, Math.min(23, input.workStartHour)) : 8,
      workEndHour: typeof input.workEndHour === "number" ? Math.max(1, Math.min(24, input.workEndHour)) : 20,
      ...(input.ownerEmail?.trim() ? { ownerEmail: input.ownerEmail.trim() } : {}),
      enabled: true,
      createdBy: actor,
      createdAt: now,
    };
    this.state.reminders[rule.id] = rule;
    this.state.updatedAt = now;
    this.saveToDisk();
    return structuredClone(rule);
  }

  public runProactiveSweep(actor = "scheduler"): {
    overdueCount: number;
    blockedCount: number;
    openEscalations: number;
    digestMarkdown: string;
  } {
    try { getEnterpriseMemoryIndex().pruneExpiredEpisodicMemories(); } catch { /* ignore episodic prune failure */ }
    const now = Date.now();
    let overdueCount = 0;
    let blockedCount = 0;
    const allTasks = Object.values(this.state.workItems);
    for (const task of allTasks) {
      if (task.status === "completed" || task.status === "approved") continue;
      if (task.status === "blocked") blockedCount += 1;
      if (task.dueAt && task.dueAt < now) {
        overdueCount += 1;
        this.createEscalation(
          {
            kind: "deadline_overdue",
            title: `Quá hạn: ${task.title}`,
            summaryLines: [
              `Phụ trách: ${task.assignedBotName} (${task.zone})`,
              `Tiến độ: ${task.progressPct}% — đã quá hạn hoàn thành.`,
              "Cần đốc thúc hoặc điều phối lại nhân sự AI.",
            ],
            zone: task.zone,
            relatedTaskId: task.id,
          },
          actor,
        );
      }
    }
    for (const r of Object.values(this.state.reminders)) {
      if (!r.enabled) continue;
      if (!this.shouldTriggerReminder(r.id, new Date(now)).allowed) continue;
      const minIntervalMs =
        r.schedule === "hourly" ? 55 * 60_000 : r.schedule === "weekly_mon" ? 6 * 86_400_000 : 23 * 3_600_000;
      if (!r.lastTriggeredAt || now - r.lastTriggeredAt >= minIntervalMs) {
        r.lastTriggeredAt = now;
      }
    }
    this.state.updatedAt = now;
    this.saveToDisk();

    // Retention cap: keep all active runs/open escalations + cap closed history at 200 entries
    const closedEsc = Object.values(this.state.escalations)
      .filter((e) => e.status !== "open")
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
    for (const stale of closedEsc.slice(200)) {
      delete this.state.escalations[stale.id];
    }
    const finishedRuns = Object.values(this.state.dagRuns)
      .filter((r) => r.status !== "running" && r.status !== "waiting_approval")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const staleRun of finishedRuns.slice(200)) {
      delete this.state.dagRuns[staleRun.id];
    }

    const openEsc = Object.values(this.state.escalations).filter((e) => e.status === "open");
    const activeTasks = allTasks.filter((t) => t.status !== "completed" && t.status !== "approved");
    const reviewTasks = activeTasks.filter((t) => t.status === "review_needed");
    const digestMarkdown = [
      `# BÁO CÁO TIẾN ĐỘ ĐỘI NGŨ AI (${new Date(now).toISOString().slice(0, 10)})`,
      `- Tổng đầu việc đang mở: **${activeTasks.length}** (Chờ duyệt: **${reviewTasks.length}**, Quá hạn: **${overdueCount}**, Bị kẹt: **${blockedCount}**)`,
      `- Cảnh báo cần con người xử lý: **${openEsc.length}**`,
      ...(reviewTasks.slice(0, 5).map((t) => `  - [review_needed] ${t.title} (${t.zone})`)),
      ...(openEsc.slice(0, 5).map((e) => `  - [${e.kind}] ${e.title} (${e.zone})`)),
    ].join("\n");

    getWorkspaceAuditLedger().append("default", actor, "enterprise.proactive_sweep", {
      overdueCount,
      blockedCount,
      openEscalations: openEsc.length,
    });

    return { overdueCount, blockedCount, openEscalations: openEsc.length, digestMarkdown };
  }
}

let globalTeamOrchestrator: EnterpriseTeamOrchestrator | null = null;
export function getEnterpriseTeamOrchestrator(): EnterpriseTeamOrchestrator {
  if (!globalTeamOrchestrator) {
    globalTeamOrchestrator = new EnterpriseTeamOrchestrator();
  }
  return globalTeamOrchestrator;
}

export function resetEnterpriseTeamOrchestratorForTest(): void {
  globalTeamOrchestrator = null;
}
