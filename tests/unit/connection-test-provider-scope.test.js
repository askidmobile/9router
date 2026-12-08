/**
 * Регрессия: проба CodeBuddy и Qoder ссылалась на переменную `provider`, которой
 * в testApiKeyConnection нет, — любая проверка такого подключения падала с
 * «provider is not defined» даже при рабочем ключе. Тест исполняет пробу, а не
 * читает исходник (codebuddy-apikey-test-probe.test.js смотрит только текст).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const connections = vi.hoisted(() => ({
  "conn-intl": { id: "conn-intl", provider: "codebuddy-intl", authType: "apikey", apiKey: "k-intl", providerSpecificData: {} },
  "conn-cn": { id: "conn-cn", provider: "codebuddy-cn", authType: "apikey", apiKey: "k-cn", providerSpecificData: {} },
  "conn-qoder": { id: "conn-qoder", provider: "qoder", authType: "apikey", apiKey: "pt-abc", providerSpecificData: {} },
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnectionById: async (id) => connections[id] || null, updateProviderConnection: vi.fn() }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: vi.fn() }));

const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");

describe("connection test — provider scope in API-key probes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["conn-intl", "codebuddy.ai"],
    ["conn-cn", "tencent.com"],
    ["conn-qoder", "openapi.qoder.sh"],
  ])("%s probes its own endpoint with a valid key", async (id, host) => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await testSingleConnection(id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(host);
    expect(result.valid).toBe(true);
    expect(result.error).toBeNull();
  });

  it.each([["conn-intl"], ["conn-cn"], ["conn-qoder"]])("%s reports a refused key as invalid, not as a crash", async (id) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 401 })));
    const result = await testSingleConnection(id);
    expect(result.valid).toBe(false);
    expect(result.error).not.toMatch(/is not defined/);
  });
});
