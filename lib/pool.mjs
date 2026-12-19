// Persistent pool storage for grok-web / grok-console accounts.
// Uses Magpie's plugin-auth.json via client.auth.set/remove when running in the
// plugin host, with an atomic 0600 file fallback for tests/CLI helpers.
// Only keys belonging to POOL_PROVIDERS are ever read or written here; the
// existing `grok` / `grok#...` accounts owned by @magpie-community/opencode-grok-auth
// are never touched by this module.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { POOL_PROVIDERS, isProviderKey, providerOfKey, slotFor, safeErrorMessage, hashSso, normalizeEmail, stableAccountId } from "./common.mjs";

const mutationTails = new Map();

async function withMutationLock(name, fn) {
  const previous = mutationTails.get(name) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  mutationTails.set(name, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (mutationTails.get(name) === next) mutationTails.delete(name);
  }
}

export class PoolStorageError extends Error {
  constructor(message) {
    super(message);
    this.name = "PoolStorageError";
  }
}

export function configRoot() {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function pluginAuthPath() {
  return join(configRoot(), "magpie", "plugin-auth.json");
}

export function readPluginAuth(file = pluginAuthPath()) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw new PoolStorageError("Magpie plugin-auth.json cannot be read");
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid auth shape");
    return parsed;
  } catch {
    throw new PoolStorageError("Magpie plugin-auth.json is invalid");
  }
}

