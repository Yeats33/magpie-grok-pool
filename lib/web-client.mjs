// Grok Web SSO client: session identity, quota/tier detection, and mgw
// WebSocket chat using the same protocol as chenyme/grok2api's web provider.
// Pure JS; runs in Magpie's Bun plugin host (Bun has global fetch + WebSocket).
import { randomUUID } from "node:crypto";
import { PoolError, estimateTokens, extractErrorMessage, hashSso, sleep } from "./common.mjs";
import { WEB_CHAT_CATALOG, inferWebTier, normalizeTier, resolveModel, webModelsForTier } from "./catalog.mjs";

export const GROK_ORIGIN = "https://grok.com";
export const WEB_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";
const SESSION_TTL = 10 * 60 * 1000;
const sessions = new Map();

export function cookieHeader(sso) {
  const token = String(sso || "").trim();
  return `sso=${token}; sso-rw=${token}`;
}

export function webHeaders(sso, extra = {}) {
  return {
    Accept: "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": WEB_UA,
    Cookie: cookieHeader(sso),
    Referer: `${GROK_ORIGIN}/`,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    ...extra,
  };
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 20000, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await fetch(url, { ...init, signal: combined });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      throw new PoolError("Grok Web 请求超时", "timeout", 504);
    }
    throw new PoolError(`无法连接 Grok Web: ${err?.message || err}`, "network", 502);
  }
}

export async function fetchWebSession(sso, { signal, fresh = false, timeoutMs = 20000 } = {}) {
  const token = String(sso || "").trim();
  if (!token) throw new PoolError("缺少 Grok Web SSO", "unauthorized", 401);
  const cacheKey = hashSso(token);
  const hit = sessions.get(cacheKey);
  if (!fresh && hit && hit.expiresAt > Date.now()) return hit.session;
  let res;
  try {
    res = await fetchWithTimeout(`${GROK_ORIGIN}/api/auth/session`, {
      method: "GET",
      headers: webHeaders(token, { Referer: `${GROK_ORIGIN}/` }),
    }, timeoutMs, signal);
  } catch (err) {
    if (err instanceof PoolError && err.status === 504) throw err;
    throw err;
  }
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch {}
  if (res.status === 401 || res.status === 403) {
    sessions.delete(cacheKey);
    throw new PoolError("Grok Web SSO 已失效或未被接受", "unauthorized", res.status === 403 ? 403 : 401);
  }
  if (!res.ok) {
    throw new PoolError(`Grok Web 身份接口返回 HTTP ${res.status}`, "upstream", res.status >= 500 ? 502 : res.status);
  }
  const status = String(body?.status || "").trim().toLowerCase();
  if (status === "unauthenticated") {
    sessions.delete(cacheKey);
    throw new PoolError("Grok Web SSO 已失效，请重新登录", "unauthorized", 401);
  }
  if (status === "blocked") {
    sessions.delete(cacheKey);
    throw new PoolError("Grok Web 账号已被封禁", "unauthorized", 401);
  }
  const s = body?.session || body?.user || body || {};
  const userId = String(s.userId || s.user_id || s.id || s.sub || body?.userId || body?.user?.id || "").trim();
  const email = String(s.email || body?.email || body?.user?.email || "").trim();
  if (!userId && !email) {
    throw new PoolError("Grok Web Session 缺少账号身份", "unauthorized", 401);
  }
  const session = {
    userId,
    email,
    status: status || "authenticated",
    cursorMerged: s.cursorMerged === true || body?.cursorMerged === true,
    subscription: String(s.xSubscriptionType || "").trim(),
  };
  sessions.set(cacheKey, { expiresAt: Date.now() + SESSION_TTL, session });
  return session;
}

