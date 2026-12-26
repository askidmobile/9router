import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-catalog-"));
vi.stubEnv("DATA_DIR", dir);
vi.stubGlobal("_dbAdapter", undefined);
vi.stubGlobal("__routerCatalogPool", undefined);

afterEach(() => {
  globalThis._dbAdapter?.instance?.close?.();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("обновляет один каталог за раз и не отдаёт список отключённого аккаунта другому", async () => {
  const { createProviderConnection, updateProviderConnection } = await import("@/lib/db/repos/connectionsRepo.js");
  const { getProviderCatalog } = await import("@/lib/modelCatalog/sync.js");
  const first = await createProviderConnection({ provider: "openai", authType: "apikey", apiKey: "test-a", name: "A", priority: 1 });
  await createProviderConnection({ provider: "openai", authType: "apikey", apiKey: "test-b", name: "B", priority: 2 });
  await import("@/lib/modelCatalog/discovery.js");
  const load = vi.fn(async (_, options) => {
    const model = new Headers(options.headers).get("authorization") === "Bearer test-a" ? "model-a" : "model-b";
    return Response.json({ data: [{ id: model }] });
  });
  vi.stubGlobal("fetch", load);

  const requests = await Promise.all([getProviderCatalog("openai"), getProviderCatalog("openai")]);
  expect(requests[0].models.map(m => m.id)).toEqual(["model-a"]);
  expect(requests[1]).toEqual(requests[0]);
  expect(await getProviderCatalog("openai")).toEqual(requests[0]);
  expect(load).toHaveBeenCalledTimes(1);

  load.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
  const stale = await getProviderCatalog("openai", true);
  expect(stale.models).toEqual(requests[0].models);
  expect(stale.warning).toBeTruthy();
  await updateProviderConnection(first.id, { isActive: false });
  expect((await getProviderCatalog("openai")).models.map(m => m.id)).toEqual(["model-b"]);
  expect(load).toHaveBeenCalledTimes(3);
});
