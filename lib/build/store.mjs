// Stores converted accounts where @magpie-community/opencode-grok-auth reads
// them, and registers them with Magpie under the grok provider.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLIENT_ID } from "./convert.mjs";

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
  try {
    const raw = readFileSync(pluginAuthPath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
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
      return {
        key,
        email: String(v.accountId || ""),
        home: home ? home.split("/").slice(-2).join("/") : "",
        expires: Number(v.expires) || 0,
      };
    });
}

function safeEmail(email) {
  const clean = String(email || "").trim().toLowerCase();
  return clean.includes("@") && clean.length <= 254 ? clean : "";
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

function chooseTarget(record) {
  const email = safeEmail(record.email);
  const all = readAuthJson();
  let key = "";
  let existing = null;
  if (email) {
    for (const k of Object.keys(all)) {
      if (!isGrokKey(k)) continue;
      const v = all[k];
      if (String(v?.accountId || "").trim().toLowerCase() === email) {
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
  const { key, home } = chooseTarget(record);
  writeAuthHome(home, record);
  await client.auth.set({
    path: { id: key },
    body: {
      type: "oauth",
      refresh: home,
      access: record.accessToken,
      expires: record.expiresMs,
      accountId: record.email || record.sub || "Grok",
    },
  });
  return { key, home };
}
