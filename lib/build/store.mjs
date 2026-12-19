// Stores converted accounts where @magpie-community/opencode-grok-auth reads
// them, and registers them with Magpie under the grok provider.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLIENT_ID } from "./convert.mjs";
import { normalizeEmail, stableAccountId } from "../common.mjs";

const buildMutationTails = new Map();

async function withBuildMutationLock(fn) {
  const previous = buildMutationTails.get("all") || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  buildMutationTails.set("all", next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (buildMutationTails.get("all") === next) buildMutationTails.delete("all");
  }
}

const SCOPE_KEY = `https://auth.x.ai::${CLIENT_ID}`;

export function configRoot() {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function pluginAuthPath() {
  return join(configRoot(), "magpie", "plugin-auth.json");
}

export function privateHomesRoot() {
  return join(configRoot(), "opencode-grok-auth");
}

function readAuthJson() {
  let raw;
  try {
    raw = readFileSync(pluginAuthPath(), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw new Error("Magpie plugin-auth.json cannot be read");
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid auth shape");
    return parsed;
  } catch {
    throw new Error("Magpie plugin-auth.json is invalid");
  }
}

function isGrokKey(key) {
  return key === "grok" || key.startsWith("grok#");
}

export function listGrokAccounts() {
  const all = readAuthJson();
  return Object.keys(all)
    .filter(isGrokKey)
    .sort((a, b) => (a === "grok" ? -1 : b === "grok" ? 1 : a.localeCompare(b)))
    .map((key) => {
      const v = all[key] || {};
      const home = String(v.refresh || "");
      const accountId = stableAccountId(v.accountId);
      return {
        key,
        email: normalizeEmail(accountId),
        identity: accountId,
        home: home ? home.split("/").slice(-2).join("/") : "",
        expires: Number(v.expires) || 0,
      };
    });
}

function safeEmail(email) {
  return normalizeEmail(email);
}

function slotFromEmail(email) {
  return createHash("sha256").update(email).digest("hex").slice(0, 8);
}

function newHomeDir() {
  const root = privateHomesRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (;;) {
    const name = randomBytes(8).toString("hex").slice(0, 12);
    const dir = join(root, name);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
  }
}

function chooseTarget(record, all = readAuthJson()) {
  const email = safeEmail(record.email);
  let key = "";
  let existing = null;
  if (email) {
    for (const k of Object.keys(all)) {
      if (!isGrokKey(k)) continue;
      const v = all[k];
      if (safeEmail(v?.accountId) === email) {
        key = k;
        existing = v;
        break;
      }
    }
  }
  if (!key) {
    if (!("grok" in all)) key = "grok";
    else {
      let candidate;
      const slot = email ? slotFromEmail(email) : randomBytes(4).toString("hex");
      candidate = `grok#${slot}`;
      for (let i = 0; i < 20 && candidate in all; i++) {
        candidate = `grok#${randomBytes(4).toString("hex")}`;
      }
      key = candidate;
    }
  }
  let home = "";
  const oldHome = typeof existing?.refresh === "string" ? existing.refresh : "";
  if (oldHome && oldHome.startsWith(privateHomesRoot() + "/") && existsSync(oldHome)) {
    home = oldHome;
  }
  if (!home) home = newHomeDir();
  return { key, home };
}

function writeAuthHome(home, record) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const auth = {
    [SCOPE_KEY]: {
      key: record.accessToken,
      auth_mode: "oidc",
      create_time: record.createdAt,
      user_id: record.sub || "",
      email: record.email || "",
      principal_type: "User",
      principal_id: record.sub || "",
      refresh_token: record.refreshToken,
      expires_at: record.expired,
      oidc_issuer: "https://auth.x.ai",
      oidc_client_id: CLIENT_ID,
    },
  };
  const file = join(home, "auth.json");
  writeFileSync(file, JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
}

export async function registerAccount(client, record) {
  if (!client?.auth?.set) throw new Error("Magpie plugin host does not expose auth.set");
  return withBuildMutationLock(async () => {
    const all = readAuthJson();
    const email = safeEmail(record.email);
    if (email) {
      const existing = Object.entries(all).find(([key, value]) => isGrokKey(key) && safeEmail(value?.accountId) === email);
      if (existing) {
        return { key: existing[0], home: String(existing[1]?.refresh || ""), existing: true };
      }
    }
    const { key, home } = chooseTarget(record, all);
    try {
      writeAuthHome(home, record);
      await client.auth.set({
        path: { id: key },
        body: {
          type: "oauth",
          refresh: home,
          access: record.accessToken,
          expires: record.expiresMs,
          accountId: email || stableAccountId(record.sub) || "Grok",
        },
      });
    } catch (err) {
      try { rmSync(home, { recursive: true, force: true }); } catch {}
      throw err;
    }
    return { key, home, existing: false };
  });
}
