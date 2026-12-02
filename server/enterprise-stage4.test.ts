import { describe, expect, it } from "vitest";
import {
  enqueueInLane,
  getSchedulerLaneStats,
  resetSchedulerLanesForTest,
  setLaneConcurrencyForTest,
} from "./enterprise-scheduler-lanes.ts";
import {
  getExecutionTelemetrySummary,
  pruneConversationHistory,
  recordExecutionTrace,
  resetExecutionTracesForTest,
  resolveModelFailoverChain,
} from "./enterprise-governance.ts";
import { getEnterpriseGovernanceStore } from "./enterprise-governance.ts";
import { getEnterpriseSovereigntyManager } from "./enterprise-sovereignty.ts";

describe("Enterprise Stage 4: Scheduler Lanes, Failover, PruneStage & CEO Console", () => {
  it("isolates realtime_chat from saturated background_cron lane", async () => {
    resetSchedulerLanesForTest();
    setLaneConcurrencyForTest("background_cron", 1);
    let releaseCron!: () => void;
    const cronGate = new Promise<void>((r) => {
      releaseCron = r;
    });
    const slowCron = enqueueInLane("background_cron", async () => {
      await cronGate;
      return "cron-done";
    });
    const fastChat = await enqueueInLane("realtime_chat", async () => "chat-ok");
    expect(fastChat).toBe("chat-ok");
    expect(getSchedulerLaneStats().realtime_chat.completed).toBe(1);
    releaseCron();
    expect(await slowCron).toBe("cron-done");
  });

  it("blocks Cloud LLM fallback for Confidential data when local-only is enforced", () => {
    const res = resolveModelFailoverChain({
      primaryEngineId: "ollama-qwen",
      fallbackEngineIds: ["openai-gpt4o", "vllm-llama3", "anthropic-claude"],
      dataTier: "confidential",
      requireLocalLlmForConfidential: true,
    });
    expect(res.blockedCloudFallback).toBe(true);
    expect(res.chain).toEqual(["ollama-qwen", "vllm-llama3"]);
  });

  it("prunes old chat turns while preserving system prompt and approval cards", () => {
    const msgs = [
      { role: "system", content: "System Constitution" },
      ...Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `Msg ${i}` })),
      { role: "assistant", content: '[APPROVAL_PROPOSE: kind="skill_edit" title="Keep" detail="Important"]' },
      { role: "user", content: "Latest question" },
    ];
    const pruned = pruneConversationHistory(msgs, 4);
    expect(pruned.prunedCount).toBe(7);
    expect(pruned.kept.some((m) => m.content === "System Constitution")).toBe(true);
    expect(pruned.kept.some((m) => m.content.includes("APPROVAL_PROPOSE"))).toBe(true);
    expect(pruned.kept.some((m) => m.content === "Latest question")).toBe(true);
  });

  it("records traces and populates CEO Console telemetry, Runtime Health & Vietnamese Activity Log", () => {
    resetExecutionTracesForTest();
    recordExecutionTrace({
      sessionId: "sess-1",
      userId: "ceo@tmv.vn",
      botId: "bot-ceo",
      modelProvider: "openai",
      reasoningEffort: "high",
      stages: ["Context", "History Prune", "Think", "Act"],
      tokenCount: 450,
      durationMs: 320,
      toolsInvoked: ["kiotviet"],
    });
    const tel = getExecutionTelemetrySummary();
    expect(tel.totalRequests).toBe(1);
    expect(tel.avgLatencyMs).toBe(320);

    const snap = getEnterpriseSovereigntyManager().buildCeoConsoleSnapshot("default");
    expect(snap.telemetry.totalRequests).toBe(1);
    expect(snap.runtimeHealth.diskFreeGb).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(snap.activityLog)).toBe(true);
    expect(snap.recentTraces.length).toBe(1);
  });

  it("persists per-bot reasoningEffort and fallbackEngineIds in governance store", () => {
    const gov = getEnterpriseGovernanceStore();
    const policy = gov.upsertBotRuntimePolicy({
      botId: "bot-cskh",
      reasoningEffort: "low",
      fallbackEngineIds: ["ollama-local", "openai-mini"],
    });
    expect(policy.reasoningEffort).toBe("low");
    expect(gov.getBotRuntimePolicy("bot-cskh").fallbackEngineIds).toEqual(["ollama-local", "openai-mini"]);
  });
});
