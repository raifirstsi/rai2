import { canReach, peerAllowed, reachRefusal } from "./peer-roster.ts";
import { createTeamRoutes } from "./routes/teams.ts";
import { TeamSetupRequestService } from "./team-setup-requests.ts";
import { createSidebarSectionRoutes } from "./routes/sidebar-sections.ts";
import { Store } from "./store.ts";
import { createBotCreateRoutes } from "./routes/bots-create.ts";
import { createBotLimit } from "./host/starter-bot-limit.ts";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configureRai2Entitlement,
  getRai2EntitlementSnapshot,
  isEnterpriseBotRequest,
  isEnterpriseVipAllowed,
  refreshRai2Entitlement,
  requireEnterpriseVip,
} from "./rai2-entitlement.ts";

describe("rai2-entitlement - VIP & Trial Gating", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "rai2-entitlement-"));
  });

  afterEach(() => {
    configureRai2Entitlement({ dataDir: undefined, env: process.env });
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("allows enterprise features for local standalone workspaces", () => {
    configureRai2Entitlement({ dataDir: tmpDir, env: {} });
    const snap = getRai2EntitlementSnapshot({});
    expect(snap.managed).toBe(false);
    expect(snap.enterpriseAccess).toBe(true);
    expect(isEnterpriseVipAllowed()).toBe(true);
  });

  it("fails closed for managed starter tenants and unlocks on vip or active trial", async () => {
    let planFromSaas: Record<string, unknown> = {
      ok: true,
      planId: "starter",
      planName: "RAI² Personal (Cá Nhân)",
      entitlement: "paid",
      enterpriseAccess: false,
      paidThrough: Date.now() + 86_400_000,
      trialThrough: 0,
    };

    const env: NodeJS.ProcessEnv = {
      OMB_RAI2_TENANT: "1",
      OMB_SIGNIN_TENANT_URL: "https://app.rai2.si",
      OMB_SIGNIN_TENANT_SLUG: "u-1234567890abcdef1234",
      OMB_SIGNIN_TENANT_TOKEN: "secret-token",
    };

    configureRai2Entitlement({
      dataDir: tmpDir,
      env,
      fetchImpl: async () =>
        new Response(JSON.stringify(planFromSaas), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    // Before first sync -> fail closed
    expect(isEnterpriseVipAllowed()).toBe(false);

    // Refresh as starter -> still locked
    await refreshRai2Entitlement(true);
    expect(isEnterpriseVipAllowed()).toBe(false);

    let refusedStatus = 0;
    let refusedBody: unknown = null;
    const blocked = requireEnterpriseVip({} as any, (_res, code, body) => {
      refusedStatus = code;
      refusedBody = body;
    });
    expect(blocked).toBe(true);
    expect(refusedStatus).toBe(403);
    expect((refusedBody as { code: string }).code).toBe("ENTERPRISE_VIP_REQUIRED");

    // Upgrade to VIP -> unlocks immediately on refresh
    planFromSaas = {
      ok: true,
      planId: "vip",
      planName: "RAI² Enterprise VIP",
      entitlement: "paid",
      enterpriseAccess: true,
      paidThrough: Date.now() + 30 * 86_400_000,
      trialThrough: 0,
    };
    await refreshRai2Entitlement(true);
    expect(isEnterpriseVipAllowed()).toBe(true);
    expect(requireEnterpriseVip({} as any, () => {})).toBe(false);
  });

  it("identifies enterprise 7-zone bots accurately while allowing free personal bots", () => {
    expect(isEnterpriseBotRequest({ zone: 2 })).toBe(true);
    expect(isEnterpriseBotRequest({ section: "Phòng Kinh Doanh & Chốt Hợp Đồng" })).toBe(true);
    expect(isEnterpriseBotRequest({ id: "rai-lead" })).toBe(true);
    expect(isEnterpriseBotRequest({ role: "rai-margin" })).toBe(true);
    expect(isEnterpriseBotRequest({ section: "Sáng tạo cá nhân" })).toBe(false);
    expect(isEnterpriseBotRequest({})).toBe(false);
  });
});

import { createSprint4Routes } from "./routes/sprint4-routes.ts";
import { createSprint5Routes } from "./routes/sprint5-routes.ts";
import { createVirtualTablesRoutes } from "./routes/virtual-tables-routes.ts";

describe("Enterprise VIP route enforcement (sprint4, sprint5, virtual-tables)", () => {
  afterEach(() => {
    delete process.env.OMB_RAI2_FORCE_PLAN;
  });

  const callRoute = async (
    handler: ReturnType<typeof createSprint4Routes>,
    pathAndQuery: string,
    method: "GET" | "POST" = "GET",
  ) => {
    let status = 0;
    let body: unknown = null;
    const urlObj = new URL(`http://localhost${pathAndQuery}`);
    await handler({
      req: {} as any,
      res: {} as any,
      url: urlObj,
      path: urlObj.pathname,
      method,
      auth: { kind: "loopback", scopes: ["admin"], trust: "service" },
      json: (_res, code, payload) => {
        status = code;
        body = payload;
      },
      readBody: async () => ({}),
    });
    return { status, body };
  };

  it("blocks Enterprise APIs with 403 ENTERPRISE_VIP_REQUIRED on Starter plan and allows on Trial/VIP", async () => {
    const s4 = createSprint4Routes();
    const s5 = createSprint5Routes();
    const vt = createVirtualTablesRoutes();

    process.env.OMB_RAI2_FORCE_PLAN = "starter";
    const r4 = await callRoute(s4, "/api/bots/evals/criteria", "GET");
    expect(r4.status).toBe(403);
    expect((r4.body as { code: string }).code).toBe("ENTERPRISE_VIP_REQUIRED");

    const r5 = await callRoute(s5, "/api/pulse/today?workspaceId=default", "GET");
    expect(r5.status).toBe(403);
    expect((r5.body as { code: string }).code).toBe("ENTERPRISE_VIP_REQUIRED");

    const rvt = await callRoute(vt, "/api/tables/query", "POST");
    expect(rvt.status).toBe(403);
    expect((rvt.body as { code: string }).code).toBe("ENTERPRISE_VIP_REQUIRED");

    // Non-matching path still passes through cleanly even on starter
    let passed = false;
    const passRes = await s4({
      req: {} as any,
      res: {} as any,
      url: new URL("http://localhost/api/bots"),
      path: "/api/bots",
      method: "GET",
      auth: { kind: "loopback", scopes: ["admin"], trust: "service" },
      json: () => { passed = true; },
      readBody: async () => ({}),
    });
    expect(passed).toBe(false);
    expect(passRes).not.toBeUndefined();

    // Trial (14 days) and VIP both unlock
    for (const plan of ["trial", "vip"]) {
      process.env.OMB_RAI2_FORCE_PLAN = plan;
      const ok4 = await callRoute(s4, "/api/bots/evals/criteria", "GET");
      expect(ok4.status).toBe(200);
      const ok5 = await callRoute(s5, "/api/pulse/today?workspaceId=default", "GET");
      expect(ok5.status).toBe(200);
    }
  });
});


describe("Personal (Starter) free bot creation & stale Enterprise defaults regression", () => {
  it("strips stale Enterprise section/zone from newBotDefaults on Starter plan while strictly blocking explicit Enterprise requests", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rai2-ent-bots-create-"));
    try {
      configureRai2Entitlement({
        dataDir: tmp,
        env: {
          OMB_RAI2_TENANT: "1",
          OMB_SIGNIN_TENANT_URL: "https://app.rai2.si",
          OMB_SIGNIN_TENANT_SLUG: "u-starter-regression",
          OMB_SIGNIN_TENANT_TOKEN: "tok",
        },
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            planId: "starter",
            planName: "RAI² Personal (Cá Nhân)",
            entitlement: "paid",
            enterpriseAccess: false,
            paidThrough: Date.now() + 86_400_000,
            trialThrough: 0,
          }),
        })) as unknown as typeof fetch,
      });
      await refreshRai2Entitlement(true);

      const store = new Store(tmp);
      const cfg = {
        bots: [],
        groups: [],
        browserProfiles: [],
        newBotDefaults: {
          profile: { section: "Phòng Kinh Doanh & Chốt Hợp Đồng", zone: 3 },
          memory: {},
          skills: [],
          routines: [],
        },
      };
      const createHandler = createBotCreateRoutes({
        store,
        cfg: cfg as never,
        presetStore: { resolve: () => null },
        orgInstallStatuses: () => new Map(),
        hostedWorkspace: false,
        hostedFullAccessRefusal: "refused",
        desktopManaged: false,
        maxWorkspaceBots: 50,
        botLimit: createBotLimit({ starter: () => false, bots: () => store.bots }),
        cloudOwnerKey: null,
        hostedModels: { allows: () => true, error: () => "" } as never,
        cloudRoutineAuthors: null,
        routines: () => ({ create: () => ({ id: "r1" }), update: () => {}, remove: () => {} }) as never,
        storedAvatarExists: () => false,
        defaultSelection: async () => ({ instanceId: "anthropic", model: "claude-sonnet-4-5" }),
        checkedModelSelection: (raw) => ({ ok: true, selection: raw as never }),
        cloudOwnerSession: () => true,
        wireBot: (b) => b as never,
      });

      const callCreate = async (body: Record<string, unknown>) => {
        let status = 0;
        let payload: Record<string, unknown> | null = null;
        await createHandler({
          req: { headers: {} } as never,
          res: {} as never,
          path: "/api/bots",
          method: "POST",
          auth: { kind: "loopback" } as never,
          json: (_res, s, b) => {
            status = s;
            payload = b as Record<string, unknown>;
          },
          readBody: async () => body,
        } as never);
        return { status, payload };
      };

      // Stale Enterprise defaults must NOT block creating a free personal bot
      const freeWithStale = await callCreate({ name: "Trợ lý Cá Nhân" });
      expect(freeWithStale.status).toBe(201);
      expect((freeWithStale.payload?.bot as { section?: string; zone?: number })?.section).toBeUndefined();
      expect((freeWithStale.payload?.bot as { section?: string; zone?: number })?.zone).toBeUndefined();

      // Custom personal folder works cleanly
      const customFolder = await callCreate({ name: "Gia sư Anh ngữ", section: "Học tập", useDefaults: false });
      expect(customFolder.status).toBe(201);
      expect((customFolder.payload?.bot as { section?: string })?.section).toBe("Học tập");

      // Explicit Enterprise Zone bot creation MUST still be blocked with 403
      const explicitEnt = await callCreate({
        name: "RAI Quote",
        section: "Phòng Kinh Doanh & Chốt Hợp Đồng",
        zone: 3,
        useDefaults: false,
      });
      expect(explicitEnt.status).toBe(403);
      expect(explicitEnt.payload?.code).toBe("ENTERPRISE_VIP_REQUIRED");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe("Pass-3 regressions: sidebar-sections VIP gating & orphaned zone cleanup", () => {
  it("blocks Starter/Personal users from creating, renaming into, or adding bots to Enterprise 7-Zone sections and clears orphaned zone on move-out", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rai2-pass3-sections-"));
    try {
      configureRai2Entitlement({
        dataDir: tmp,
        env: {
          OMB_RAI2_TENANT: "1",
          OMB_SIGNIN_TENANT_URL: "https://app.rai2.si",
          OMB_SIGNIN_TENANT_SLUG: "u-starter-sec",
          OMB_SIGNIN_TENANT_TOKEN: "tok",
        },
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            planId: "starter",
            planName: "RAI² Personal (Cá Nhân)",
            entitlement: "paid",
            enterpriseAccess: false,
            paidThrough: Date.now() + 86_400_000,
            trialThrough: 0,
          }),
        })) as unknown as typeof fetch,
      });
      await refreshRai2Entitlement(true);

      const store = new Store(tmp);
      const sel = { instanceId: "anthropic", model: "claude-sonnet-4-5" };
      const personalBot = store.createBot({ name: "My Bot", modelSelection: sel });
      const entBot = store.createBot({ name: "Legacy Ent Bot", section: "Phòng Kinh Doanh & Chốt Hợp Đồng", zone: 3, modelSelection: sel });

      const handler = createSidebarSectionRoutes({
        store,
        teamComputers: { forSection: () => null, renameSection: () => {} } as never,
        maxBots: 50,
        assertTeamComputerChangeIdle: () => {},
        wireBot: (b) => b as never,
      });

      const call = async (method: string, path: string, body?: unknown) => {
        let status = 0;
        let payload: Record<string, unknown> | null = null;
        await handler({
          req: {} as never,
          res: {} as never,
          url: new URL(`http://localhost${path}`),
          path: path.split("?")[0],
          method,
          auth: { kind: "loopback" } as never,
          json: (_res, s, b) => {
            status = s;
            payload = b as Record<string, unknown>;
          },
          readBody: async () => body ?? {},
        } as never);
        return { status, payload };
      };

      const postEnt = await call("POST", "/api/sidebar-sections", { name: "Phòng Kinh Doanh & Chốt Hợp Đồng", botIds: [personalBot.id] });
      expect(postEnt.status).toBe(403);
      expect(postEnt.payload?.code).toBe("ENTERPRISE_VIP_REQUIRED");

      const postPersonal = await call("POST", "/api/sidebar-sections", { name: "Học tập", botIds: [personalBot.id] });
      expect(postPersonal.status).toBe(200);

      const patchEnt = await call("PATCH", "/api/sidebar-sections?section=H%E1%BB%8Dc%20t%E1%BA%ADp", { name: "Vùng 3" });
      expect(patchEnt.status).toBe(403);
      expect(patchEnt.payload?.code).toBe("ENTERPRISE_VIP_REQUIRED");

      const moveOut = await call("POST", "/api/sidebar-sections", { name: "", botIds: [entBot.id] });
      expect(moveOut.status).toBe(200);
      expect(store.bot(entBot.id)?.section).toBeUndefined();
      expect(store.bot(entBot.id)?.zone).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe("Pass-4 regressions: backup restore & AI Chief team-setup VIP gating", () => {
  it("blocks Starter/Personal openmaus.backup restore containing Enterprise 7-Zone sections and blocks AI Chief proposing Enterprise 7-Zone teams", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rai2-pass4-"));
    try {
      configureRai2Entitlement({
        dataDir: tmp,
        env: {
          OMB_RAI2_TENANT: "1",
          OMB_SIGNIN_TENANT_URL: "https://app.rai2.si",
          OMB_SIGNIN_TENANT_SLUG: "u-starter-pass4",
          OMB_SIGNIN_TENANT_TOKEN: "tok",
        },
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            planId: "starter",
            planName: "RAI² Personal (Cá Nhân)",
            entitlement: "paid",
            enterpriseAccess: false,
            paidThrough: Date.now() + 86_400_000,
            trialThrough: 0,
          }),
        })) as unknown as typeof fetch,
      });
      await refreshRai2Entitlement(true);

      const store = new Store(tmp);
      const sel = { instanceId: "anthropic", model: "claude-sonnet-4-5" };
      const chief = store.createBot({ name: "My Chief", modelSelection: sel });
      store.patchBot(chief.id, { chiefOfStaff: true });

      // 1. openmaus.backup containing Enterprise section -> 403 ENTERPRISE_VIP_REQUIRED
      const teamRoutes = createTeamRoutes({
        store,
        cfg: { mcpServers: {} },
        dataDir: tmp,
        routines: () => ({ create: () => ({ id: "r1" }), list: () => [], remove: () => {} }) as never,
        orgLibrary: () => null,
        defaultSelection: async () => sel,
        publicBot: (b) => b as never,
        groupWithThread: (g) => g as never,
        broadcast: () => {},
        packageImportDeps: () => ({}) as never,
        validateBotCwd: () => ({ ok: true, cwd: undefined }),
      } as never);

      let status = 0;
      let payload: Record<string, unknown> | null = null;
      await teamRoutes({
        req: {} as never,
        res: {} as never,
        url: new URL("http://localhost/api/teams/import?mode=add"),
        path: "/api/teams/import",
        method: "POST",
        auth: { kind: "loopback" } as never,
        json: (_res, s, b) => {
          status = s;
          payload = b as Record<string, unknown>;
        },
        readBody: async () => ({
          format: "openmaus.backup",
          version: 1,
          bots: [{ key: "b1", name: "Leaked", section: "Phòng Kinh Doanh & Chốt Hợp Đồng", tasks: [] }],
          groups: [],
        }),
      } as never);
      expect(status).toBe(403);
      expect((payload as { code?: string } | null)?.code).toBe("ENTERPRISE_VIP_REQUIRED");

      // 2. AI Chief proposing an Enterprise 7-Zone team on Starter plan -> 403 ENTERPRISE_VIP_REQUIRED
      const setup = new TeamSetupRequestService({
        store: store as never,
        maxBots: 50,
        teams: () => store.sections,
        hasTeamAuthority: () => true,
        canPersist: () => ({ ok: true }),
        validateModel: () => null,
        targetBusy: () => false,
        ownsThread: () => true,
        deleteBot: async () => {},
      });

      expect(() =>
        setup.propose({
          botId: chief.id,
          threadId: chief.threadId,
          plan: {
            reason: "Tạo phòng kinh doanh Enterprise",
            newTeams: ["Phòng Kinh Doanh & Chốt Hợp Đồng"],
            operations: [
              { action: "create", key: "sales1", fields: { name: "Bot Sales", section: "Phòng Kinh Doanh & Chốt Hợp Đồng" } },
            ],
          },
        }),
      ).toThrow(/Enterprise VIP/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe("Pass-5 regression: expired cached trial/VIP fails closed immediately", () => {
  it("revokes enterpriseAccess immediately when cached paidThrough/trialThrough is in the past", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "rai2-pass5-expiry-"));
    try {
      configureRai2Entitlement({
        dataDir: tmp,
        env: {
          OMB_RAI2_TENANT: "1",
          OMB_SIGNIN_TENANT_URL: "https://app.rai2.si",
          OMB_SIGNIN_TENANT_SLUG: "u-expired-trial",
          OMB_SIGNIN_TENANT_TOKEN: "tok",
        },
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            planId: "trial",
            planName: "Dùng Thử 14 Ngày",
            entitlement: "trial",
            enterpriseAccess: true,
            paidThrough: 0,
            trialThrough: Date.now() - 60_000, // expired 1 minute ago
          }),
        })) as unknown as typeof fetch,
      });
      await refreshRai2Entitlement(true);
      const snap = getRai2EntitlementSnapshot();
      expect(snap.enterpriseAccess).toBe(false);
      expect(snap.entitlement).toBe("inactive");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});


