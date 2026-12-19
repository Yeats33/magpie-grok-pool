// Clash / mihomo controller helpers for rotating per-account egress nodes.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function configRoot() {
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}

export function loadClashConfig() {
  const file =
    process.env.GROK_POOL_CLASH_CONFIG || join(configRoot(), "magpie", "grok-pool-clash.json");
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || raw.enabled === false) return null;
    if (!raw.api || !raw.proxy || !raw.group) return null;
    return {
      api: String(raw.api).replace(/\/+$/, ""),
      secret: String(raw.secret || ""),
      proxy: String(raw.proxy),
      group: String(raw.group),
    };
  } catch {
    return null;
  }
}

async function apiRequest(cfg, method, path, body) {
  const headers = {};
  if (cfg.secret) headers.Authorization = `Bearer ${cfg.secret}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(cfg.api + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Clash API ${method} ${path} failed: HTTP ${res.status} ${text.slice(0, 120)}`);
  }
  return res;
}

export async function listClashNodes(cfg) {
  const res = await apiRequest(cfg, "GET", "/proxies");
  const data = await res.json();
  const group = data?.proxies?.[cfg.group];
  if (!group || !Array.isArray(group.all)) {
    throw new Error(`Clash 分组未找到: ${cfg.group}`);
  }
  const skip = new Set(["DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE", cfg.group]);
  return group.all
    .map((x) => String(x))
    .filter((x) => x && !skip.has(x) && !/剩余|流量|到期|官网|订阅|过期|重置/.test(x));
}

export async function getClashCurrent(cfg) {
  const res = await apiRequest(cfg, "GET", `/proxies/${encodeURIComponent(cfg.group)}`);
  const data = await res.json();
  return String(data?.now || "");
}

export async function selectClashNode(cfg, name) {
  await apiRequest(cfg, "PUT", `/proxies/${encodeURIComponent(cfg.group)}`, { name });
}

const TZ_RULES = [
  [/香港|HK/i, "Asia/Hong_Kong"],
  [/台湾|台灣|TW/i, "Asia/Taipei"],
  [/新加坡|狮城|SG/i, "Asia/Singapore"],
  [/日本|东京|大阪|JP/i, "Asia/Tokyo"],
  [/韩国|韓國|首尔|KR/i, "Asia/Seoul"],
  [/美国|美國|洛杉矶|US|LA|San|纽约|西雅图/i, "America/Los_Angeles"],
  [/加拿大|CA/i, "America/Toronto"],
  [/英国|英國|伦敦|UK|GB/i, "Europe/London"],
  [/德国|德國|DE/i, "Europe/Berlin"],
  [/法国|法國|巴黎|FR/i, "Europe/Paris"],
  [/俄罗斯|俄羅斯|RU|莫斯科/i, "Europe/Moscow"],
  [/土耳其|TR|伊斯坦布尔/i, "Europe/Istanbul"],
  [/印度|IN/i, "Asia/Kolkata"],
  [/越南|VN/i, "Asia/Ho_Chi_Minh"],
  [/尼日利亚|NG/i, "Africa/Lagos"],
  [/澳大利亚|澳洲|AU|悉尼/i, "Australia/Sydney"],
  [/巴西|BR/i, "America/Sao_Paulo"],
];

export function timezoneForNode(name) {
  const s = String(name || "");
  for (const [re, tz] of TZ_RULES) if (re.test(s)) return tz;
  return "";
}


// Probe all nodes in the selector group against auth.x.ai and return alive ones (fastest first).
export async function testClashNodes(cfg) {
  const url =
    `${cfg.api}/group/${encodeURIComponent(cfg.group)}/delay` +
    `?url=${encodeURIComponent("https://auth.x.ai/")}&timeout=6000`;
  const headers = {};
  if (cfg.secret) headers.Authorization = `Bearer ${cfg.secret}`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Clash delay test failed: HTTP ${res.status}`);
  const data = await res.json();
  return Object.entries(data || {})
    .filter(([, delay]) => typeof delay === "number" && delay > 0)
    .sort((a, b) => a[1] - b[1])
    .map(([name]) => String(name));
}
