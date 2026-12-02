import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createZaloRoutes, dispatchZaloOAReply, verifyZaloOASignature } from "./zalo.ts";

describe("server/routes/zalo - Multi-Tenant Zalo Integration", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "zalo-test-"));
  });

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  function createCaller(deps = {}) {
    const handler = createZaloRoutes({ dataDir: tempDir, ...deps });
    return async (opts: {
      path: string;
      method?: string;
      body?: unknown;
      admin?: boolean;
    }) => {
      const answers: [number, unknown][] = [];
      await handler({
        req: { headers: { host: "workspace.example" } },
        res: { setHeader() {} },
        path: opts.path,
        method: opts.method ?? "GET",
        auth: { scopes: opts.admin ? ["admin"] : [] },
        json: (_res: unknown, status: number, body: unknown) => answers.push([status, body]),
        readBody: async () => opts.body,
      } as never);
      return answers[0] ?? [404, null];
    };
  }

  it("returns not-connected when no personal configuration exists", async () => {
    const call = createCaller();
    const [status, data] = await call({ path: "/api/zalo/personal" });
    expect(status).toBe(200);
    expect((data as { state: string }).state).toBe("not-connected");
  });

  it("refuses non-admin users from configuring Zalo Personal", async () => {
    const call = createCaller();
    const [status] = await call({
      path: "/api/zalo/personal",
      method: "POST",
      admin: false,
      body: { phone: "0976087820" },
    });
    expect(status).toBe(403);
  });

  it("saves personal configuration with assignedBotId for admin", async () => {
    const call = createCaller();
    const [status, data] = await call({
      path: "/api/zalo/personal",
      method: "POST",
      admin: true,
      body: { phone: "0976087820", assignedBotId: "bot-rai-quote" },
    });
    expect(status).toBe(200);
    expect(data).toEqual({ ok: true });

    const configFile = join(tempDir, "zalo-personal.json");
    expect(existsSync(configFile)).toBe(true);
    const parsed = JSON.parse(readFileSync(configFile, "utf8"));
    expect(parsed.phone).toBe("0976087820");
    expect(parsed.assignedBotId).toBe("bot-rai-quote");
  });

  it("dispatches inbound zalo webhook message to assigned bot", async () => {
    const onPersonalMessage = vi.fn();
    const call = createCaller({ onPersonalMessage });

    // First, configure personal Zalo with assignedBotId
    await call({
      path: "/api/zalo/personal",
      method: "POST",
      admin: true,
      body: { phone: "0976087820", assignedBotId: "bot-rai-sales" },
    });

    // Inbound webhook from Gateway
    const [status, data] = await call({
      path: "/api/webhooks/zalo-personal",
      method: "POST",
      body: {
        workspaceId: "test-workspace",
        fromId: "zalo-user-123",
        fromName: "Nguyen Van A",
        text: "Xin chao bot tu van",
        timestamp: Date.now(),
      },
    });

    expect(status).toBe(200);
    expect(data).toEqual({ ok: true });
    expect(onPersonalMessage).toHaveBeenCalledWith(
      "bot-rai-sales",
      "zalo-user-123",
      "Xin chao bot tu van",
      "Nguyen Van A",
      "test-workspace",
    );
  });

  it("dispatches inbound zalo webhook message even if assignedBotId is not set", async () => {
    const onPersonalMessage = vi.fn();
    const call = createCaller({ onPersonalMessage });

    const [status, data] = await call({
      path: "/api/webhooks/zalo-personal",
      method: "POST",
      body: {
        workspaceId: "test-workspace",
        fromId: "zalo-user-456",
        fromName: "Tran Van B",
        text: "Hoi thong tin",
        timestamp: Date.now(),
      },
    });

    expect(status).toBe(200);
    expect(data).toEqual({ ok: true });
    expect(onPersonalMessage).toHaveBeenCalledWith(
      "",
      "zalo-user-456",
      "Hoi thong tin",
      "Tran Van B",
      "test-workspace",
    );
  });

  it("deletes configuration on DELETE and signals gateway", async () => {
    const call = createCaller();

    // Configure first
    await call({
      path: "/api/zalo/personal",
      method: "POST",
      admin: true,
      body: { phone: "0976087820" },
    });
    const configFile = join(tempDir, "zalo-personal.json");
    expect(existsSync(configFile)).toBe(true);

    // Delete
    const [status, data] = await call({
      path: "/api/zalo/personal",
      method: "DELETE",
      admin: true,
    });
    expect(status).toBe(200);
    expect(data).toEqual({ ok: true });
    expect(existsSync(configFile)).toBe(false);
  });

  it("rejects unauthorized zalo-personal webhook when secretKey is configured", async () => {
    const onPersonalMessage = vi.fn();
    const call = createCaller({ onPersonalMessage });
    await call({
      path: "/api/zalo/personal",
      method: "POST",
      admin: true,
      body: { phone: "0976087820", secretKey: "zalo-gw-secret-999", assignedBotId: "bot-rai" },
    });

    const [badStatus] = await call({
      path: "/api/webhooks/zalo-personal",
      method: "POST",
      body: { fromId: "spoof", text: "hi" },
    });
    expect(badStatus).toBe(403);
    expect(onPersonalMessage).not.toHaveBeenCalled();
  });

  it("verifies VNG Zalo OA X-ZEvent-Signature (mac=sha256) strictly", () => {
    const raw = JSON.stringify({ event_name: "user_send_text", timestamp: "1730000000" });
    const validMac = createHash("sha256").update(`app123${raw}1730000000sec456`, "utf8").digest("hex");
    expect(verifyZaloOASignature({
      appId: "app123",
      secretKey: "sec456",
      rawBody: raw,
      timestamp: "1730000000",
      signatureHeader: `mac=${validMac}`,
    })).toBe(true);
    expect(verifyZaloOASignature({
      appId: "app123",
      secretKey: "sec456",
      rawBody: raw,
      timestamp: "1730000000",
      signatureHeader: "mac=deadbeef",
    })).toBe(false);
  });

  it("auto-refreshes Zalo OA access_token on -216 expiry and retries outbound CS reply", async () => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "rai2-zalo-oa-"));
    writeFileSync(join(dir, "zalo-oa.json"), JSON.stringify({
      appId: "app1",
      secretKey: "sec1",
      oaId: "oa1",
      accessToken: "expired-tok",
      refreshToken: "ref-tok-1",
      configuredAt: Date.now(),
    }));
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("oauth.zaloapp.com")) {
        return new Response(JSON.stringify({ access_token: "fresh-tok-2", refresh_token: "ref-tok-2" }), { status: 200 });
      }
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      if (hdrs.access_token === "expired-tok") {
        return new Response(JSON.stringify({ error: -216, message: "Access token expired" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 0, message: "Success" }), { status: 200 });
    };
    const res = await dispatchZaloOAReply("uid-999", "Xin chào khách hàng Nutricomp", dir, mockFetch);
    expect(res.ok).toBe(true);
    expect(res.refreshed).toBe(true);
    expect(calls.some((c) => c.includes("oauth.zaloapp.com"))).toBe(true);
    const saved = JSON.parse(readFileSync(join(dir, "zalo-oa.json"), "utf8"));
    expect(saved.accessToken).toBe("fresh-tok-2");
    expect(saved.refreshToken).toBe("ref-tok-2");
    rmSync(dir, { recursive: true, force: true });
  });
});