export async function fetchWebQuota(sso, { signal, timeoutMs = 20000 } = {}) {
  const token = String(sso || "").trim();
  if (!token) throw new PoolError("缺少 Grok Web SSO", "unauthorized", 401);
  const windows = [];
  let unauthorized = null;
  for (const mode of ["fast", "auto"]) {
    let res;
    try {
      res = await fetchWithTimeout(`${GROK_ORIGIN}/rest/rate-limits`, {
        method: "POST",
        headers: webHeaders(token, {
          "Content-Type": "application/json",
          Origin: GROK_ORIGIN,
          Referer: `${GROK_ORIGIN}/`,
          "x-xai-request-id": randomUUID(),
        }),
        body: JSON.stringify({ modelName: mode }),
      }, timeoutMs, signal);
    } catch (err) {
      if (err instanceof PoolError && err.code === "timeout") continue;
      throw err;
    }
    const text = await res.text();
    if (res.status === 401) {
      unauthorized = new PoolError("Grok Web SSO 已失效，请重新登录", "unauthorized", 401);
      break;
    }
    if (res.status === 403) {
      unauthorized = new PoolError("Grok Web 额度接口返回 403（可能需要更新 Cookie/清除出口风控）", "forbidden", 403);
      break;
    }
    if (!res.ok) continue;
    let j;
    try { j = JSON.parse(text); } catch { continue; }
    const total = Number(j?.totalQueries);
    const remaining = Number(j?.remainingQueries);
    const windowSizeSeconds = Number(j?.windowSizeSeconds) || 7200;
    if (!(total > 0) || !Number.isFinite(remaining)) continue;
    windows.push({
      mode,
      name: mode === "fast" ? "Fast" : mode === "auto" ? "Auto" : mode,
      total,
      remaining: Math.max(0, remaining),
      windowSizeSeconds,
      resetsAt: new Date(Date.now() + windowSizeSeconds * 1000).toISOString(),
    });
  }
  if (unauthorized) throw unauthorized;
  const tier = inferWebTier(windows) || "basic";
  return { windows, tier };
}

export function quotaToUsage(quota) {
  return quota.windows.map((w) => {
    const used = Math.max(0, Math.min(100, ((w.total - w.remaining) / w.total) * 100));
    return {
      name: w.name,
      used,
      amount: Math.max(0, w.total - w.remaining),
      limit: w.total,
      unit: "requests",
      span: w.windowSizeSeconds,
      resetsAt: w.resetsAt,
      display: `${w.remaining}/${w.total} left`,
    };
  });
}

export async function validateWebSso(sso, options = {}) {
  const session = await fetchWebSession(sso, { ...options, fresh: true });
  let tier = "basic";
  try {
    const quota = await fetchWebQuota(sso, options);
    tier = quota.tier;
  } catch (err) {
    if (err instanceof PoolError && err.code === "unauthorized") throw err;
  }
  return { ...session, tier };
}

// Flatten OpenAI Chat Completions messages to a single prompt for grok.com's
// mgw WebSocket chat protocol (same lightweight approach as grok2api Web).
export function flattenMessages(messages) {
  const parts = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "user").toLowerCase();
    let text = "";
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) {
      const chunks = [];
      for (const p of m.content) {
        if (!p) continue;
        if (typeof p === "string") chunks.push(p);
        else if (p.type === "text" || p.type === "input_text" || p.type === "output_text") chunks.push(String(p.text || ""));
      }
      text = chunks.join("\n");
    } else if (m.content != null) text = String(m.content);
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((c) => `${c?.function?.name || c?.name || "tool"}(${c?.function?.arguments || c?.arguments || ""})`).join("\n");
      text = [text, calls].filter(Boolean).join("\n");
    }
    if (!text.trim()) continue;
    if (role === "system" || role === "developer") parts.push(`System:\n${text}`);
    else if (role === "assistant") parts.push(`Assistant:\n${text}`);
    else if (role === "tool") parts.push(`Tool result${m.name ? ` (${m.name})` : ""}:\n${text}`);
    else parts.push(`User:\n${text}`);
  }
  return parts.join("\n\n").trim();
}

