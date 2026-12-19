// Persistent pool storage for grok-web / grok-console accounts.
// Uses Magpie's plugin-auth.json via client.auth.set/remove when running in the
// plugin host, with an atomic 0600 file fallback for tests/CLI helpers.
// Only keys belonging to POOL_PROVIDERS are ever read or written here; the
// existing `grok` / `grok#...` accounts owned by @magpie-community/opencode-grok-auth
// are never touched by this module.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { POOL_PROVIDERS, isProviderKey, providerOfKey, slotFor, safeErrorMessage, hashSso } from "./common.mjs";

export function configRoot() {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function pluginAuthPath() {
  return join(configRoot(), "magpie", "plugin-auth.json");
}

export function readPluginAuth(file = pluginAuthPath()) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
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
  return String(auth?.metadata?.email || auth?.accountId || auth?.email || "").trim();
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
        lastError: typeof md.lastError === "string" ? md.lastError.slice(0, 200) : "",
      };
    });
}

export function findAccountByEmail(provider, email, file = pluginAuthPath()) {
  const want = String(email || "").trim().toLowerCase();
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
    accountId: email || existing?.accountId || "Grok",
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
  const email = String(record.email || "").trim().toLowerCase();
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
  const key = existingKey || keyForNew(provider, email, sso, all);
  if (!isPoolKey(provider, key)) throw new Error("refusing to write outside the provider's pool");
  const body = buildAccountBody({
    provider,
    email,
    sso,
    userId: record.userId || "",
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
  return { key, updated: !!existingKey };
}

export async function removeAccount(client, provider, key, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
  if (client?.auth?.remove) {
    await client.auth.remove({ path: { id: key } });
  } else {
    const all = readPluginAuth(file);
    if (!(key in all)) return { removed: false };
    delete all[key];
    writePluginAuth(all, file);
  }
  return { removed: true };
}

export async function setAccountDisabled(client, provider, key, disabled, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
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
}

export async function updateAccountByKey(client, provider, key, patchMetadata, { file = pluginAuthPath() } = {}) {
  if (!isPoolKey(provider, key)) throw new Error("invalid pool account key");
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
}

export function applySafeError(err) {
  return safeErrorMessage(err);
}
