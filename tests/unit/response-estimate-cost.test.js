import { describe, expect, it } from "vitest";
import { createResponseMetadata } from "../../open-sse/utils/responseMetadata.js";

const rates = { input: 2, output: 4 };
const rawUsage = { prompt_tokens: 100, completion_tokens: 10 };
const estimate = { prompt_tokens: 3000, completion_tokens: 50, total_tokens: 3050, estimated: true };
const ownCost = (pricing, prompt, completion) => prompt * pricing.input / 1e6 + completion * pricing.output / 1e6;

describe("createResponseMetadata: цена и стоимость", () => {
  it("resolvePricing с тарифом Rates даёт source pricing", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", resolvePricing: () => rates });
    metadata.observe({ usage: rawUsage });
    const { cost, cost_details } = metadata.cost();
    expect(cost).toBeCloseTo(ownCost(rates, 100, 10), 12);
    expect(cost_details).toMatchObject({ source: "pricing", estimated: true });
  });

  it("resolvePricing с {pricing, source: models.dev} помечает источник", () => {
    const fallback = { pricing: { input: 0.5, output: 2 }, source: "models.dev" };
    const metadata = createResponseMetadata({ provider: "p", model: "m", resolvePricing: () => fallback });
    metadata.observe({ usage: rawUsage });
    const { cost, cost_details } = metadata.cost();
    expect(cost).toBeCloseTo(ownCost(fallback.pricing, 100, 10), 12);
    expect(cost_details).toMatchObject({ source: "models.dev", estimated: true });
  });

  it("resolvePricing без цены даёт null / unavailable", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", resolvePricing: () => null });
    metadata.observe({ usage: rawUsage });
    expect(metadata.cost()).toMatchObject({ cost: null, cost_details: { source: "unavailable" } });
  });

  it("своя цена выигрывает у models.dev при любом порядке id", () => {
    const own = { pricing: { input: 10, output: 20 }, source: "pricing" };
    const fallback = { pricing: { input: 1, output: 2 }, source: "models.dev" };

    // Настроенная модель со своей ценой, апстрим назвал модель с models.dev.
    const configured = createResponseMetadata({
      provider: "p", model: "cfg",
      resolvePricing: id => (id === "cfg" ? own : id === "upstream" ? fallback : null),
    });
    configured.observe({ model: "upstream", usage: rawUsage });
    expect(configured.cost().cost).toBeCloseTo(ownCost(own.pricing, 100, 10), 12);
    expect(configured.cost().cost_details.source).toBe("pricing");

    // Настроенной цены нет (только models.dev), апстрим назвал модель со своей ценой.
    const upstreamOwned = createResponseMetadata({
      provider: "p", model: "cfg2",
      resolvePricing: id => (id === "cfg2" ? fallback : id === "owned" ? own : null),
    });
    upstreamOwned.observe({ model: "owned", usage: rawUsage });
    expect(upstreamOwned.cost().cost).toBeCloseTo(ownCost(own.pricing, 100, 10), 12);
    expect(upstreamOwned.cost().cost_details.source).toBe("pricing");
  });

  it("без estimateCost оценка остаётся без стоимости", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", resolvePricing: () => rates });
    expect(metadata.cost(estimate)).toMatchObject({ cost: null, cost_details: { source: "unavailable" } });
    expect(metadata.cost()).toMatchObject({ cost: null, cost_details: { source: "unavailable" } });
    const envelope = metadata.apply({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { ...estimate } });
    expect(envelope.usage.cost).toBeNull();
    expect(envelope.usage.cost_details.source).toBe("unavailable");
  });

  it("estimateCost считает стоимость оценки без буфера ровно один раз", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", estimateCost: true, resolvePricing: () => rates });
    const { cost, cost_details } = metadata.cost(estimate);
    expect(cost).toBeCloseTo(ownCost(rates, 1000, 50), 12);
    expect(cost_details).toMatchObject({
      source: "pricing", estimated: true,
      billable_tokens: { prompt_tokens: 1000, completion_tokens: 50 },
    });

    // Нулевые заглушки апстрима — не сырой usage: оценка всё ещё источник.
    metadata.observe({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
    expect(metadata.cost({ ...estimate }).cost).toBeCloseTo(ownCost(rates, 1000, 50), 12);

    // Реальный сырой usage перекрывает оценку.
    metadata.observe({ usage: rawUsage });
    expect(metadata.cost({ ...estimate }).cost).toBeCloseTo(ownCost(rates, 100, 10), 12);
  });

  it("estimateCost проставляет стоимость в assignCost через apply", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", estimateCost: true, resolvePricing: () => rates });
    const envelope = metadata.apply({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { ...estimate } });
    expect(envelope.usage.estimated).toBe(true);
    expect(envelope.usage.cost).toBeCloseTo(ownCost(rates, 1000, 50), 12);
    expect(envelope.usage.cost_details).toMatchObject({ source: "pricing", estimated: true });

    // Реальный сырой usage апстрима: стоимость по нему, без пометки estimated.
    metadata.observe({ usage: rawUsage });
    const real = metadata.apply({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { ...rawUsage } });
    expect(real.usage.cost).toBeCloseTo(ownCost(rates, 100, 10), 12);
    expect(real.usage).not.toHaveProperty("estimated", true);
  });

  it("апстримный cost перекрывает расчёт по тарифу даже с оценкой", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", estimateCost: true, resolvePricing: () => rates });
    metadata.observe({ usage: { prompt_tokens: 3000, completion_tokens: 50, cost: 0.42 } });
    const { cost, cost_details } = metadata.cost(estimate);
    expect(cost).toBe(0.42);
    expect(cost_details.source).toBe("provider");
  });

  // Оценка подменяет сырой usage только по opt-in; иначе прежнее правило.
  it("без opt-in сырой usage считается как раньше: кэш-токены при нулевых input/output тарифицируются", () => {
    const withCache = { ...rates, cached: 0.5 };
    const metadata = createResponseMetadata({ provider: "p", model: "m", resolvePricing: () => withCache });
    // Claude message_start: всё вошло в кэш, некэшированного входа и выхода нет.
    metadata.observe({ type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1000 } } });
    expect(metadata.cost().cost).toBeCloseTo(1000 * 0.5 / 1e6, 12);
  });

  it("без opt-in нулевые заглушки дают cost 0, а не null", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", resolvePricing: () => rates });
    metadata.observe({ usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
    expect(metadata.cost().cost).toBe(0);
  });

  it("невалидный счёт апстрима (cost: -1) сырым usage не считается и не перекрывает оценку", () => {
    const metadata = createResponseMetadata({ provider: "p", model: "m", estimateCost: true, resolvePricing: () => rates });
    metadata.observe({ usage: { prompt_tokens: 0, completion_tokens: 0, cost: -1 } });
    expect(metadata.cost(estimate).cost).toBeCloseTo(ownCost(rates, 1000, 50), 12);
  });
});

