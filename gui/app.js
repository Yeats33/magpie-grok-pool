const $ = (id) => document.getElementById(id);
const session = document.querySelector('meta[name="gb-session"]')?.content || "";
let pollTimer = null;
let currentJobId = "";
let currentJob = null;
let activeTab = "web";
let activeProvider = "grok-web";
let activePoolJobId = "";
let activePoolJob = null;
let poolPollTimer = null;

const POOL_LABEL = {
  "grok-web": {
    tab: "Web 号池",
    title: "Web 号池",
    importTitle: "批量导入 Web SSO",
    accountsTitle: "当前 Web 号池账号",
    banner: "Grok Web 通道（<code>grok-web</code>）：通过 grok.com 的 SSO Cookie（<code>sso</code> / <code>sso-rw</code>）直接调用 Grok Web 的 mgw WebSocket 对话，模型目录按账号等级（Basic / Super / Heavy）过滤。",
  },
  "grok-console": {
    tab: "Console 号池",
    title: "Console 号池",
    importTitle: "批量导入 Console SSO",
    accountsTitle: "当前 Console 号池账号",
    banner: "Grok Console 通道（<code>grok-console</code>）：使用已关联 Grok Console 的 SSO，通过 Chromium 内置页面会话访问 <code>console.x.ai</code>（Cloudflare 要求的真实浏览器指纹 + DPoP + x-apikey）。",
  },
};

const BUILD_STATUS_LABEL = {
  pending: "等待中",
  ok: "已导入",
  skipped: "已跳过",
  paused: "已暂停",
  unauthorized: "SSO 失效",
  browser_verification: "需浏览器验证",
  manual: "待浏览器确认",
  error: "失败",
};

