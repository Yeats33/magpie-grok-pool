import { createRequire } from "node:module";
import { handleConsoleResponsesFetch } from "./console-client.mjs";
import {
  CONSOLE_PROVIDER,
  normalizeEmail,
  safeErrorMessage,
} from "./common.mjs";
import {
  accountEmail,
  accountUserId,
  isPoolKey,
  pluginAuthPath,
  readPluginAuth,
} from "./pool.mjs";

const { version } = createRequire(import.meta.url)("../package.json");
const DEFAULT_MODEL = "grok-4.7";
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_QUERY_LENGTH = 2000;
const X_POST_HOSTS = new Set(["x.com", "www.x.com", "twitter.com", "www.twitter.com"]);
const X_POST_PATH = /\/[^/]+\/status\/\d+/i;

const RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: { type: ["string", "null"] },
          author: { type: ["string", "null"] },
          time: { type: ["string", "null"] },
          text: { type: ["string", "null"] },
        },
        required: ["url", "author", "time", "text"],
      },
    },
  },
  required: ["results"],
};

export const X_SEARCH_TOOL = Object.freeze({
  name: "x_search",
  description: "Search public X posts through the selected Grok Console account.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: {
        type: "string",
        description: "Search terms or an X search expression.",
        minLength: 1,
        maxLength: MAX_QUERY_LENGTH,
      },
      from_date: {
        type: "string",
        description: "Optional inclusive lower time bound in ISO 8601 or YYYY-MM-DD.",
      },
      to_date: {
        type: "string",
        description: "Optional inclusive upper time bound in ISO 8601 or YYYY-MM-DD.",
      },
      account: {
        type: "string",
        description: "Optional pooled Console account email or exact provider key.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
      },
    },
    required: ["query"],
  },
});

function errorWithCode(message, code = "invalid_request") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseDate(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const raw = String(value).trim();
  if (!raw || Number.isNaN(Date.parse(raw))) {
    throw errorWithCode(`${label} 必须是 ISO 8601 或 YYYY-MM-DD 日期`);
  }
  return raw;
}

function dateForTool(value) {
  return value ? value.slice(0, 10) : undefined;
}

function normalizeOptions(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw errorWithCode("x_search 参数必须是 JSON 对象");
  }
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query) throw errorWithCode("x_search 需要非空 query");
  if (query.length > MAX_QUERY_LENGTH) {
    throw errorWithCode(`query 不能超过 ${MAX_QUERY_LENGTH} 个字符`);
  }
  const fromDate = parseDate(input.from_date ?? input.from, "from_date");
  const toDate = parseDate(input.to_date ?? input.to, "to_date");
  if (fromDate && toDate && Date.parse(fromDate) > Date.parse(toDate)) {
    throw errorWithCode("from_date 不能晚于 to_date");
  }
  const limit = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw errorWithCode(`limit 必须是 1-${MAX_LIMIT} 的整数`);
  }
  const account = typeof input.account === "string" ? input.account.trim() : "";
  if (account.length > 254) throw errorWithCode("account 过滤条件过长");
  return {
    query,
    fromDate,
    toDate,
    account,
    limit,
  };
}

function consoleAccounts(authFile) {
  const all = readPluginAuth(authFile);
  return Object.keys(all)
    .filter((key) => isPoolKey(CONSOLE_PROVIDER, key))
    .map((key) => {
      const auth = all[key];
      return {
        key,
        auth,
        email: accountEmail(auth),
        userId: accountUserId(auth),
        disabled: auth?.metadata?.disabled === true,
        sso: String(auth?.metadata?.sso || "").trim(),
      };
    })
    .filter((account) => !account.disabled && account.sso)
    .sort((a, b) => a.key.localeCompare(b.key));
}

function accountMatches(account, filter) {
  if (!filter) return true;
  const normalized = normalizeEmail(filter);
  return account.key === filter ||
    account.email === normalized ||
    account.email === filter.toLowerCase() ||
    account.userId === filter;
}

function responseMessage(response) {
  return response?.error?.message ||
    response?.error ||
    `Grok Console x_search 返回 HTTP ${response?.status || 502}`;
}

async function decodeResponse(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw errorWithCode("Grok Console x_search 返回了无效 JSON", "upstream_invalid_response");
  }
  if (!response.ok) {
    throw errorWithCode(String(responseMessage(payload)).slice(0, 500), "upstream_error");
  }
  return payload;
}