describe("createResponseMetadata: метка провайдера", () => {
  it("providerLabel попадает в тело (apply) и заголовок", () => {
    const labelled = createResponseMetadata({ provider: "node-uuid", model: "m", providerLabel: "relayfast" });
    const envelope = labelled.apply({ choices: [{ delta: {}, finish_reason: "stop" }] });
    expect(envelope.provider).toBe("relayfast");
    expect(labelled.headers(new Headers()).get("x-9router-provider")).toBe("relayfast");

    const applied = labelled.applyJson({ id: "resp_1", status: "completed" });
    expect(applied.provider).toBe("relayfast");
  });

  it("без providerLabel остаётся внутренний id", () => {
    const metadata = createResponseMetadata({ provider: "node-uuid", model: "m" });
    expect(metadata.apply({ choices: [{ delta: {}, finish_reason: "stop" }] }).provider).toBe("node-uuid");
    expect(metadata.headers(new Headers()).get("x-9router-provider")).toBe("node-uuid");
  });
});

describe("createResponseMetadata: unlabelledCostCurrency", () => {
  it("даёт null даже при estimateCost и известной цене", () => {
    const metadata = createResponseMetadata({
      provider: "numes", model: "m", estimateCost: true, resolvePricing: () => rates,
    });
    expect(metadata.cost(estimate)).toMatchObject({ cost: null, cost_details: { source: "unavailable" } });
    const envelope = metadata.apply({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { ...estimate } });
    expect(envelope.usage.cost).toBeNull();
  });
});