// One mgw WebSocket turn. onDelta({text, reasoning}) receives incremental text.
export function webMgwChat({ sso, userId, model, prompt, signal, onDelta, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.WebSocket !== "function") {
      reject(new PoolError("当前运行时没有 WebSocket，无法使用 Grok Web 通道", "runtime", 500));
      return;
    }
    if (!userId) {
      reject(new PoolError("Grok Web 账号缺少 userId，请重新导入", "unauthorized", 401));
      return;
    }
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const url = `wss://grok.com/ws/mgw/?uid=${encodeURIComponent(userId)}`;
    let ws;
    try {
      ws = new WebSocket(url, {
        headers: {
          Origin: GROK_ORIGIN,
          "User-Agent": WEB_UA,
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "Cache-Control": "no-cache",
          Pragma: "no-cache",
          Cookie: `${cookieHeader(sso)}; x-userid=${userId}`,
        },
      });
    } catch (err) {
      reject(new PoolError(`无法连接 Grok Web Gateway: ${err?.message || err}`, "network", 502));
      return;
    }
    let settled = false;
    let created = false;
    let attached = false;
    let turnSent = false;
    let sessionId = "";
    let text = "";
    let reasoning = "";
    let sawTextChunk = false;
    let pingTimer = null;
    let deadline = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (pingTimer) clearInterval(pingTimer);
      try { signal?.removeEventListener?.("abort", onAbort); } catch {}
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => finish(Object.assign(new Error("aborted"), { name: "AbortError" }));
    signal?.addEventListener?.("abort", onAbort, { once: true });

    const send = (obj) => {
      try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
    };
    const sendTurn = () => {
      if (turnSent || !sessionId) return;
      turnSent = true;
      const now = Date.now();
      const item = {
        type: "message",
        role: "user",
        x_grok: { client_message_id: randomUUID(), input_chunks: [{ text: { text: prompt } }] },
      };
      send({
        session_id: sessionId,
        event: { type: "conversation.item.create", event_id: `evt_msg_${now}`, item },
      });
      send({
        session_id: sessionId,
        event: { type: "response.create", event_id: `evt_resp_${now}` },
      });
    };
    const emitDelta = (kind, delta) => {
      if (!delta) return;
      if (kind === "reasoning") {
        reasoning += delta;
        try { onDelta?.({ reasoning: delta }); } catch {}
      } else if (kind === "text") {
        text += delta;
        try { onDelta?.({ text: delta }); } catch {}
      }
    };
    const gatewayError = (value) => {
      const msg = String(value?.message || value?.error?.message || value?.code || "Grok Web 上游错误");
      const lower = msg.toLowerCase();
      if (value?.code === 7 || lower.includes("anti-bot") || lower.includes("anti bot")) {
        return new PoolError(`Grok Web 出口被反机器人规则拒绝: ${msg}`, "forbidden", 403);
      }
      if (lower.includes("usage limit") || lower.includes("usage quota") || lower.includes("rate limit")) {
        return new PoolError(`Grok Web 额度受限: ${msg}`, "rate_limit", 429);
      }
      return new PoolError(`Grok Web 上游错误: ${msg}`, "upstream", 502);
    };

    deadline = setTimeout(() => finish(new PoolError("Grok Web 响应超时", "timeout", 504)), timeoutMs);

    ws.addEventListener("open", () => {
      const initEvt = `evt_init_${randomUUID()}`;
      send({
        event: {
          type: "session.create",
          event_id: initEvt,
          session: {
            model,
            x_grok: {
              protocol_capabilities: ["conversation_attached", "custom_methods_v1"],
              use_chunk: true,
              enable_side_by_side: true,
              force_side_by_side: false,
              enable_image_generation: true,
              image_generation_count: 2,
              disable_text_follow_ups: false,
              disable_artifact: true,
              force_concise: false,
              keep_context: false,
              is_temporary: true,
              disable_memory: true,
            },
          },
        },
      });
      pingTimer = setInterval(() => {
        send({ event: { type: "ping", event_id: `evt_hb_${Date.now()}` } });
      }, 25000);
    });

    ws.addEventListener("message", (ev) => {
      let data;
      try {
        const raw = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
        data = JSON.parse(raw);
      } catch {
        return;
      }
      const event = data?.event;
      const type = event?.type;
      if (!type) return;
      if (data?.session_id && !sessionId) sessionId = String(data.session_id);
      switch (type) {
        case "session.created":
          created = true;
          if (!sessionId) sessionId = String(data?.session_id || event?.session_id || "");
          if (created && attached) sendTurn();
          break;
        case "conversation.attached":
          attached = true;
          sessionId = String(event?.conversation?.id || sessionId);
          if (created && attached) sendTurn();
          break;
        case "response.chunk": {
          const chunk = event?.chunk;
          if (!chunk || typeof chunk !== "object") break;
          if (chunk.tool_usage_card || chunk.tool_result || chunk.render_citation) break;
          const t = chunk.text;
          if (t && typeof t === "object") {
            const delta = typeof t.text === "string" ? t.text : "";
            const channel = String(t.channel || "").toUpperCase();
            if (!delta) break;
            if (channel.includes("ANALYSIS") || channel.includes("REASONING")) emitDelta("reasoning", delta);
            else if (!channel || channel === "CHANNEL_ASSISTANT_RESPONSE") {
              sawTextChunk = true;
              emitDelta("text", delta);
            }
          }
          break;
        }
        case "response.output_text.delta": {
          const delta = typeof event?.delta === "string" ? event.delta : "";
          if (delta && !sawTextChunk) emitDelta("text", delta);
          break;
        }
        case "response.output_text.done": {
          const full = typeof event?.text === "string" ? event.text : "";
          if (full && !text && !sawTextChunk) emitDelta("text", full);
          break;
        }
        case "response.grok.output": {
          const err = event?.output?.stream_error;
          if (err && typeof err === "object") finish(gatewayError(err));
          break;
        }
        case "error":
          finish(gatewayError(event));
          break;
        case "response.done": {
          const resp = event?.response || {};
          if (resp.status && resp.status !== "completed") {
            finish(new PoolError(`Grok Web 响应状态为 ${resp.status}`, "upstream", 502));
            break;
          }
          finish(null, { text, reasoning, conversationId: sessionId, responseId: String(resp.id || "") });
          break;
        }
        case "session.ended":
          if (!settled) finish(new PoolError("Grok Web 会话在响应完成前结束", "upstream", 502));
          break;
        default:
          break;
      }
    });

    ws.addEventListener("error", (ev) => {
      finish(new PoolError(`Grok Web WebSocket 错误: ${ev?.message || ev?.error?.message || "connection failed"}`, "network", 502));
    });
    ws.addEventListener("close", (ev) => {
      if (!settled) {
        finish(new PoolError(`Grok Web WebSocket 提前关闭 (${ev?.code || 0}${ev?.reason ? ` ${ev.reason}` : ""})`, "network", 502));
      }
    });
  });
}

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function chatError(message, type = "upstream_error", code = "web_error") {
  return { error: { message: String(message || "Grok Web error").slice(0, 500), type, code } };
}