function requestBody(options, model = DEFAULT_MODEL) {
  const webSearch = {
    type: "web_search",
    filters: {
      allowed_domains: ["x.com", "twitter.com"],
    },
  };
  const dateInstruction = [
    options.fromDate ? `from_date=${dateForTool(options.fromDate)}` : "",
    options.toDate ? `to_date=${dateForTool(options.toDate)}` : "",
  ].filter(Boolean).join(", ");
  const prompt = [
    `Search public X posts for this query: ${options.query}`,
    dateInstruction ? `Apply these inclusive time bounds: ${dateInstruction}.` : "",
    `Return only JSON matching the requested schema with at most ${options.limit} results.`,
    "For every result, preserve the exact source post URL from X.",
    "Use the post author handle or display name and the post creation time when available.",
    "Use null when a field cannot be verified. Never invent a URL, author, or time.",
  ].filter(Boolean).join("\n");
  return {
    model,
    input: prompt,
    tools: [webSearch],
    tool_choice: "auto",
    stream: false,
    store: false,
    max_output_tokens: 12000,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "x_search_results",
        strict: true,
        schema: RESULT_SCHEMA,
      },
    },
  };
}

function outputTexts(payload) {
  const texts = [];
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (value.type === "output_text" && typeof value.text === "string") texts.push(value.text);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(payload?.output || payload);
  return texts;
}

function annotationUrls(payload) {
  const urls = [];
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    const url = value.type === "url_citation"
      ? value.url
      : value.url_citation?.url;
    if (typeof url === "string") urls.push(url);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(payload?.output || payload);
  return urls;
}

function balancedJsonCandidates(text) {
  const candidates = [];
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{" && text[start] !== "[") continue;
    const open = text[start];
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let quote = false;
    let escaped = false;
    for (let end = start; end < text.length; end++) {
      const char = text[end];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") quote = false;
        continue;
      }
      if (char === "\"") {
        quote = true;
        continue;
      }
      if (char === open) depth++;
      else if (char === close) depth--;
      if (depth === 0) {
        candidates.push(text.slice(start, end + 1));
        break;
      }
    }
  }
  return candidates;
}

function structuredRows(payload) {
  const texts = outputTexts(payload);
  const candidates = [];
  for (const text of texts) {
    try { candidates.push(JSON.parse(text)); } catch {}
    for (const candidate of balancedJsonCandidates(text)) {
      try { candidates.push(JSON.parse(candidate)); } catch {}
    }
  }
  const rows = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const hasUrl = ["url", "post_url", "postUrl", "link"].some((key) => typeof value[key] === "string");
    const hasPostFields = ["author", "author_name", "username", "handle", "created_at", "time", "text", "content"]
      .some((key) => key in value);
    if (hasUrl || hasPostFields) rows.push(value);
    for (const key of ["results", "posts", "tweets", "items", "data"]) {
      if (value[key] && value[key] !== value) visit(value[key]);
    }
  };
  for (const candidate of candidates) visit(candidate);
  return rows;
}

function validPostUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  let url;
  try { url = new URL(value.trim()); } catch { return ""; }
  if (url.protocol !== "https:" || !X_POST_HOSTS.has(url.hostname.toLowerCase()) ||
      !X_POST_PATH.test(url.pathname)) return "";
  return url.toString();
}

function normalizeTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value.trim());
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function rowUrl(row) {
  for (const key of ["url", "post_url", "postUrl", "link"]) {
    const url = validPostUrl(row?.[key]);
    if (url) return url;
  }
  return "";
}

function rowHasUrlField(row) {
  return ["url", "post_url", "postUrl", "link"]
    .some((key) => typeof row?.[key] === "string" && row[key].trim());
}

function rowAuthor(row, url) {
  for (const key of ["author", "author_name", "authorName", "username", "handle", "user"]) {
    if (typeof row?.[key] === "string" && row[key].trim()) return row[key].trim();
  }
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    if (parts.length >= 3 && parts[1].toLowerCase() === "status") return parts[0];
  } catch {}
  return null;
}

function rowText(row) {
  for (const key of ["text", "content", "body", "message"]) {
    if (typeof row?.[key] === "string" && row[key].trim()) return row[key].trim();
  }
  return null;
}

function rowTime(row) {
  for (const key of ["time", "created_at", "createdAt", "timestamp", "date", "published_at"]) {
    const time = normalizeTime(row?.[key]);
    if (time) return time;
  }
  return null;
}

