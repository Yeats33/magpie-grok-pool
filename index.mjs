// Magpie community provider plugin: Grok Web + Grok Console SSO pools.
//
// Registers two distinct providers:
//   grok-web     — Grok Web via grok.com SSO cookie (`sso` / `sso-rw`)
//   grok-console — Grok Console via console.x.ai SSO (DPoP + browser fetch)
// plus a sidebar page "Grok 号池" for importing and managing their accounts,
// and a clearly separated "Grok Build 迁移中" tab that keeps the existing
// SSO -> Grok Build OAuth migration into the existing `grok` provider.
import {
  WEB_PROVIDER,
  CONSOLE_PROVIDER,
  PoolError,
  parseImportText,
  parseInputLine,
  safeErrorMessage,
  normalizeEmail,
  stableAccountId,
} from "./lib/common.mjs";
import {
  WEB_BASE,
  CONSOLE_BASE,
  normalizeTier,
  consoleModelRows,
  webModelRows,
} from "./lib/catalog.mjs";
import {
  fetchWebSession,
  fetchWebQuota,
  quotaToUsage,
  validateWebSso,
  handleWebChatFetch,
} from "./lib/web-client.mjs";
import {
  validateConsoleSso,
  handleConsoleResponsesFetch,
} from "./lib/console-client.mjs";
import { startPageService } from "./lib/gui-service.mjs";

// ---------------------------------------------------------------------------
// Page service singleton (both provider plugins share one loopback service)
// ---------------------------------------------------------------------------
let pageServiceStarted = false;
function ensurePageService(ctx, options = {}) {
  if (pageServiceStarted) return;
  pageServiceStarted = true;
  const port = Number(options?.port ?? 37987);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    pageServiceStarted = false;
    throw new Error("Grok 号池: invalid service port");
  }
  startPageService({ port, client: ctx?.client }).catch(async (err) => {
    pageServiceStarted = false;
    try {
      await ctx?.client?.app?.log?.({
        body: {
          service: "grok-pool",
          level: "error",
          message: `page service failed to start: ${safeErrorMessage(err)}`,
        },
      });
    } catch {}
  });
}

export function autoCreateApiKeyEnabled(options = {}, env = process.env) {
  const envAutoCreate = String(env?.GROK_CONSOLE_AUTO_CREATE_API_KEY || "").trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(options, "autoCreateApiKey")) {
    return options.autoCreateApiKey !== false;
  }
  if (Object.prototype.hasOwnProperty.call(options, "provisionApiKey")) {
    return options.provisionApiKey !== false;
  }
  return !["0", "false", "no", "off"].includes(envAutoCreate);
}

async function logInfo(ctx, message, level = "info") {
  try {
    await ctx?.client?.app?.log?.({ body: { service: "grok-pool", level, message } });
  } catch {}
}

// ---------------------------------------------------------------------------
// Shared account helpers
// ---------------------------------------------------------------------------
function metadataFromRecord(provider, record) {
  const now = new Date().toISOString();
  return {
    source: "grok-pool",
    provider,
    email: record.email || "",
    sso: record.sso,
    ...(record.userId ? { userId: record.userId } : {}),
    ...(record.tier ? { tier: record.tier } : {}),
    cursorMerged: record.cursorMerged === true,
    ...(record.apiKeyId ? { apiKeyId: record.apiKeyId } : {}),
    createdAt: now,
    updatedAt: now,
    disabled: false,
  };
}

function successResult(provider, record) {
  return {
    type: "success",
    key: "grok-sso",
    accountId: normalizeEmail(record.email) || stableAccountId(record.userId) || "Grok",
    name: record.email || "Grok",
    metadata: metadataFromRecord(provider, record),
  };
}

