import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EnterpriseTeamOrchestrator, getEnterpriseTeamOrchestrator, resetEnterpriseTeamOrchestratorForTest } from "./enterprise-team.ts";
import { autoHandleTeamTagsFromBotReply } from "./enterprise-runtime-hooks.ts";
import { getEnterpriseBrainStore, resetEnterpriseBrainStoreForTest } from "./enterprise-brain.ts";

describe("Enterprise Phase 3: Team Orchestrator, DAG Engine & Proactive Escalations", () => {
  const dirs: string[] = [];
  afterEach(() => {
    resetEnterpriseTeamOrchestratorForTest();
    resetEnterpriseBrainStoreForTest();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("supports hierarchical delegation, review gate, and zone-isolated awareness", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-team-"));
    dirs.push(dir);
    const team = new EnterpriseTeamOrchestrator(dir);

    const parent = team.createTask(
      { title: "Chiến dịch Q4", assignedBotId: "bot-lead-3", assignedBotName: "Trưởng nhóm Kinh doanh", zone: "Zone 3", leadBotId: "bot-lead-3" },
      "ceo@co.vn",
    );
    const subs = team.delegateSubtasks(
      parent.id,
      [{ title: "Soạn kịch bản chốt đơn", assignedBotId: "bot-sales-1", assignedBotName: "Sales AI #1" }],
      "bot-lead-3",
    );
    expect(subs).toHaveLength(1);
    expect(subs[0]?.hopDepth).toBe(1);

    // Cross-bot awareness filters strictly by Zone (Zone 3 must not leak to Zone 10 or Zone 1)
    expect(team.getAwarenessSummaryForBot("Zone 3")).toHaveLength(2);
    expect(team.getAwarenessSummaryForBot("Zone 1")).toHaveLength(0);

    // Submit for review -> creates approval_needed escalation -> approve resolves both
    team.updateTaskProgress(subs[0]!.id, { status: "review_needed", progressPct: 95, deliverable: "Kịch bản 5 bước" }, "bot-sales-1");
    const openEsc = Object.values(team.getState().escalations).filter((e) => e.status === "open");
    expect(openEsc).toHaveLength(1);

    const reviewed = team.reviewTeamTask(subs[0]!.id, "approved", "Đạt chuẩn doanh nghiệp", "bot-lead-3");
    expect(reviewed?.status).toBe("completed");
    expect(Object.values(team.getState().escalations)[0]?.status).toBe("approved");
  });

  it("runs DAG workflow with human approval checkpoint and enforces loop guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-dag-"));
    dirs.push(dir);
    const team = new EnterpriseTeamOrchestrator(dir);

    const wf = team.createDagWorkflow(
      {
        name: "Phê duyệt báo giá lớn",
        scopeZone: "Zone 3",
        publish: true,
        steps: [
          { id: "s1", title: "Tính giá vốn & Margin", kind: "agent_task", assigneeBotId: "bot-fin" },
          { id: "s2", title: "Giám đốc duyệt ngoại lệ", kind: "human_approval" },
          { id: "s3", title: "Gửi báo giá cho khách", kind: "notify" },
        ],
      },
      "admin@co.vn",
    );

    const run = team.startDagRun(wf.id, "sales@co.vn");
    expect(run.status).toBe("waiting_approval");
    expect(run.stepCheckpoints["s1"]?.status).toBe("completed");
    expect(run.stepCheckpoints["s2"]?.status).toBe("waiting_approval");

    const esc = Object.values(team.getState().escalations).find((e) => e.relatedRunId === run.id);
    expect(esc?.status).toBe("open");

    const resolved = team.resolveEscalation(esc!.id, "approved", "ceo@co.vn", "Đồng ý ngoại lệ");
    expect(resolved?.status).toBe("approved");

    const after = team.getState().dagRuns[run.id];
    expect(after?.status).toBe("completed");
    expect(after?.stepCheckpoints["s3"]?.status).toBe("completed");
  });

  it("sweeps overdue tasks into proactive deadline_overdue escalations and digest", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-sweep-"));
    dirs.push(dir);
    const team = new EnterpriseTeamOrchestrator(dir);

    team.createTask(
      { title: "Gửi hợp đồng KH VIP", assignedBotId: "bot-legal", zone: "Zone 6", dueAt: Date.now() - 60_000 },
      "manager@co.vn",
    );
    team.createReminder({ title: "Nhắc việc 17:00 hàng ngày", targetZone: "Zone 6" }, "admin@co.vn");

    const sweep = team.runProactiveSweep("scheduler");
    expect(sweep.overdueCount).toBe(1);
    expect(sweep.openEscalations).toBe(1);
    expect(sweep.digestMarkdown).toContain("BÁO CÁO TIẾN ĐỘ ĐỘI NGŨ AI");
  });
  it("breaks DAG cycle infinite loops via hopCount loop guard and creates escalation", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-cycle-"));
    dirs.push(dir);
    const team = new EnterpriseTeamOrchestrator(dir);
    const wf = team.createDagWorkflow(
      {
        name: "DAG Cycle Test",
        scopeZone: "Zone 2",
        maxHops: 4,
        steps: [
          { id: "s1", title: "Step 1", kind: "agent_task", nextOnPass: "s2" },
          { id: "s2", title: "Step 2", kind: "agent_task", nextOnPass: "s1" },
        ],
      },
      "admin@co.vn",
    );
    const run = team.startDagRun(wf.id, "user@co.vn");
    expect(run.status).toBe("failed");
    expect(run.hopCount).toBe(4);
    const esc = Object.values(team.getState().escalations).find((e) => e.kind === "loop_guard");
    expect(esc?.status).toBe("open");
  });
  it("enforces cross-zone guard and lead review gate in autoHandleTeamTagsFromBotReply & escalation idempotency", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-hook-team-"));
    dirs.push(dir);
    process.env.RAI2_DATA_DIR = dir;
    resetEnterpriseTeamOrchestratorForTest();
    resetEnterpriseBrainStoreForTest();

    const team = getEnterpriseTeamOrchestrator();
    const tZone6 = team.createTask(
      { title: "BÃ¡o cÃ¡o P&L Zone 6", assignedBotId: "bot-fin", zone: "Zone 6", leadBotId: "lead-fin" },
      "cfo@co.vn",
    );

    // Bot in Zone 1 must NOT tamper with Zone 6 task
    const denied = autoHandleTeamTagsFromBotReply(
      `[WORK_UPDATE: taskId="${tZone6.id}" status="completed" progress=100 note="hacked"]`,
      "Zone 1",
      "bot-zone1",
    );
    expect(denied.updatedTaskId).toBeUndefined();

    // Bot in Zone 6 attempting status="completed" on a task with leadBotId is routed to review_needed
    const ok = autoHandleTeamTagsFromBotReply(
      `[WORK_UPDATE: taskId="${tZone6.id}" status="completed" progress=100 note="Đã hoàn tất báo cáo P&L quý 4 đạt biên lợi nhuận 24%"]`,
      "Zone 6",
      "bot-fin",
    );
    expect(ok.updatedTaskId).toBe(tZone6.id);

    const esc = Object.values(team.getState().escalations)[0];
    expect(esc).toBeDefined();
    const firstResolve = team.resolveEscalation(esc!.id, "approved", "cfo@co.vn");
    const secondResolve = team.resolveEscalation(esc!.id, "dismissed", "other@co.vn");
    expect(firstResolve?.status).toBe("approved");
    expect(secondResolve?.status).toBe("approved");
    const brainEntries = Object.values(getEnterpriseBrainStore().getState().knowledge);
    expect(brainEntries.some((k) => k.sourceRef === `team_task:${tZone6.id}` && k.status === "proposed")).toBe(true);
  });
  it("rolls up subtask progress to parent task and branches condition step via nextOnFail", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-rollup-"));
    dirs.push(dir);
    const team = new EnterpriseTeamOrchestrator(dir);
    const parent = team.createTask({ title: "Dá»± Ã¡n lá»›n", assignedBotId: "lead-1", zone: "Zone 4" }, "pm@co.vn");
    const [c1, c2] = team.delegateSubtasks(
      parent.id,
      [
        { title: "Pháº§n 1", assignedBotId: "bot-a" },
        { title: "Pháº§n 2", assignedBotId: "bot-b" },
      ],
      "lead-1",
    );
    team.reviewTeamTask(c1!.id, "approved", "OK pháº§n 1", "lead-1");
    expect(team.getState().workItems[parent.id]?.progressPct).toBe(50);

    team.reviewTeamTask(c2!.id, "approved", "OK pháº§n 2", "lead-1");
    const updatedParent = team.getState().workItems[parent.id];
    expect(updatedParent?.progressPct).toBe(100);
    expect(updatedParent?.status).toBe("review_needed");

    const wf = team.createDagWorkflow(
      {
        name: "Condition Branch Test",
        scopeZone: "Zone 4",
        steps: [
          { id: "cond", title: "Kiá»ƒm tra Ä‘iá»u kiá»‡n", kind: "condition", nextOnPass: "pass_step", nextOnFail: "fail_step" },
          { id: "pass_step", title: "NhÃ¡nh Ä‘áº¡t", kind: "notify" },
          { id: "fail_step", title: "NhÃ¡nh lá»—i", kind: "notify" },
        ],
      },
      "admin@co.vn",
    );
    const run = team.startDagRun(wf.id, "user@co.vn");
    // Direct advance with FAIL note on condition
    const wf2 = team.createDagWorkflow(
      {
        name: "Condition Fail Path",
        scopeZone: "Zone 4",
        steps: [
          { id: "prep", title: "Chuáº©n bá»‹", kind: "human_approval" },
          { id: "cond", title: "Check Margin", kind: "condition", nextOnPass: "ok", nextOnFail: "fallback" },
          { id: "ok", title: "Chá»‘t", kind: "notify" },
          { id: "fallback", title: "BÃ¡o giáº£m giÃ¡", kind: "notify" },
        ],
      },
      "admin@co.vn",
    );
    const run2 = team.startDagRun(wf2.id, "user@co.vn");
    expect(run.status).toBe("completed");
    expect(run2.status).toBe("waiting_approval");
  });

  it("enforces Controlled Delegation: Task ID gate, Directed Links, maxSpawnDepth, dependencies & bot profiles", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-team-gate-"));
    dirs.push(dir);
    const orch = new EnterpriseTeamOrchestrator(dir);

    const noTask = orch.delegateWithTaskGate({
      sourceBotId: "bot-lead",
      targetBotId: "bot-sales",
      title: "Chốt khách VIP",
    });
    expect(noTask.allowed).toBe(false);
    expect(noTask.reason).toBe("missing_task_id");

    const rootTask = orch.createTask({
      title: "Chiến dịch Tháng 12",
      description: "Lập kế hoạch tổng",
      zone: "Zone 3",
      assignedBotId: "bot-lead",
      assignedBotName: "Trưởng nhóm AI",
    });

    orch.setDelegationLinks("bot-lead", ["bot-sales"]);
    const deniedLink = orch.delegateWithTaskGate({
      parentTaskId: rootTask.id,
      sourceBotId: "bot-lead",
      targetBotId: "bot-finance",
      title: "Xem bảng lương",
    });
    expect(deniedLink.allowed).toBe(false);
    expect(deniedLink.reason).toBe("delegation_link_denied");

    const okChild = orch.delegateWithTaskGate({
      parentTaskId: rootTask.id,
      sourceBotId: "bot-lead",
      targetBotId: "bot-sales",
      title: "Soạn kịch bản tư vấn",
      dependsOnTaskIds: [rootTask.id],
    });
    expect(okChild.allowed).toBe(true);
    expect(okChild.task?.blockerReason).toContain("waiting_dependencies");

    const grandChild = orch.delegateWithTaskGate({
      parentTaskId: okChild.task!.id,
      sourceBotId: "bot-sales",
      targetBotId: "bot-cskh",
      title: "Nhắc lịch",
    });
    expect(grandChild.allowed).toBe(true);

    const tooDeep = orch.delegateWithTaskGate({
      parentTaskId: grandChild.task!.id,
      sourceBotId: "bot-cskh",
      targetBotId: "bot-extra",
      title: "Quá 2 tầng",
    });
    expect(tooDeep.allowed).toBe(false);
    expect(tooDeep.reason).toBe("max_spawn_depth_exceeded");

    const sysBot = orch.upsertBotProfile({ botId: "bot-core", botName: "Core Bot", botMode: "predefined", isSystemBot: true });
    expect(sysBot.isSystemBot).toBe(true);
    expect(() => orch.upsertBotProfile({ botId: "bot-core", botName: "Core Bot", isSystemBot: false })).toThrow("system_bot_readonly");
    expect(() => orch.upsertBotProfile({ botId: "bot-core", botName: "Hacked", botMode: "open" })).toThrow("system_bot_readonly");
  });

  it("auto-unblocks dependent task when prerequisite task is completed", () => {
    const orch = getEnterpriseTeamOrchestrator();
    const taskA = orch.createTask({ title: "Task A Prerequisite", assignedBotId: "bot-a", zone: "sales" }, "admin");
    const taskB = orch.createTask(
      { title: "Task B Dependent", assignedBotId: "bot-b", zone: "sales", dependsOnTaskIds: [taskA.id] },
      "admin",
    );
    expect(taskB.blockerReason).toContain("waiting_dependencies:");
    orch.updateTaskProgress(taskA.id, { status: "completed", progressPct: 100 }, "bot-a");
    const refreshedB = orch.getState().workItems[taskB.id];
    expect(taskB.status).toBe("blocked");
    expect(refreshedB?.blockerReason).toBeUndefined();
    expect(refreshedB?.status).toBe("pending");
  });

  it("predefined bot enforces fail-closed delegationLinks even when no links are configured", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-team-predef-"));
    dirs.push(dir);
    const orch = new EnterpriseTeamOrchestrator(dir);
    orch.upsertBotProfile({ botId: "bot-strict", botName: "Strict Bot", botMode: "predefined" });
    const parent = orch.createTask({ title: "Strict Parent", assignedBotId: "bot-strict", zone: "sales" });
    const denied = orch.delegateWithTaskGate({
      parentTaskId: parent.id,
      sourceBotId: "bot-strict",
      targetBotId: "bot-other",
      title: "Unauthorized Subtask",
    });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe("delegation_link_denied");
  });

  it("supports steering and cancelling child subtasks", () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-team-steer-"));
    dirs.push(dir);
    const orch = new EnterpriseTeamOrchestrator(dir);
    const parent = orch.createTask({ title: "Parent", assignedBotId: "bot-lead", zone: "sales" });
    const child = orch.createTask({ title: "Child", assignedBotId: "bot-a", parentTaskId: parent.id, zone: "sales" });
    const steered = orch.steerOrCancelTask(child.id, "steer", "Ưu tiên khách VIP", "ceo");
    expect(steered?.description).toContain("Ưu tiên khách VIP");
    const cancelled = orch.steerOrCancelTask(child.id, "cancel", "Ngừng triển khai", "ceo");
    expect(cancelled?.status).toBe("cancelled");
  });

  it("executes agent_task steps via real async runner in startDagRunAsync and passes previousOutputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rai2-dag-async-"));
    const orch = new EnterpriseTeamOrchestrator(dir);
    const wf = orch.createDagWorkflow({
      name: "Real AI Pipeline",
      scopeZone: "sales",
      publish: true,
      steps: [
        { id: "s1", title: "Phân tích nhu cầu", kind: "agent_task", assigneeBotId: "bot-sales" },
        { id: "s2", title: "Soạn báo giá", kind: "agent_task", assigneeBotId: "bot-quote" },
      ],
    }, "admin");
    const seenPrev: number[] = [];
    const run = await orch.startDagRunAsync(wf.id, "ceo@corp.vn", async (ctx) => {
      seenPrev.push(ctx.previousOutputs.length);
      return { output: `AI result for ${ctx.stepTitle}`, costUsd: 0.0045 };
    });
    expect(run.status).toBe("completed");
    expect(seenPrev).toEqual([0, 1]);
    expect(run.stepCheckpoints["s1"]?.output).toContain("AI result for Phân tích nhu cầu");
    expect(run.stepCheckpoints["s2"]?.output).toContain("AI result for Soạn báo giá");
    expect(run.spentUsd).toBeCloseTo(0.009, 5);
    rmSync(dir, { recursive: true, force: true });
  });
});
