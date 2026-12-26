// Resolve valid thinking levels per model — drives UI level picker (suffix "model(level)").
// Reuses capabilities.js (thinkingFormat/canDisable) so this file only maps format→levels (DRY).
import { AG_HELIUM_LEVELS } from "../config/models.js";
import { getCapabilitiesForModel } from "./capabilities.js";
import { matchPattern } from "./pricing.js";
import { resolveKiroEffortPath } from "../config/kiroConstants.js";
import PROVIDERS from "./registry/index.js";
import { getProviderModels } from "../config/providerModels.js";
import { resolveProviderAlias } from "../services/model.js";
import {
  getStaticCodeBuddyThinkingLevels,
  normalizeCodeBuddyProvider,
} from "./codebuddyCatalog.js";

// Live per-model effort sets (CodeBuddy product-config supportedEfforts) are
// pushed in from the server, mirroring capabilities.js's source hooks.
let providerThinkingLevelsSource = null;

export function setProviderThinkingLevelsSource(source) {
  providerThinkingLevelsSource = source;
  if (typeof globalThis !== "undefined") globalThis.__9rProviderThinkingLevelsSource = source;
}

function getProviderThinkingLevelsSource() {
  if (typeof globalThis === "undefined") return providerThinkingLevelsSource;
  return globalThis.__9rProviderThinkingLevelsSource || null;
}

export const REASONING_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

// Shared level sets (deduped) — verified against provider docs + wire in thinkingUnified.applyFormat.
const L = {
  base: ["none", "low", "medium", "high"],                          // qwen, step, hunyuan, gemini-budget
  onOff: ["none", "thinking"],                                      // zai (binary), minimax (adaptive)
  zaiEffort: ["none", "low", "high", "max"],                        // newer GLM models accept explicit effort
  openai: ["none", "minimal", "low", "medium", "high", "xhigh"],    // GPT-5.x / o-series (no "max")
  levelMax: ["none", "low", "medium", "high", "max"],               // kimi
  budgetX: ["none", "low", "medium", "high", "xhigh", "max"],       // claude-budget, claude-adaptive
  gemini: ["minimal", "low", "medium", "high"],                     // gemini-3 thinkingLevel (no disable)
  hiMax: ["none", "high", "max"],                                   // deepseek (low/med→high, xhigh→max)
};

// thinkingFormat → valid selectable levels (source of truth for UI options).
const FORMAT_LEVELS = {
  openai: L.openai,
  "claude-adaptive": L.budgetX,
  "claude-budget": L.budgetX,
  "gemini-level": L.gemini,
  "gemini-budget": L.base,
  zai: L.onOff,
  qwen: L.base,
  kimi: L.levelMax,
  deepseek: L.hiMax,
  minimax: L.onOff,
  hunyuan: L.base,
  step: L.base,
  nous: L.base,
};

const CODEX_GPT_5_6_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

// Provider-specific wire enums. OpenRouter accepts literal max in addition to
// OpenAI's normal xhigh ceiling.
const PROVIDER_THINKING_LEVELS = {
  openrouter: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
};

// Provider-format levels keyed by registry transport.thinkingFormat — used when
// the provider overrides the model-native format (same precedence as
// thinkingUnified.resolveFormat: provider > capability).
const PROVIDER_FORMAT_LEVELS = {
  refuseless: ["none", "low", "high", "max"],
  tokenrouter: ["low", "medium", "high", "xhigh", "max"],
};
// Opus/Sonnet 4.6 lack xhigh (Anthropic + Kiro docs) — keep the 4-level+max set.
const CLAUDE_NO_XHIGH = ["none", "low", "medium", "high", "max"];

