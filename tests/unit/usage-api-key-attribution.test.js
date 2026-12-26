import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-"));
  vi.stubEnv("DATA_DIR", tempDir);
  vi.stubGlobal("_dbAdapter", undefined);
  vi.stubGlobal("_recentRing", undefined);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterEach(() => {
  global._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("Usage stats API key attribution", () => {
  it("keeps each image request visible without adding tokens or exposing its key", async () => {
    const entry = {
      provider: "antigravity", model: "gemini-3.1-flash-image", endpoint: "/v1/images/generations",
      timestamp: new Date().toISOString(), apiKey: "local-image-test-key", status: "success", tokens: {},
    };
    await db.saveRequestUsage({ ...entry });
    await db.getActiveRequests();
    await db.saveRequestUsage({ ...entry });
    await db.saveRequestUsage({ ...entry, endpoint: `/api${entry.endpoint}` });
    await db.saveRequestUsage({ ...entry, model: "chat", endpoint: "/v1/chat/completions" });

    const stats = await db.getUsageStats("24h");
    const live = await db.getActiveRequests();
    for (const rows of [stats.recentRequests, live.recentRequests]) {
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.model === entry.model)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(entry.apiKey);
    }
    expect(Object.values(stats.byApiKey).find((row) => row.rawModel === entry.model)).toMatchObject({
      requests: 3, promptTokens: 0, completionTokens: 0, cost: 0,
    });
    const logs = await db.getRecentLogs();
    expect(logs.filter((line) => line.includes(entry.model))).toHaveLength(3);
    expect(logs.join("\n")).not.toContain(entry.apiKey);
  });

  it("keeps the model breakdown for requests without a key consistent across periods", async () => {
    for (const model of ["gpt-4", "gpt-5"]) {
      await db.saveRequestUsage({ provider: "openai", model, tokens: { prompt_tokens: 10, completion_tokens: 5 } });
    }
    for (const period of ["24h", "today", "7d", "all"]) {
      const entries = Object.values((await db.getUsageStats(period)).byApiKey);
      expect(entries.map(entry => entry.rawModel).sort()).toEqual(["gpt-4", "gpt-5"]);
      expect(new Set(entries.map(entry => entry.apiKeyKey)).size).toBe(1);
    }
  });

  it("updates lastUsed for requests without an API key in rolled-up periods", async () => {
    const timestamp = new Date(Date.now() - 86400000).toISOString();
    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      timestamp,
    });
    const entry = Object.values((await db.getUsageStats("7d")).byApiKey)
      .find((item) => item.rawModel === "gpt-4");
    expect(entry?.lastUsed).toBe(timestamp);
  });

  it("не теряет точное время на границе локальных суток", async () => {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const timestamp = midnight.toISOString();
    await db.saveRequestUsage({ provider: "openai", model: "gpt-4", tokens: { input_tokens: 1 }, timestamp });
    const stats = await db.getUsageStats("7d");
    expect(Object.values(stats.byApiKey)[0].lastUsed).toBe(timestamp);
    expect(Object.values(stats.byModel)[0].lastUsed).toBe(timestamp);
  });

  it("keeps colliding masked keys separate without exposing secrets in every period", async () => {
    const apiKeyA = "sk-machine-aaaaaa-11111111";
    const apiKeyB = "sk-machine-bbbbbb-11111111";

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyA,
      tokens: { prompt_tokens: 10, completion_tokens: 5, cost: 0.01, cost_details: { source: "provider" } },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyB,
      tokens: { prompt_tokens: 20, completion_tokens: 10, cost: 0.02, cost_details: { source: "provider" } },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai", model: "gpt-5", connectionId: "c1", apiKey: apiKeyA,
      tokens: { prompt_tokens: 30, completion_tokens: 15, cost: 0.03, cost_details: { source: "provider" } },
    });

    for (const period of ["24h", "today", "7d", "all"]) {
      const stats = await db.getUsageStats(period);
      const apiKeyEntries = Object.values(stats.byApiKey);

      expect(apiKeyEntries).toHaveLength(3);
      expect(JSON.stringify(stats)).not.toContain(apiKeyA);
      expect(JSON.stringify(stats)).not.toContain(apiKeyB);
      expect(new Set(apiKeyEntries.map(entry => entry.apiKeyMasked)).size).toBe(1);
      expect(new Set(apiKeyEntries.map(entry => entry.apiKeyKey)).size).toBe(2);
      const groups = Object.groupBy(apiKeyEntries, entry => entry.apiKeyKey);
      expect(Object.values(groups).map(entries => entries.reduce((sum, entry) => sum + entry.cost, 0)))
        .toEqual(expect.arrayContaining([0.02, 0.04]));
      expect(apiKeyEntries.map(entry => entry.promptTokens).sort((a, b) => a - b)).toEqual([10, 20, 30]);
    }
  });
});