export async function handleWebChatFetch(request, auth, { signal } = {}) {
  const sso = String(auth?.metadata?.sso || "").trim();
  if (!sso) {
    return Response.json(chatError("Grok Web 账号未登录或缺少 SSO", "authentication_error", "not_signed_in"), { status: 401 });
  }
  if (auth?.metadata?.disabled === true) {
    return Response.json(chatError("该账号已在 Grok 号池中停用", "permission_error", "account_disabled"), { status: 403 });
  }
  let url;
  try { url = new URL(request.url); } catch { url = new URL("https://grok.com/web/v1/chat/completions"); }
  const path = url.pathname.replace(/^\/+/, "");
  if (request.method !== "POST" || !path.endsWith("chat/completions")) {
    return Response.json(chatError("Grok Web 插件仅提供 Chat Completions", "invalid_request_error", "not_found"), { status: 404 });
  }
  let body;
  try { body = JSON.parse(await request.text()); } catch {
    return Response.json(chatError("请求 JSON 无效", "invalid_request_error", "bad_request"), { status: 400 });
  }
  const model = resolveModel("grok-web", body.model);
  if (!model) {
    return Response.json(chatError(`未知的 Grok Web 模型: ${body.model}`, "invalid_request_error", "model_not_found"), { status: 400 });
  }
  const tier = normalizeTier(auth?.metadata?.tier || "basic");
  const allowed = webModelsForTier(tier).some((m) => m.id === model.id);
  if (!allowed) {
    return Response.json(
      chatError(`当前 Grok Web 账号等级 (${tier}) 不支持模型 ${model.id}`, "invalid_request_error", "model_not_available"),
      { status: 400 },
    );
  }
  const prompt = flattenMessages(body.messages);
  if (!prompt) {
    return Response.json(chatError("没有可发送的消息内容", "invalid_request_error", "empty_messages"), { status: 400 });
  }
  let session;
  try {
    session = await fetchWebSession(sso, { signal });
  } catch (err) {
    const status = err?.status || 502;
    return Response.json(chatError(err?.message || "Grok Web 登录失败", status === 401 ? "authentication_error" : "upstream_error", err?.code || "web_error"), { status });
  }
  if (!session.userId) {
    return Response.json(chatError("Grok Web 账号缺少 userId", "authentication_error", "identity_missing"), { status: 401 });
  }
  const modelId = model.id;
  const promptTokens = estimateTokens(prompt);
  if (body.stream) {
    const id = "chatcmpl-" + randomUUID().replace(/-/g, "").slice(0, 24);
    const created = Math.floor(Date.now() / 1000);
    const enc = new TextEncoder();
    const controllerRef = { ctl: null };
    let abortCtl = new AbortController();
    const combined = signal ? AbortSignal.any([signal, abortCtl.signal]) : abortCtl.signal;
    const stream = new ReadableStream({
      start(ctl) {
        controllerRef.ctl = ctl;
        const send = (delta, finish = null, extra = {}) => {
          try {
            ctl.enqueue(enc.encode(sseChunk({
              id,
              object: "chat.completion.chunk",
              created,
              model: modelId,
              choices: [{ index: 0, delta, finish_reason: finish }],
              ...extra,
            })));
          } catch {}
        };
        const sendRaw = (s) => { try { ctl.enqueue(enc.encode(s)); } catch {} };
        send({ role: "assistant", content: "" });
        let outText = "";
        let outReasoning = "";
        webMgwChat({
          sso,
          userId: session.userId,
          model: modelId,
          prompt,
          signal: combined,
          onDelta: ({ text, reasoning }) => {
            if (reasoning) {
              outReasoning += reasoning;
              send({ reasoning_content: reasoning });
            }
            if (text) {
              outText += text;
              send({ content: text });
            }
          },
        }).then((r) => {
          // flush any text only seen at completion
          if (!outText && r.text) { outText = r.text; send({ content: r.text }); }
          if (!outReasoning && r.reasoning) { outReasoning = r.reasoning; send({ reasoning_content: r.reasoning }); }
          const completion = estimateTokens(outText + outReasoning);
          send({}, "stop");
          send({}, null, {
            choices: [],
            usage: { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion },
          });
          sendRaw("data: [DONE]\n\n");
          try { ctl.close(); } catch {}
        }).catch((err) => {
          if (err?.name === "AbortError") {
            try { ctl.close(); } catch {}
            return;
          }
          sendRaw(sseChunk(chatError(err?.message || "Grok Web 请求失败", err?.status === 401 ? "authentication_error" : "upstream_error", err?.code || "web_error")));
          sendRaw("data: [DONE]\n\n");
          try { ctl.close(); } catch {}
        });
      },
      cancel() {
        abortCtl.abort();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }
  try {
    const r = await webMgwChat({ sso, userId: session.userId, model: modelId, prompt, signal });
    const completion = estimateTokens((r.text || "") + (r.reasoning || ""));
    const message = { role: "assistant", content: r.text || "" };
    if (r.reasoning) message.reasoning_content = r.reasoning;
    return Response.json({
      id: "chatcmpl-" + randomUUID().replace(/-/g, "").slice(0, 24),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [{ index: 0, message, finish_reason: "stop" }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion },
    });
  } catch (err) {
    const status = err?.status || 502;
    return Response.json(chatError(err?.message || "Grok Web 请求失败", status === 401 ? "authentication_error" : "upstream_error", err?.code || "web_error"), { status });
  }
}