const POOL_STATUS_LABEL = {
  pending: "等待中",
  ok: "已导入",
  skipped: "已跳过",
  unauthorized: "SSO 失效",
  unlinked: "未关联 Console",
  forbidden: "被上游拒绝",
  error: "失败",
  timeout: "超时",
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function api(path, data) {
  const opts = {
    method: data === undefined ? "GET" : "POST",
    headers: { "X-GB-Session": session },
    credentials: "omit",
    cache: "no-store",
  };
  if (data !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(data);
  }
  let res;
  try {
    res = await fetch("api/" + path, opts);
  } catch {
    throw new Error("无法连接本地号池服务，请重新打开插件页面");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------
function setTab(tab) {
  activeTab = tab;
  for (const btn of document.querySelectorAll(".tab-btn")) btn.classList.toggle("active", btn.dataset.tab === tab);
  $("poolPanel").hidden = tab === "build";
  $("buildPanel").hidden = tab !== "build";
  if (tab === "build") {
    loadBuildConfig();
    loadBuildAccounts();
    if (!currentJobId) $("rows").innerHTML = '<tr><td colspan="5" class="empty">还没有迁移任务</td></tr>';
  } else {
    activeProvider = tab === "console" ? "grok-console" : "grok-web";
    applyPoolLabels();
    loadPoolAccounts();
    loadPoolJobIfAny();
  }
}

function applyPoolLabels() {
  const l = POOL_LABEL[activeProvider];
  $("poolBanner").innerHTML = l.banner;
  $("poolImportTitle").textContent = l.importTitle;
  $("poolAccountsTitle").textContent = l.accountsTitle;
  $("statPoolLabel").textContent = `当前 ${l.title}账号`;
  $("poolStart").textContent = `开始导入${l.title}`;
  const placeholder = activeProvider === "grok-console"
    ? "已关联 Grok Console 的账号|密码|sso=..."
    : "user@example.com|password|sso=...";
  $("poolInput").placeholder = placeholder;
  $("poolNotice").hidden = true;
}

// ---------------------------------------------------------------------------
// Web / Console pool
// ---------------------------------------------------------------------------
function updatePoolLineCount() {
  const n = $("poolInput").value.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).length;
  $("poolLineCount").textContent = `${n} 行`;
}

function renderPoolAccounts(accounts) {
  const box = $("poolAccounts");
  $("statPoolTotal").textContent = String(accounts.length);
  if (!accounts.length) {
    box.innerHTML = '<div class="pool-empty">这个号池还没有账号。粘贴 SSO 行后点击「开始导入」。</div>';
    return;
  }
  box.innerHTML = accounts
    .map((a) => {
      const enabled = !a.disabled;
      const badges = [];
      if (a.tier) badges.push(`<span class="badge">${esc(a.tier)}</span>`);
      badges.push(enabled ? '<span class="badge ok">启用</span>' : '<span class="badge off">已停用</span>');
      return `<div class="account">
        <div class="avatar">${esc((a.email || "?").slice(0, 1).toUpperCase())}</div>
        <div class="account-main">
          <div class="email">${esc(a.email || "(未命名)")}</div>
          <div class="meta"><code>${esc(a.key)}</code> ${badges.join(" ")}</div>
        </div>
        <div class="account-actions">
          <button type="button" class="mini ghost pool-toggle" data-key="${esc(a.key)}" data-disabled="${a.disabled ? "1" : "0"}">${enabled ? "停用" : "启用"}</button>
          <button type="button" class="mini ghost pool-delete" data-key="${esc(a.key)}">删除</button>
        </div>
      </div>`;
    })
    .join("");
}

async function loadPoolAccounts() {
  try {
    const data = await api("pool?provider=" + encodeURIComponent(activeProvider));
    if (activeProvider !== (activeTab === "console" ? "grok-console" : activeTab === "web" ? "grok-web" : activeProvider)) return;
    renderPoolAccounts(data.accounts || []);
  } catch (err) {
    $("poolAccounts").innerHTML = `<div class="empty">读取账号失败：${esc(err.message)}</div>`;
  }
}

function renderPoolJob(job) {
  activePoolJobId = job.id;
  activePoolJob = job;
  const items = job.items || [];
  const ok = items.filter((i) => i.status === "ok").length;
  const skipped = items.filter((i) => i.status === "skipped").length;
  const fail = items.filter((i) => !["ok", "skipped", "pending"].includes(i.status)).length;
  $("statPoolOk").textContent = String(ok);
  $("statPoolFail").textContent = skipped || fail ? `${skipped} / ${fail}` : "0";
  $("statPoolProgress").textContent = `${job.done}/${job.total}`;
  $("poolBar").style.width = `${job.total ? Math.round((job.done / job.total) * 100) : 0}%`;
  $("poolSummary").textContent = job.error
    ? `结束（出错：${job.error}）`
    : `${ok} 成功 / ${skipped} 跳过 / ${fail} 失败 / ${job.total} 共`;
  if (job.error) $("poolProgress").textContent = `任务出错：${job.error}`;
  else if (job.finished) $("poolProgress").textContent = `全部处理完成：${ok} 个成功，${skipped} 个跳过，${fail} 个失败。`;
  else $("poolProgress").textContent = `正在校验并导入… 已完成 ${job.done}/${job.total}`;
  if (items.length) {
    $("poolRows").innerHTML = items
      .map((it) => {
        const label = POOL_STATUS_LABEL[it.status] || it.status;
        return `<tr>
          <td class="num">${esc(it.line)}</td>
          <td>${esc(it.email || it.hint || "")}</td>
          <td><span class="status ${esc(it.status)}">${esc(label)}</span></td>
          <td class="msg">${esc(it.message)}</td>
        </tr>`;
      })
      .join("");
  }
}

async function pollPoolJob(id) {
  clearTimeout(poolPollTimer);
  try {
    const job = await api("pool/job?id=" + encodeURIComponent(id));
    renderPoolJob(job);
    if (!job.finished) {
      poolPollTimer = setTimeout(() => pollPoolJob(id), 600);
    } else {
      $("poolStart").disabled = false;
      await loadPoolAccounts();
    }
  } catch (err) {
    $("poolProgress").textContent = "轮询进度失败：" + err.message;
    $("poolStart").disabled = false;
  }
}

async function loadPoolJobIfAny() {
  if (!activePoolJobId) return;
  try {
    const job = await api("pool/job?id=" + encodeURIComponent(activePoolJobId));
    if (job.provider !== activeProvider) return;
    renderPoolJob(job);
    if (!job.finished) pollPoolJob(activePoolJobId);
  } catch {}
}

async function startPoolImport() {
  const provider = activeProvider;
  const text = $("poolInput").value;
  if (!text.trim()) {
    $("poolProgress").textContent = "请先粘贴账号文本或选择 TXT 文件。";
    $("poolInput").focus();
    return;
  }
  $("poolStart").disabled = true;
  $("poolSummary").textContent = "";
  $("poolRows").innerHTML = '<tr><td colspan="4" class="empty">提交中…</td></tr>';
  $("poolProgress").textContent = "正在提交…";
  $("statPoolOk").textContent = "0";
  $("statPoolFail").textContent = "0";
  $("poolNotice").hidden = true;
  try {
    const data = await api("pool/import", {
      provider,
      text,
      concurrency: Number($("poolConcurrency").value) || 1,
    });
    await pollPoolJob(data.jobId);
  } catch (err) {
    $("poolProgress").textContent = "提交失败：" + err.message;
    $("poolStart").disabled = false;
  }
}

async function deletePoolAccount(key, btn) {
  // Sandboxed plugin frames have no modal dialogs (allow-scripts only), so a
  // second click on the same button confirms the delete.
  if (!btn || btn.dataset.confirm !== "1") {
    if (btn) {
      btn.dataset.confirm = "1";
      btn.textContent = "确认删除";
      btn.classList.add("danger");
      setTimeout(() => {
        if (btn.isConnected && btn.dataset.confirm === "1") {
          btn.dataset.confirm = "0";
          btn.textContent = "删除";
          btn.classList.remove("danger");
        }
      }, 4000);
    }
    return;
  }
  try {
    const data = await api("pool/delete", { provider: activeProvider, key });
    renderPoolAccounts(data.accounts || []);
    $("poolNotice").hidden = true;
  } catch (err) {
    $("poolNotice").textContent = `删除失败：${err.message}`;
    $("poolNotice").className = "notice error";
    $("poolNotice").hidden = false;
  }
}

async function togglePoolAccount(key, disabled) {
  try {
    const data = await api("pool/toggle", { provider: activeProvider, key, disabled: !disabled });
    renderPoolAccounts(data.accounts || []);
  } catch (err) {
    $("poolNotice").textContent = `切换失败：${err.message}`;
    $("poolNotice").className = "notice error";
    $("poolNotice").hidden = false;
  }
}

// ---------------------------------------------------------------------------
// Grok Build migration (existing grok provider)
// ---------------------------------------------------------------------------
function updateLineCount() {
  const n = $("input").value.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).length;
  $("lineCount").textContent = `${n} 行`;
}

function renderBuildAccounts(accounts) {
  const box = $("accounts");
  $("statTotal").textContent = String(accounts.length);
  if (!accounts.length) {
    box.innerHTML = '<div class="empty">还没有 Grok Build 账号。</div>';
    return;
  }
  box.innerHTML = accounts
    .map(
      (a) => `<div class="account">
        <div class="avatar">${esc((a.email || "?").slice(0, 1).toUpperCase())}</div>
        <div class="account-main">
          <div class="email">${esc(a.email || "(未命名)")}</div>
          <div class="meta">${esc(a.home || "")}</div>
        </div>
        <span class="key">${esc(a.key)}</span>
      </div>`
    )
    .join("");
}

async function loadBuildAccounts() {
  try {
    const data = await api("accounts");
    renderBuildAccounts(data.accounts || []);
  } catch (err) {
    $("accounts").innerHTML = `<div class="empty">读取账号失败：${esc(err.message)}</div>`;
  }
}

async function loadBuildConfig() {
  try {
    const data = await api("config");
    const clash = data.clash || {};
    const sel = $("exitMode");
    if (clash.available) {
      sel.querySelector('option[value="clash"]').textContent = `Clash 轮换节点（${clash.nodes} 个）`;
      sel.value = "clash";
      $("clashInfo").textContent = `Clash 分组「${clash.group}」共 ${clash.nodes} 个节点，每个账号按顺序换出口并匹配节点时区；Clash 模式下并发固定为 1，任务结束后恢复原节点。`;
    } else {
      sel.querySelector('option[value="clash"]').disabled = true;
      sel.value = "direct";
      $("clashInfo").textContent = "未检测到 Clash 配置，仅使用服务器直连出口。";
    }
  } catch {
    $("clashInfo").textContent = "";
  }
}

function buildExitSettings() {
  return {
    exitMode: $("exitMode").value || "direct",
    pauseThreshold: Number($("pauseThreshold").value) || 2,
    concurrency: Number($("concurrency").value) || 1,
  };
}

function renderBuildJob(job) {
  currentJobId = job.id;
  currentJob = job;
  const items = job.items || [];
  const ok = items.filter((i) => i.status === "ok").length;
  const skipped = items.filter((i) => i.status === "skipped").length;
  const manual = items.filter((i) => i.status === "manual").length;
  const pausedCount = items.filter((i) => i.status === "paused").length;
  const pendingCount = items.filter((i) => i.status === "pending").length;
  const fail = items.filter((i) => !["ok", "skipped", "pending", "paused", "manual"].includes(i.status)).length;
  const needAction = manual + pausedCount + pendingCount;
  const effectivelyPaused = job.paused && needAction > 0;
  $("statOk").textContent = String(ok);
  $("statFail").textContent = skipped || fail ? `${skipped} / ${fail}` : "0";
  $("statProgress").textContent = `${job.done}/${job.total}`;
  $("bar").style.width = `${job.total ? Math.round((job.done / job.total) * 100) : 0}%`;
  $("summary").textContent = effectivelyPaused
    ? `已暂停${manual ? ` · 待确认 ${manual}` : ""}${pausedCount ? ` · 剩余 ${pausedCount}` : ""}`
    : job.error
      ? `结束（出错：${job.error}）`
      : `${ok} 成功 / ${skipped} 跳过 / ${manual} 待确认 / ${fail} 失败 / ${job.total} 共`;
  if (effectivelyPaused) {
    $("progress").textContent = `${job.pauseReason || "已暂停"}`;
    $("resume").hidden = pausedCount + pendingCount === 0;
  } else if (job.finished || job.paused || job.error) {
    $("progress").textContent = job.error
      ? `任务出错：${job.error}`
      : `全部处理完成：${ok} 个成功，${skipped} 个跳过${manual ? `，${manual} 个待确认` : ""}，${fail} 个失败。`;
    $("resume").hidden = true;
  } else {
    $("progress").textContent = `正在转换并导入… 已完成 ${job.done}/${job.total}`;
    $("resume").hidden = true;
  }
  if (items.length) {
    $("rows").innerHTML = items
      .map((it) => {
        const label = BUILD_STATUS_LABEL[it.status] || it.status;
        let action = "";
        if (it.status === "manual") {
          action = `<div class="row-actions">
            <button type="button" class="mini open-confirm" data-index="${esc(it.index)}">打开浏览器确认</button>
            <button type="button" class="mini ghost done-confirm" data-index="${esc(it.index)}">我已完成</button>
          </div>`;
        }
        return `<tr>
          <td class="num">${esc(it.line)}</td>
          <td>${esc(it.email || it.hint || "")}</td>
          <td class="node" title="${esc(it.node || "")}">${esc(it.node || "")}</td>
          <td><span class="status ${esc(it.status)}">${esc(label)}</span></td>
          <td class="msg">${esc(it.message)}${action}</td>
        </tr>`;
      })
      .join("");
  }
}

function showBuildNotice(html, isError = false) {
  const el = $("notice");
  el.innerHTML = html;
  el.className = "notice" + (isError ? " error" : "");
  el.hidden = false;
}

async function copyText(text) {
  try {
    if (typeof magpie !== "undefined" && typeof magpie.copy === "function") {
      await magpie.copy(text);
      return true;
    }
  } catch {}
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  return false;
}

async function openManualConfirm(index) {
  const it = (currentJob?.items || []).find((x) => Number(x.index) === Number(index));
  if (!it || !it.confirmUrl) {
    showBuildNotice("没有可用的确认链接，请重新导入该账号。", true);
    return;
  }
  const url = it.confirmUrl;
  let opened = null;
  try {
    opened = window.open(url, "_blank", "noopener,noreferrer");
  } catch {}
  if (opened) {
    showBuildNotice(`已打开浏览器确认页（代码 ${esc(it.userCode || "")}）：登录对应 Grok 账号并点 Allow，然后回来点「我已完成」。`);
    return;
  }
  const copied = await copyText(url);
  showBuildNotice(
    `<div>当前页面禁止弹窗，${copied ? "确认链接已复制到剪贴板" : "请复制下面的确认链接"}，粘贴到浏览器打开（代码 <b>${esc(it.userCode || "")}</b>）：登录对应 Grok 账号 → 点 Allow → 回来点「我已完成」。</div>
     <div class="link-row"><input id="manualLink" readonly value="${esc(url)}"><button type="button" class="mini" id="copyManualLink">复制链接</button></div>`
  );
  const btn = $("copyManualLink");
  if (btn) btn.addEventListener("click", async () => {
    const input = $("manualLink");
    if (input) input.select();
    const ok = await copyText(url);
    btn.textContent = ok ? "已复制" : "请手动复制";
  });
}

async function finishManualConfirm(index) {
  if (!currentJobId) return;
  showBuildNotice("正在确认授权并写入现有 Grok 号池…");
  try {
    const job = await api("finish-manual", { id: currentJobId, index: Number(index) });
    renderBuildJob(job);
    $("notice").hidden = true;
    await loadBuildAccounts();
  } catch (err) {
    showBuildNotice(`确认失败：${esc(err.message)}。请确认已在该浏览器点 Allow，然后再试。`, true);
  }
}

async function pollBuildJob(id) {
  clearTimeout(pollTimer);
  try {
    const job = await api("job?id=" + encodeURIComponent(id));
    renderBuildJob(job);
    if (!job.finished && !job.paused) {
      pollTimer = setTimeout(() => pollBuildJob(id), 600);
    } else {
      $("start").disabled = false;
      await loadBuildAccounts();
    }
  } catch (err) {
    $("progress").textContent = "轮询进度失败：" + err.message;
    $("start").disabled = false;
  }
}

async function startBuildImport() {
  const text = $("input").value;
  if (!text.trim()) {
    $("progress").textContent = "请先粘贴账号文本或选择 TXT 文件。";
    $("input").focus();
    return;
  }
  $("start").disabled = true;
  $("resume").hidden = true;
  $("summary").textContent = "";
  $("rows").innerHTML = '<tr><td colspan="5" class="empty">提交中…</td></tr>';
  $("progress").textContent = "正在提交…";
  $("statOk").textContent = "0";
  $("statFail").textContent = "0";
  try {
    const data = await api("import", { text, ...buildExitSettings() });
    await pollBuildJob(data.jobId);
  } catch (err) {
    $("progress").textContent = "提交失败：" + err.message;
    $("start").disabled = false;
  }
}

async function resumeBuildImport() {
  if (!currentJobId) return;
  $("resume").hidden = true;
  $("start").disabled = true;
  $("progress").textContent = "正在继续剩余账号…";
  try {
    const data = await api("resume", { id: currentJobId, ...buildExitSettings() });
    await pollBuildJob(data.jobId);
  } catch (err) {
    $("progress").textContent = "继续失败：" + err.message;
    $("start").disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => setTab(btn.dataset.tab));
}

$("poolRows").addEventListener("click", () => {});
$("poolAccounts").addEventListener("click", (e) => {
  const del = e.target.closest(".pool-delete");
  if (del) { deletePoolAccount(del.dataset.key, del); return; }
  const tgl = e.target.closest(".pool-toggle");
  if (tgl) { togglePoolAccount(tgl.dataset.key, tgl.dataset.disabled === "1"); return; }
});
$("poolStart").addEventListener("click", startPoolImport);
$("poolRefresh").addEventListener("click", loadPoolAccounts);
$("poolClear").addEventListener("click", () => {
  $("poolInput").value = "";
  updatePoolLineCount();
  $("poolInput").focus();
});
$("poolInput").addEventListener("input", updatePoolLineCount);
$("poolFileInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $("poolInput").value = await file.text();
  updatePoolLineCount();
  e.target.value = "";
});
{
  const drop = $("poolInput");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("drag"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("drag"));
  drop.addEventListener("drop", async (e) => {
    e.preventDefault();
    drop.classList.remove("drag");
    const file = e.dataTransfer?.files?.[0];
    if (file) { drop.value = await file.text(); updatePoolLineCount(); }
  });
}

$("rows").addEventListener("click", (e) => {
  const openBtn = e.target.closest(".open-confirm");
  if (openBtn) { openManualConfirm(openBtn.dataset.index); return; }
  const doneBtn = e.target.closest(".done-confirm");
  if (doneBtn) finishManualConfirm(doneBtn.dataset.index);
});
$("start").addEventListener("click", startBuildImport);
$("resume").addEventListener("click", resumeBuildImport);
$("refresh").addEventListener("click", loadBuildAccounts);
$("clear").addEventListener("click", () => {
  $("input").value = "";
  updateLineCount();
  $("input").focus();
});
$("input").addEventListener("input", updateLineCount);
$("fileInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $("input").value = await file.text();
  updateLineCount();
  e.target.value = "";
});
{
  const drop = $("input");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("drag"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("drag"));
  drop.addEventListener("drop", async (e) => {
    e.preventDefault();
    drop.classList.remove("drag");
    const file = e.dataTransfer?.files?.[0];
    if (file) { drop.value = await file.text(); updateLineCount(); }
  });
}
$("refresh").addEventListener("click", loadBuildAccounts);

updatePoolLineCount();
updateLineCount();
applyPoolLabels();
loadPoolAccounts();
loadBuildConfig();
loadBuildAccounts();
