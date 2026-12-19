// Built-in model catalogs mirrored from chenyme/grok2api:
// backend/internal/infra/provider/web/catalog.go and console/catalog.go.
// Only chat/text models that this plugin can actually serve are exposed.

export const WEB_BASE = "https://grok.com/web/v1";
export const CONSOLE_BASE = "https://console.x.ai/v1";

// Web tiers: basic < super < heavy
export const WEB_TIERS = ["basic", "super", "heavy"];
const WEB_TIER_RANK = { basic: 1, super: 2, heavy: 3 };

export const WEB_CHAT_CATALOG = [
  {
    id: "grok-chat-fast",
    name: "Grok Web Chat Fast",
    mode: "fast",
    minTier: "basic",
    reasoning: false,
    context: 131072,
    output: 16384,
  },
  {
    id: "grok-chat-auto",
    name: "Grok Web Chat Auto",
    mode: "auto",
    minTier: "super",
    reasoning: true,
    context: 131072,
    output: 16384,
  },
  {
    id: "grok-chat-expert",
    name: "Grok Web Chat Expert",
    mode: "expert",
    minTier: "super",
    reasoning: true,
    context: 131072,
    output: 16384,
  },
  {
    id: "grok-chat-heavy",
    name: "Grok Web Chat Heavy",
    mode: "heavy",
    minTier: "heavy",
    reasoning: true,
    context: 131072,
    output: 16384,
  },
];

export const CONSOLE_CHAT_CATALOG = [
  {
    id: "grok-4.3",
    name: "Grok 4.3 (Console)",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    context: 131072,
    maxOutputTokens: 1_000_000,
  },
  {
    id: "grok-4.20-0309-reasoning",
    name: "Grok 4.20 Reasoning (Console)",
    reasoning: true,
    efforts: [],
    context: 131072,
    maxOutputTokens: 1_000_000,
  },
  {
    id: "grok-4.20-0309-non-reasoning",
    name: "Grok 4.20 Non-Reasoning (Console)",
    reasoning: false,
    efforts: [],
    context: 131072,
    maxOutputTokens: 1_000_000,
  },
  {
    id: "grok-4.20-multi-agent-0309",
    name: "Grok 4.20 Multi-Agent (Console)",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    context: 131072,
    maxOutputTokens: 1_000_000,
  },
  {
    id: "grok-4.5",
    name: "Grok 4.5 (Console)",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    context: 131072,
    maxOutputTokens: 1_000_000,
    noSearchTools: true,
  },
  {
    id: "grok-4.7",
    name: "Grok 4.7 (Console)",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    context: 131072,
    maxOutputTokens: 500_000,
  },
  {
    id: "grok-build-0.1",
    name: "Grok Build 0.1 (Console)",
    reasoning: false,
    efforts: [],
    context: 131072,
    maxOutputTokens: 256_000,
  },
];

export function normalizeTier(tier) {
  const t = String(tier || "").trim().toLowerCase();
  return WEB_TIER_RANK[t] ? t : "basic";
}

export function webModelsForTier(tier) {
  const rank = WEB_TIER_RANK[normalizeTier(tier)] || 1;
  return WEB_CHAT_CATALOG.filter((m) => (WEB_TIER_RANK[m.minTier] || 1) <= rank);
}

export function inferWebTier(windows) {
  // mirrors grok2api web/quota.go inferWebTierFromQuota
  let detected = "";
  const rank = { basic: 1, super: 2, heavy: 3 };
  for (const w of windows || []) {
    let c = "";
    if (w.mode === "auto") {
      if (w.total === 7 || w.total === 20) c = "basic";
      else if (w.total === 50) c = "super";
      else if (w.total === 150) c = "heavy";
    } else if (w.mode === "fast") {
      if (w.total === 30) c = "basic";
      else if (w.total === 140) c = "super";
      else if (w.total === 400) c = "heavy";
    } else if (w.mode === "heavy" && w.total > 0) {
      c = "heavy";
    }
    if (c && (!detected || rank[c] < rank[detected])) detected = c;
  }
  return detected || "";
}

export function webModelRows(tier, providerId = "grok-web") {
  const out = {};
  for (const m of webModelsForTier(tier)) {
    out[m.id] = {
      id: m.id,
      providerID: providerId,
      name: m.name,
      api: { id: m.id, url: WEB_BASE, npm: "@ai-sdk/openai-compatible" },
      limit: { context: m.context, output: m.output },
      capabilities: {
        temperature: true,
        reasoning: m.reasoning,
        attachment: false,
        toolcall: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: false,
      },
      variants: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      status: "active",
    };
  }
  return out;
}

export function consoleModelRows(providerId = "grok-console") {
  const out = {};
  for (const m of CONSOLE_CHAT_CATALOG) {
    const variants = {};
    for (const e of m.efforts || []) variants[e] = { reasoningEffort: e };
    out[m.id] = {
      id: m.id,
      providerID: providerId,
      name: m.name,
      api: { id: m.id, url: CONSOLE_BASE, npm: "@ai-sdk/openai" },
      limit: { context: m.context, output: m.maxOutputTokens || 0 },
      capabilities: {
        temperature: true,
        reasoning: !!m.reasoning,
        attachment: true,
        toolcall: true,
        input: { text: true, image: true, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: !!m.reasoning,
      },
      variants,
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      status: "active",
    };
  }
  return out;
}

export function resolveModel(provider, id) {
  const clean = String(id || "").replace(new RegExp(`^${provider}/`), "");
  if (provider === "grok-web") return WEB_CHAT_CATALOG.find((m) => m.id === clean) || null;
  if (provider === "grok-console") return CONSOLE_CHAT_CATALOG.find((m) => m.id === clean) || null;
  return null;
}

export function modelIdOf(provider, id) {
  return String(id || "").replace(new RegExp(`^${provider}/`), "");
}