const AG_CLAUDE_5_5_LEVELS = ["low", "medium", "high", "max"];
// Model-name pattern overrides (glob, first match wins) — more precise than format default.
const PATTERN_THINKING = [
  { provider: "antigravity", pattern: "*gemini-helium*", levels: AG_HELIUM_LEVELS },
  { pattern: "*gemini-helium*", levels: [...L.gemini, "xhigh"] },
  // Gemini 4 Neon & Hydrogen support xhigh in addition to low/medium/high (no minimal/none).
  { pattern: "*gemini-4-neon*", levels: ["low", "medium", "high", "xhigh"] },
  { pattern: "*gemini-4-hydrogen*", levels: ["low", "medium", "high", "xhigh"] },
  // Gemini 4 (Argon, Carbon) rejects "minimal" with 400 — LOW is the floor; cannot disable thinking.
  { pattern: "*gemini-4*", levels: ["low", "medium", "high"] },
  // Antigravity Claude 5.5 supports low, medium, high, max (no xhigh, no none).
  { provider: "antigravity", pattern: "*claude*sonnet-5-5*", levels: AG_CLAUDE_5_5_LEVELS },
  { provider: "antigravity", pattern: "*claude*sonnet-5.5*", levels: AG_CLAUDE_5_5_LEVELS },
  { provider: "antigravity", pattern: "*claude*opus-5-5*", levels: AG_CLAUDE_5_5_LEVELS },
  { provider: "antigravity", pattern: "*claude*opus-5.5*", levels: AG_CLAUDE_5_5_LEVELS },
  { pattern: "*claude*4.6*", levels: CLAUDE_NO_XHIGH },
  { pattern: "*claude*4-6*", levels: CLAUDE_NO_XHIGH },
  { provider: "codex", pattern: "*gpt-6*", levels: CODEX_GPT_5_6_LEVELS },
  { provider: "codex", pattern: "*gpt-5.6-sol*", levels: [...CODEX_GPT_5_6_LEVELS, "ultra"] },
  { provider: "codex", pattern: "*gpt-5.6-terra*", levels: [...CODEX_GPT_5_6_LEVELS, "ultra"] },
  { provider: "codex", pattern: "*gpt-5.6-luna*", levels: CODEX_GPT_5_6_LEVELS },
  { pattern: "*codex*", levels: ["low", "medium", "high", "xhigh"] }, // codex cannot disable thinking
  // TokenRouter free-tier qwen rejects "high"/"max" — upstream enum is low/medium/xhigh
  // (400: "reasoning_effort must be low, medium, or xhigh").
  { provider: "tokenrouter", pattern: "*qwen3.8-max-free*", levels: ["low", "medium", "xhigh"] },
  // OpenCode Free (oc) MiMo rides the same OpenRouter-backed route as the rest of
  // that lane and takes the full OpenAI effort enum verbatim (probed live: all
  // seven values 200, anything else 400 "Invalid option"), so it owns the entry
  // ahead of the unqualified *mimo*v2.6* one below — that one describes Xiaomi's
  // own API, and its [none..xhigh] set would make max unreachable here (the
  // deepseek wire branch clamps max→high when the declared set lacks it).
  { provider: "opencode", pattern: "*mimo*v2.6*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  { pattern: "*mimo*v2.6*", levels: ["none", "low", "medium", "high", "xhigh"] },
  // Muse Ember lists minimal/low/medium/high/xhigh/max in both lanes that serve it:
  // OpenCode Go (console API reasoning.effort) and OpenRouter (models.dev). Provider-qualified
  // rows first — first-match-wins means the unqualified row below must not shadow them.
  { provider: "opencode-go", pattern: "*muse-ember*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  { provider: "openrouter", pattern: "*muse-ember*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  { pattern: "*muse-ember*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  // mimo-v2.5-pro on opencode-go rejects reasoning_effort "max" (probed live); v2.5 accepts it.
  { pattern: "*mimo*v2.5-pro*", levels: ["none", "low", "medium", "high", "xhigh"] },
  // DeepSeek v4.* (Alibaba MaaS, probed live): effort low|medium|high|xhigh|max
  // all 200 via output_config.effort; "none" is a 400 on the anthropic route
  // (disable thinking instead). none kept for the picker = disable.
  // ⚠️ The codebuddy-cn exact ids below MUST stay above this unqualified glob —
  // PATTERN_THINKING is first-match-wins, so a later provider-qualified entry
  // would never fire for dotted ids like deepseek-v4.1-flash.
  { provider: "codebuddy-cn", pattern: "deepseek-v4-pro",     levels: ["low", "high", "xhigh"] },
  { provider: "codebuddy-cn", pattern: "deepseek-v4.1-flash", levels: ["low", "high", "max"] },
  // OpenCode Zen free tier (oc / ocz) — the free id of the same v4.1-flash model
  // publishes low|high|max as well, and unlike DeepSeek's own API the upstream
  // forwards the level verbatim (no low→high collapse). The generic
  // *deepseek-v4.* glob below would advertise medium/xhigh, which the model does
  // not serve, so this entry MUST stay above it.
  { pattern: "*deepseek-v4.1-flash-free*", levels: ["low", "high", "max"] },
  { pattern: "*deepseek-v4.*", levels: ["none", "low", "medium", "high", "xhigh", "max"] },
  // codebuddy-cn per-model effort sets — the server's product-config payload
  // publishes `reasoning.supportedEfforts` per model. The static snapshot in
  // codebuddyModelData.js (and the live refresh) supplies these per model ahead
  // of this table; the rows below remain for legacy ids and as a pattern-level
  // fallback. Models that publish no supportedEfforts (glm-5.1 / kimi-k3-1 /
  // minimax-m3) fall through to the openai format default.
  { provider: "codebuddy-cn", pattern: "glm-5.3",      levels: ["low", "high", "max"] },
  { provider: "codebuddy-cn", pattern: "glm-5.3-flash", levels: ["low", "high", "max"] },
  { provider: "codebuddy-cn", pattern: "glm-5.2",      levels: ["high", "xhigh"] },
  { provider: "codebuddy-cn", pattern: "kimi-k2.8-preview",  levels: ["low", "high", "max"] },
  { provider: "codebuddy-cn", pattern: "hy3",          levels: ["low", "high"] },
  { provider: "codebuddy-cn", pattern: "hy4-preview",  levels: ["high"] },
  // codebuddy-intl rides the same gateway catalog, so its deepseek levels match.
  { provider: "codebuddy-intl", pattern: "deepseek-v4*", levels: ["low", "high", "xhigh"] },
  // Hy4 / Hy4-Flash on the intl gateway. The vendor declares one effort for the
  // family: product.json lists hy4-preview as supportedEfforts ["high"], and the
  // CLI's embedded tencent-tokenhub overlay maps hy4 and hy4-flash to off + high.
  // The gateway answers 200 to any value and clamps silently (probed live
  // 2026-11-25: low/medium/high/xhigh/max all 200, "none" stops reasoning), so
  // the declared set stays authoritative for the picker.
  { provider: "codebuddy-intl", pattern: "hy4",       levels: ["none", "high"] },
  { provider: "codebuddy-intl", pattern: "hy4-flash", levels: ["none", "high"] },
  // DeepSeek v4.* (Alibaba MaaS, probed live): effort low|medium|high|xhigh|max
  // all 200 via output_config.effort; "none" is a 400 on the anthropic route
  // (disable thinking instead). none kept for the picker = disable.
  { pattern: "*deepseek-v4.*", levels: ["none", "low", "medium", "high", "xhigh", "max"] },
  // MiniMax Code (mcode) — adaptive effort via output_config.effort. M3.1
  // always thinks (no none); M3 is switchable with none/high only, per the
  // magpie static catalog. M2.7 pair falls through to the claude-adaptive
  // set minus none (canDisable: false).
  { provider: "minimax-code", pattern: "MiniMax-M3.1*", levels: ["low", "medium", "high", "xhigh", "max"] },
  { provider: "minimax-code", pattern: "MiniMax-M3", levels: ["none", "high"] },
  { provider: "minimax-code-global", pattern: "MiniMax-M3.1*", levels: ["low", "medium", "high", "xhigh", "max"] },
  { provider: "minimax-code-global", pattern: "MiniMax-M3", levels: ["none", "high"] },
];

// OpenAI documents reasoning.effort "max" for GPT-5.6 and GPT-6 (#5186). The codex rows
// above already carry it; an OpenAI Compatible node serving the same ids gets the same
// set, otherwise the "openai" format list (no max) clamps max to xhigh on the wire.
const OPENAI_MAX_EFFORT_MODEL = /(?:^|\/)gpt-(?:5\.6|6)(?:[.-]|$)/i;
const isOpenAICompatibleNode = (provider) => String(provider || "").startsWith("openai-compatible-");

// Returns valid thinking levels for a model, or null when the model has no reasoning.
export function getThinkingLevels(provider, model, capsOverride = null) {
  const normalizedProvider = normalizeCodeBuddyProvider(provider) || resolveProviderAlias(provider === "ag" ? "antigravity" : provider);
  if (normalizedProvider === "kiro" && resolveKiroEffortPath(model) === null) return null;
  const caps = { ...getCapabilitiesForModel(normalizedProvider, model), ...(capsOverride || {}) };
  if (!caps.reasoning) return null;
  if (Array.isArray(caps.reasoningLevels)) {
    return REASONING_EFFORT_LEVELS.filter((level) => caps.reasoningLevels.includes(level));
  }
  const baseId = String(model || "").replace(/\([^()]+\)\s*$/, "");
  const modelLevels = normalizedProvider === "codex"
    ? getProviderModels("cx").find((entry) => entry.id === baseId)?.thinkingLevels
    : null;
  const isCodeBuddy = Boolean(normalizeCodeBuddyProvider(normalizedProvider));
  const liveLevels = isCodeBuddy
    ? (getProviderThinkingLevelsSource()?.getLevels(normalizedProvider, model)
      || getProviderThinkingLevelsSource()?.getLevels(normalizedProvider, baseId))
    : null;
  const staticLevels = isCodeBuddy
    ? getStaticCodeBuddyThinkingLevels(normalizedProvider, baseId)
    : null;
  const hit = PATTERN_THINKING.find((entry) =>
    (
      !entry.provider
      || entry.provider === normalizedProvider
      || (entry.provider === "codebuddy-cn" && normalizedProvider === "codebuddy-intl")
      || (entry.provider === "codebuddy-intl" && normalizedProvider === "codebuddy-cn")
    )
    && matchPattern(entry.pattern, model)
  );
  const providerFmt = PROVIDERS.find((p) => p.id === normalizedProvider)?.transport?.thinkingFormat;
  const formatLevels = caps.thinkingFormat === "zai" && caps.thinkingEffortSupported
    ? L.zaiEffort : FORMAT_LEVELS[caps.thinkingFormat];
  let levels = modelLevels
    || (Array.isArray(liveLevels) && liveLevels.length ? liveLevels : null)
    || (normalizedProvider === "codebuddy-intl" && ["hy4", "hy4-flash"].includes(baseId) ? ["none", "high"] : null)
    || staticLevels
    || caps.thinkingLevels
    || hit?.levels
    || (isOpenAICompatibleNode(normalizedProvider) && OPENAI_MAX_EFFORT_MODEL.test(baseId) ? CODEX_GPT_5_6_LEVELS : null)
    || PROVIDER_THINKING_LEVELS[normalizedProvider] || PROVIDER_FORMAT_LEVELS[providerFmt] || formatLevels || L.base;
  if (caps.thinkingCanDisable === false) levels = levels.filter((l) => l !== "none");
  return levels;
}

// Levels a client may ask a combo for: the ones every member serves. Empty when the
// combo does not reason or any member publishes no set — then there is nothing safe
// to advertise and the client keeps its own default. `capsOverrides` and
// `aliasCandidates` are the same inputs the conservative caps are resolved with;
// `nestedModels` maps a slash-less member to the models of the combo it names.
export function getComboThinkingLevels(models, capsOverrides = {}, options = {}) {
  const seen = new Set();
  let shared = null;
  const walk = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      const modelStr = typeof item === "string" ? item : item?.id || item?.model || "";
      if (!modelStr) continue;
      const slash = modelStr.indexOf("/");
      const provider = slash > 0 ? modelStr.slice(0, slash) : "";
      const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
      // A slash-less member is a nested combo: intersect its own members.
      if (slash <= 0) {
        if (!options.nestedModels || seen.has(modelStr)) continue;
        seen.add(modelStr);
        walk(options.nestedModels(modelStr));
        continue;
      }
      let override = null;
      for (const key of [`${provider}|${model}`, ...(options.aliasCandidates?.(provider, model) || [])]) {
        if (capsOverrides[key]) { override = capsOverrides[key]; break; }
      }
      const levels = getThinkingLevels(provider, model.replace(/\([^()]+\)\s*$/, ""), override);
      if (!levels) { shared = []; continue; }
      shared = shared ? shared.filter((level) => levels.includes(level)) : [...levels];
    }
  };
  walk(models);
  return shared || [];
}