async function patchCurrentAuth(client, provider, auth, patch = {}) {
  if (!client?.auth?.set || !auth) return;
  const md = { ...(auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete md[k];
    else md[k] = v;
  }
  md.updatedAt = new Date().toISOString();
  const next = { ...auth, metadata: md };
  if (JSON.stringify(next.metadata) === JSON.stringify(auth.metadata || {})) return;
  await client.auth.set({ path: { id: provider }, body: next });
}

function authMethods(provider, validate) {
  const isWeb = provider === WEB_PROVIDER;
  const label = isWeb ? "粘贴 Grok Web SSO" : "粘贴 Grok Console SSO";
  const message = isWeb
    ? "粘贴 Grok Web SSO（支持 邮箱|密码|sso 行，或直接粘贴 sso token）"
    : "粘贴已关联 Grok Console 的 SSO（支持 邮箱|密码|sso 行，或直接粘贴 sso token）";
  const authorize = async (inputs = {}, { signal } = {}) => {
    try {
      const parsed = parseInputLine(inputs?.sso || inputs?.token || "");
      const sso = parsed.sso;
      if (!sso) return { type: "failed", error: "请粘贴有效的 SSO（格式：账号|密码|sso）" };
      const record = await validate(sso, { signal });
      return successResult(provider, {
        ...record,
        sso,
        email: record.email || parsed.hint || "",
      });
    } catch (err) {
      return { type: "failed", error: safeErrorMessage(err) };
    }
  };
  return {
    provider,
    maxConcurrency: isWeb ? 2 : 1,
    methods: [
      {
        type: "api",
        label,
        labels: { zh: label },
        placeholder: "user@example.com|password|sso=...",
        prompts: [
          {
            type: "password",
            key: "sso",
            message,
            placeholder: "user@example.com|password|sso=...",
            validate: (v) => (parseInputLine(v).sso ? undefined : "请输入有效的 SSO"),
          },
        ],
        authorize,
      },
    ],
    async import(texts, { signal } = {}) {
      const entries = [];
      const seenEmail = new Set();
      const seenSso = new Set();
      for (const text of Array.isArray(texts) ? texts : []) {
        for (const e of parseImportText(text)) {
          const email = String(e.hint || "").trim().toLowerCase();
          if (email && seenEmail.has(email)) continue;
          if (seenSso.has(e.sso)) continue;
          if (email) seenEmail.add(email);
          seenSso.add(e.sso);
          entries.push(e);
        }
      }
      const results = [];
      for (const e of entries.slice(0, 100)) {
        try {
          const record = await validate(e.sso, { signal });
          results.push(successResult(provider, {
            ...record,
            sso: e.sso,
            email: record.email || e.hint || "",
          }));
        } catch (err) {
          results.push({
            type: "failed",
            error: safeErrorMessage(err),
            accountId: e.hint || "",
          });
        }
      }
      return results;
    },
    same(a, b) {
      const ea = normalizeEmail(a?.metadata?.email || a?.email || a?.accountId);
      const eb = normalizeEmail(b?.metadata?.email || b?.email || b?.accountId);
      if (ea || eb) return !!ea && !!eb && ea === eb;
      const ua = stableAccountId(a?.metadata?.userId || a?.userId || a?.metadata?.uid || a?.uid);
      const ub = stableAccountId(b?.metadata?.userId || b?.userId || b?.metadata?.uid || b?.uid);
      if (ua || ub) return !!ua && !!ub && ua === ub;
      const sa = String(a?.metadata?.sso || "");
      const sb = String(b?.metadata?.sso || "");
      if (sa || sb) return !!sa && !!sb && sa === sb;
      return false;
    },
  };
}

// ---------------------------------------------------------------------------
// Grok Web provider
// ---------------------------------------------------------------------------
export const GrokWebPlugin = async (ctx = {}, options = {}) => {
  ensurePageService(ctx, options);
  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[WEB_PROVIDER] ??= {
        name: "Grok Web (SSO)",
        npm: "@ai-sdk/openai-compatible",
        api: WEB_BASE,
        website: "https://grok.com/",
        models: webModelRows("basic", WEB_PROVIDER),
      };
    },
    auth: {
      ...authMethods(WEB_PROVIDER, validateWebSso),
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        return {
          baseURL: WEB_BASE,
          apiKey: "grok-web-sso",
          async fetch(input, init = {}) {
            const current = await getAuth();
            const request = new Request(input, init);
            return handleWebChatFetch(request, current, { signal: init?.signal || request.signal });
          },
        };
      },
      async usage(getAuth) {
        const auth = await getAuth();
        try {
          const sso = String(auth?.metadata?.sso || "").trim();
          if (!sso) return { error: "缺少 Grok Web SSO", windows: [], signIn: "expired" };
          if (auth?.metadata?.disabled === true) return { error: "该账号已停用", windows: [], signIn: "kept" };
          const session = await fetchWebSession(sso, { fresh: true, timeoutMs: 15000 });
          const quota = await fetchWebQuota(sso, { timeoutMs: 15000 });
          const tier = quota.tier || "basic";
          await patchCurrentAuth(ctx?.client, WEB_PROVIDER, auth, {
            email: session.email || auth?.metadata?.email,
            userId: session.userId || auth?.metadata?.userId,
            tier,
            cursorMerged: session.cursorMerged,
          });
          const plan = tier === "heavy" ? "Grok Web Heavy" : tier === "super" ? "Grok Web Super" : "Grok Web Basic";
          return {
            plan,
            user: session.email || auth?.metadata?.email || "Grok Web",
            windows: quotaToUsage(quota),
            signIn: "kept",
          };
        } catch (err) {
          const expired = err?.code === "unauthorized" || err?.status === 401;
          return {
            error: safeErrorMessage(err) || "Grok Web 额度读取失败",
            windows: [],
            signIn: expired ? "expired" : "kept",
          };
        }
      },
    },
    provider: {
      id: WEB_PROVIDER,
      async models(provider, { auth } = {}) {
        const tier = normalizeTier(auth?.metadata?.tier || "basic");
        return webModelRows(tier, WEB_PROVIDER);
      },
    },
  };
};