function writePluginAuth(all, file = pluginAuthPath()) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.grok-pool-${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch {}
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function accountEmail(auth) {
  const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  for (const candidate of [md.email, auth?.email, auth?.accountId]) {
    const email = normalizeEmail(candidate);
    if (email) return email;
  }
  return "";
}

export function accountUserId(auth) {
  const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  return stableAccountId(md.userId || auth?.userId || md.uid || auth?.uid);
}

export function accountSso(auth) {
  return String(auth?.metadata?.sso || "").trim();
}

export function isPoolKey(provider, key) {
  if (!POOL_PROVIDERS.has(provider)) return false;
  if (!isProviderKey(provider, key)) return false;
  // Explicit guard: never treat grok or grok-console/grok-web keys as Build accounts.
  return !(key === "grok" || key.startsWith("grok#"));
}

export function listAccounts(provider, file = pluginAuthPath()) {
  if (!POOL_PROVIDERS.has(provider)) return [];
  const all = readPluginAuth(file);
  return Object.keys(all)
    .filter((k) => isPoolKey(provider, k))
    .sort((a, b) => (a === provider ? -1 : b === provider ? 1 : a.localeCompare(b)))
    .map((key) => {
      const a = all[key] || {};
      const md = a.metadata && typeof a.metadata === "object" ? a.metadata : {};
      return {
        key,
        provider,
        email: accountEmail(a),
        disabled: md.disabled === true,
        tier: typeof md.tier === "string" ? md.tier : "",
        cursorMerged: md.cursorMerged === true,
        createdAt: md.createdAt || "",
        updatedAt: md.updatedAt || "",
        hasSso: !!accountSso(a),
        userId: accountUserId(a),
        lastError: typeof md.lastError === "string" ? md.lastError.slice(0, 200) : "",
        migratedKey: typeof md.migratedKey === "string" ? md.migratedKey : "",
        migratedEmail: typeof md.migratedEmail === "string" ? md.migratedEmail : "",
        migratedAt: typeof md.migratedAt === "string" ? md.migratedAt : "",
      };
    });
}

export function getAccountDetail(key, file = pluginAuthPath()) {
  const provider = providerOfKey(key);
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
  const all = readPluginAuth(file);
  const auth = all[key];
  if (!auth) return null;
  const md = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  return {
    key,
    provider,
    channel: provider === "grok-console" ? "Console" : "Web",
    email: accountEmail(auth),
    userId: accountUserId(auth),
    sso: accountSso(auth),
    disabled: md.disabled === true,
    tier: typeof md.tier === "string" ? md.tier : "",
    cursorMerged: md.cursorMerged === true,
    metadata: md,
  };
}

export function listAllAccounts(file = pluginAuthPath()) {
  return [...listAccounts("grok-web", file), ...listAccounts("grok-console", file)];
}

// Join SSO accounts with the read-only Build list. An account counts as
// migrated when its recorded migratedKey still exists in Build, or another
// Build account carries the same email (case-insensitive).
export function withMigrationStatus(accounts, buildAccounts) {
  const buildKeys = new Set();
  const byEmail = new Map();
  for (const b of Array.isArray(buildAccounts) ? buildAccounts : []) {
    if (!b || typeof b.key !== "string") continue;
    buildKeys.add(b.key);
    const email = String(b.email || "").trim().toLowerCase();
    if (email && !byEmail.has(email)) byEmail.set(email, b.key);
  }
  return (Array.isArray(accounts) ? accounts : []).map((a) => {
    const channel = a.provider === "grok-console" ? "Console" : "Web";
    const recorded = a.migratedKey && buildKeys.has(a.migratedKey) ? a.migratedKey : "";
    const emailKey = a.email ? byEmail.get(String(a.email).trim().toLowerCase()) || "" : "";
    const migratedKey = recorded || emailKey;
    return {
      ...a,
      channel,
      migrated: !!migratedKey,
      migratedKey,
      migratedRecorded: !!recorded,
      migratedByEmail: !recorded && !!emailKey,
      migratedAt: migratedKey ? a.migratedAt || "" : "",
    };
  });
}

export function findAccountByEmail(provider, email, file = pluginAuthPath()) {
  const want = normalizeEmail(email);
  if (!want) return null;
  const all = readPluginAuth(file);
  for (const key of Object.keys(all)) {
    if (!isPoolKey(provider, key)) continue;
    if (accountEmail(all[key]).toLowerCase() === want) return { key, auth: all[key] };
  }
  return null;
}

export function findAccountBySso(provider, sso, file = pluginAuthPath()) {
  const want = hashSso(sso);
  const all = readPluginAuth(file);
  for (const key of Object.keys(all)) {
    if (!isPoolKey(provider, key)) continue;
    const token = accountSso(all[key]);
    if (token && hashSso(token) === want) return { key, auth: all[key] };
  }
  return null;
}

function keyForNew(provider, email, sso, all) {
  const slot = slotFor(provider, email, sso);
  let key = `${provider}#${slot}`;
  for (let i = 0; i < 8 && key in all; i++) {
    key = `${provider}#${slotFor(provider, email || "", sso + ":" + i)}`;
  }
  return key;
}

export function buildAccountBody({
  provider,
  email,
  sso,
  userId = "",
  tier = "",
  cursorMerged = false,
  apiKeyId = "",
  createdAt = "",
  existing = null,
}) {
  const now = new Date().toISOString();
  const prevMd = existing?.metadata && typeof existing.metadata === "object" ? existing.metadata : {};
  return {
    type: "api",
    key: "grok-sso",
    accountId: email || userId || existing?.accountId || "Grok",
    metadata: {
      ...prevMd,
      source: "grok-pool",
      provider,
      email: email || prevMd.email || "",
      sso,
      ...(userId ? { userId } : {}),
      ...(tier ? { tier } : {}),
      cursorMerged: cursorMerged === true || prevMd.cursorMerged === true,
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(createdAt || prevMd.createdAt ? { createdAt: createdAt || prevMd.createdAt } : { createdAt: now }),
      updatedAt: now,
      disabled: false,
    },
  };
}

// Register or update one SSO account. Never writes anything outside provider#... keys.
export async function upsertAccount(client, provider, record, { file = pluginAuthPath() } = {}) {
  if (!POOL_PROVIDERS.has(provider)) throw new Error(`unsupported pool provider: ${provider}`);
  const sso = String(record.sso || "").trim();
  if (!sso) throw new Error("missing SSO token");
  return withMutationLock(`sso:${provider}`, async () => {
    const email = normalizeEmail(record.email);
    const userId = stableAccountId(record.userId);
    const all = readPluginAuth(file);
    let existingKey = "";
    let existingAuth = null;
    if (email) {
      const byEmail = findAccountByEmail(provider, email, file);
      if (byEmail) { existingKey = byEmail.key; existingAuth = byEmail.auth; }
    }
    if (!existingKey) {
      const bySso = findAccountBySso(provider, sso, file);
      if (bySso) { existingKey = bySso.key; existingAuth = bySso.auth; }
    }
    // A duplicate import returns the existing record and never replaces its
    // SSO token with a later concurrent line.
    if (existingKey) return { key: existingKey, updated: true, existing: true };
    const key = keyForNew(provider, email || userId, sso, all);
    if (!isPoolKey(provider, key)) throw new Error("refusing to write outside the provider's pool");
    const body = buildAccountBody({
      provider,
      email,
      sso,
      userId,
      tier: record.tier || "",
      cursorMerged: record.cursorMerged === true,
      apiKeyId: record.apiKeyId || "",
      createdAt: existingAuth?.metadata?.createdAt || "",
      existing: existingAuth,
    });
    if (client?.auth?.set) {
      await client.auth.set({ path: { id: key }, body });
    } else {
      all[key] = body;
      writePluginAuth(all, file);
    }
    return { key, updated: false, existing: false };
  });
}

export async function removeAccount(client, provider, key, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
  return withMutationLock(`sso:${provider}`, async () => {
    if (client?.auth?.remove) {
      await client.auth.remove({ path: { id: key } });
    } else {
      const all = readPluginAuth(file);
      if (!(key in all)) return { removed: false };
      delete all[key];
      writePluginAuth(all, file);
    }
    return { removed: true };
  });
}

export async function setAccountDisabled(client, provider, key, disabled, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
  return withMutationLock(`sso:${provider}`, async () => {
    const all = readPluginAuth(file);
    const current = all[key];
    if (!current) throw new Error("account not found");
    const next = {
      ...current,
      metadata: {
        ...(current.metadata && typeof current.metadata === "object" ? current.metadata : {}),
        disabled: disabled === true,
        updatedAt: new Date().toISOString(),
      },
    };
    // Keep key in exact slot; client.auth.set inside no scope stores under id.
    if (client?.auth?.set) {
      await client.auth.set({ path: { id: key }, body: next });
    } else {
      all[key] = next;
      writePluginAuth(all, file);
    }
    return { key, disabled: disabled === true };
  });
}

export async function markAccountMigrated(client, provider, key, { buildKey, buildEmail = "" }, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
  return updateAccountByKey(client, provider, key, {
    migratedKey: String(buildKey || ""),
    migratedEmail: String(buildEmail || "").trim().toLowerCase(),
    migratedAt: new Date().toISOString(),
  }, { file });
}

export async function updateAccountByKey(client, provider, key, patchMetadata, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
  return withMutationLock(`sso:${provider}`, async () => {
    const all = readPluginAuth(file);
    const current = all[key];
    if (!current) return false;
    const next = {
      ...current,
      metadata: {
        ...(current.metadata && typeof current.metadata === "object" ? current.metadata : {}),
        ...patchMetadata,
        updatedAt: new Date().toISOString(),
      },
    };
    if (client?.auth?.set) await client.auth.set({ path: { id: key }, body: next });
    else {
      all[key] = next;
      writePluginAuth(all, file);
    }
    return true;
  });
}

export function identityOfAccount(account) {
  const email = normalizeEmail(account?.email);
  if (email) return `email:${email}`;
  const userId = stableAccountId(account?.userId);
  if (userId) return `uid:${userId}`;
  return `key:${account?.key || ""}`;
}

const WEB_TIER_RANK = { basic: 1, super: 2, heavy: 3 };

// Aggregate Web/Console credentials that belong to the same logical account
// (same email/identity) into one entry for the page. Underlying provider keys
// stay separate and are listed in `keys` / `channels` for actions.
export function aggregateAccounts(accounts, buildAccounts = []) {
  const withStatus = withMigrationStatus(accounts, buildAccounts);
  const groups = new Map();
  for (const a of withStatus) {
    const id = identityOfAccount(a);
    let g = groups.get(id);
    if (!g) {
      g = {
        id,
        email: a.email || "",
        userId: a.userId || "",
        keys: [],
        providers: [],
        channels: {},
        credentials: [],
        tier: "",
        disabled: false,
        partialDisabled: false,
        migrated: false,
        migratedKey: "",
        migratedAt: "",
        migratedRecorded: false,
        migratedByEmail: false,
      };
      groups.set(id, g);
    }
    g.credentials.push(a);
    g.keys.push(a.key);
    if (!g.providers.includes(a.provider)) g.providers.push(a.provider);
    const channelName = a.provider === "grok-console" ? "console" : "web";
    g.channels[channelName] = {
      key: a.key,
      provider: a.provider,
      label: channelName === "console" ? "Console" : "Web",
      disabled: a.disabled === true,
      tier: a.tier || "",
      cursorMerged: a.cursorMerged === true,
      hasSso: a.hasSso === true,
      createdAt: a.createdAt || "",
      updatedAt: a.updatedAt || "",
      migrated: a.migrated === true,
      migratedKey: a.migratedKey || "",
    };
    if (a.email && !g.email) g.email = a.email;
    if (a.userId && !g.userId) g.userId = a.userId;
    if (a.provider === "grok-web" && a.tier) {
      const cur = WEB_TIER_RANK[g.tier] || 0;
      const next = WEB_TIER_RANK[a.tier] || 0;
      if (next >= cur) g.tier = a.tier;
    }
    if (a.migrated && !g.migrated) {
      g.migrated = true;
      g.migratedKey = a.migratedKey || "";
      g.migratedAt = a.migratedAt || "";
      g.migratedRecorded = a.migratedRecorded === true;
      g.migratedByEmail = a.migratedByEmail === true;
    }
  }
  const out = [...groups.values()].map((g) => {
    const allDisabled = g.credentials.length > 0 && g.credentials.every((c) => c.disabled === true);
    const someDisabled = g.credentials.some((c) => c.disabled === true);
    return {
      ...g,
      channelLabels: Object.values(g.channels).map((c) => c.label),
      disabled: allDisabled,
      partialDisabled: someDisabled && !allDisabled,
    };
  });
  out.sort((a, b) => {
    const ea = String(a.email || "").toLowerCase();
    const eb = String(b.email || "").toLowerCase();
    if (ea !== eb) return ea < eb ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
  return out;
}

export function applySafeError(err) {
  return safeErrorMessage(err);
}