function dateBoundary(value, endOfDay) {
  if (!value) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = Date.parse(dateOnly
    ? `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
    : value);
  return Number.isNaN(parsed) ? null : parsed;
}

function withinTimeFilters(result, options) {
  if (!result.time) return true;
  const time = Date.parse(result.time);
  if (Number.isNaN(time)) return true;
  const from = dateBoundary(options.fromDate, false);
  const to = dateBoundary(options.toDate, true);
  return (from === null || time >= from) && (to === null || time <= to);
}

export function extractXSearchResults(payload, limit) {
  const rows = structuredRows(payload);
  const urls = annotationUrls(payload);
  const out = [];
  const seen = new Set();
  const citationUrls = urls.map(validPostUrl).filter(Boolean);
  let citationIndex = 0;
  for (let i = 0; i < Math.max(rows.length, citationUrls.length) && out.length < limit; i++) {
    const row = rows[i] || {};
    let url = rowUrl(row);
    while (!url && !rowHasUrlField(row) && citationIndex < citationUrls.length) {
      const candidate = citationUrls[citationIndex++];
      if (!seen.has(candidate)) url = candidate;
    }
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      url,
      author: rowAuthor(row, url),
      time: rowTime(row),
      text: rowText(row),
    });
  }
  return out;
}

function resultError(err) {
  const message = safeErrorMessage(err);
  return errorWithCode(message || "Grok Console x_search 请求失败", err?.code || "x_search_failed");
}

export function createXSearchService({
  authFile = process.env.X_SEARCH_MCP_AUTH_FILE || pluginAuthPath(),
  model = process.env.X_SEARCH_MCP_MODEL || DEFAULT_MODEL,
  provisionApiKey = false,
  requester = async ({ request, auth }) => handleConsoleResponsesFetch(request, auth, {
    provisionApiKey,
  }),
} = {}) {
  let cursor = 0;
  return {
    listAccounts() {
      return consoleAccounts(authFile).map(({ auth, sso, ...account }) => account);
    },
    async search(input) {
      const options = normalizeOptions(input);
      const all = consoleAccounts(authFile).filter((account) => accountMatches(account, options.account));
      if (!all.length) {
        throw errorWithCode(
          options.account ? "没有匹配的已启用 Grok Console 账号" : "Grok Console 号池没有可用账号",
          "account_unavailable",
        );
      }
      const start = cursor % all.length;
      cursor = (cursor + 1) % all.length;
      const ordered = [...all.slice(start), ...all.slice(0, start)];
      let lastError = null;
      for (const account of ordered) {
        try {
          const body = requestBody(options, model);
          const request = new Request("https://console.x.ai/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          const response = await requester({ request, auth: account.auth, account });
          const payload = await decodeResponse(response);
          const results = extractXSearchResults(payload, MAX_LIMIT)
            .filter((result) => withinTimeFilters(result, options))
            .slice(0, options.limit);
          return {
            query: options.query,
            filters: {
              ...(options.fromDate ? { from_date: options.fromDate } : {}),
              ...(options.toDate ? { to_date: options.toDate } : {}),
              ...(options.account ? { account: options.account } : {}),
            },
            limit: options.limit,
            account: {
              key: account.key,
              ...(account.email ? { email: account.email } : {}),
            },
            results,
            returned_count: results.length,
          };
        } catch (err) {
          lastError = resultError(err);
          if (!["unauthorized", "api_key_missing", "account_unavailable", "upstream_error"].includes(lastError.code)) {
            break;
          }
        }
      }
      throw lastError || errorWithCode("Grok Console x_search 请求失败", "x_search_failed");
    },
  };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export async function handleXSearchMcpMessage(message, service) {
  if (!message || typeof message !== "object") return null;
  const id = message.id ?? null;
  const method = String(message.method || "");
  if (method.startsWith("notifications/")) return null;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: message.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "magpie-grok-x-search", version },
      },
    };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: [X_SEARCH_TOOL] } };
  }
  if (method === "tools/call") {
    const name = message.params?.name;
    if (name !== X_SEARCH_TOOL.name) return jsonRpcError(id, -32602, `未知工具: ${name || ""}`);
    try {
      const data = await service.search(message.params?.arguments || {});
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        },
      };
    } catch (err) {
      const messageText = safeErrorMessage(err) || "x_search failed";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: messageText }],
          isError: true,
        },
      };
    }
  }
  return jsonRpcError(id, -32601, `未知 MCP 方法: ${method}`);
}

export async function runXSearchMcpServer({
  input = process.stdin,
  output = process.stdout,
  service = createXSearchService(),
} = {}) {
  let buffer = "";
  for await (const chunk of input) {
    buffer += String(chunk);
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        output.write(JSON.stringify(jsonRpcError(null, -32700, "无效 JSON")) + "\n");
        continue;
      }
      const response = await handleXSearchMcpMessage(message, service);
      if (response) output.write(JSON.stringify(response) + "\n");
    }
  }
}