describe("Pass-6 OpenAI-grade security regressions: Unicode smuggling & cross-mode peer exfiltration firewall", () => {
  it("blocks Unicode NFD, zero-width space, double-space, and lowercase smuggling in Enterprise section names", () => {
    const variants = [
      "Phòng Kinh Doanh & Chốt Hợp Đồng".normalize("NFD"),
      "phòng kinh doanh & chốt hợp đồng",
      "Phòng  Kinh   Doanh  &  Chốt Hợp Đồng",
      "Phòng\u200B Kinh Doanh & Chốt Hợp Đồng",
      "Vùng 3".normalize("NFD"),
      "vùng   3",
      "\uFEFFzone_3_sales",
    ];
    for (const v of variants) {
      expect(isEnterpriseBotRequest({ section: v }), `must detect smuggled Enterprise section: ${JSON.stringify(v)}`).toBe(true);
    }
    expect(isEnterpriseBotRequest({ section: "Học tập".normalize("NFD") })).toBe(false);
  });

  it("blocks implicit Personal -> Enterprise peer delegation while permitting Personal <-> Personal, Enterprise <-> Enterprise, and explicit allow-list", () => {
    const personalA = { id: "bot-p1", name: "Diary Bot", section: "Cá nhân" };
    const personalB = { id: "bot-p2", name: "Study Bot", section: "Học tập" };
    const entSales = { id: "rai-quote", name: "RAI Quote", section: "Phòng Kinh Doanh & Chốt Hợp Đồng", zone: 3 };
    const entFinance = { id: "rai-margin", name: "RAI Margin", section: "Phòng Tài Chính & Bảo Vệ Dòng Tiền", zone: 6 };

    // Personal -> Enterprise blocked by default (prevents indirect prompt injection exfiltration of Context Vault)
    expect(peerAllowed(personalA, entSales)).toBe(false);
    expect(canReach(personalA, entSales)).toBe(false);
    expect(reachRefusal(personalA, entSales)).toContain("isolated from Personal bot");

    // Personal -> Personal allowed
    expect(canReach(personalA, personalB)).toBe(true);

    // Enterprise -> Enterprise allowed
    expect(canReach(entSales, entFinance)).toBe(true);

    // Explicit owner opt-in allow-list in `from.peers` still works
    const bridgedPersonal = { ...personalA, peers: [entSales.id] };
    expect(canReach(bridgedPersonal, entSales)).toBe(true);
  });
});