// ---------------------------------------------------------------------------
// Grok Console provider
// ---------------------------------------------------------------------------
export const GrokConsolePlugin = async (ctx = {}, options = {}) => {
  ensurePageService(ctx, options);
  const autoCreateApiKey = autoCreateApiKeyEnabled(options);
  return {
    async config(cfg) {
      cfg.provider ??= {};
      cfg.provider[CONSOLE_PROVIDER] ??= {
        name: "Grok Console (SSO)",
        npm: "@ai-sdk/openai",
        api: CONSOLE_BASE,
        website: "https://console.x.ai/",
        models: consoleModelRows(CONSOLE_PROVIDER),
      };
    },
    auth: {
      ...authMethods(CONSOLE_PROVIDER, validateConsoleSso),
      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        return {
          baseURL: CONSOLE_BASE,
          apiKey: "grok-console-sso",
          async fetch(input, init = {}) {
            const current = await getAuth();
            const request = new Request(input, init);
            const saveAuth = async (patch = {}) => {
              const latest = (await getAuth()) || current;
              if (!latest) return;
              if (patch.clearApiKey || patch.apiKeyId === "") {
                await patchCurrentAuth(ctx?.client, CONSOLE_PROVIDER, latest, { apiKeyId: null });
              } else {
                const md = {};
                if (patch.apiKeyId) md.apiKeyId = patch.apiKeyId;
                if (patch.teamId) md.teamId = patch.teamId;
                if (Object.keys(md).length) await patchCurrentAuth(ctx?.client, CONSOLE_PROVIDER, latest, md);
              }
            };
            return handleConsoleResponsesFetch(request, current, {
              saveAuth,
              provisionApiKey: autoCreateApiKey,
            });
          },
        };
      },
      async usage(getAuth) {
        const auth = await getAuth();
        const sso = String(auth?.metadata?.sso || "").trim();
        const email = normalizeEmail(auth?.metadata?.email || auth?.accountId) || stableAccountId(auth?.metadata?.userId) || "Grok Console";
        if (!sso) return { error: "缺少 Grok Console SSO", windows: [], signIn: "expired" };
        if (auth?.metadata?.disabled === true) return { error: "该账号已停用", windows: [], signIn: "kept" };
        try {
          const session = await fetchWebSession(sso, { fresh: true, timeoutMs: 15000 });
          if (!session.cursorMerged) return { error: "Grok Console 账号未关联 Console", windows: [], signIn: "expired" };
          await patchCurrentAuth(ctx?.client, CONSOLE_PROVIDER, auth, {
            email: session.email || auth?.metadata?.email,
            userId: session.userId || auth?.metadata?.userId,
            cursorMerged: true,
          });
          return {
            plan: "Grok Console",
            user: session.email || email,
            windows: [],
            signIn: "kept",
          };
        } catch (err) {
          const expired = err?.code === "unauthorized" || err?.status === 401;
          return {
            error: safeErrorMessage(err) || "Grok Console 登录检查失败",
            windows: [],
            signIn: expired ? "expired" : "kept",
          };
        }
      },
    },
    provider: {
      id: CONSOLE_PROVIDER,
      async models() {
        return consoleModelRows(CONSOLE_PROVIDER);
      },
    },
  };
};

