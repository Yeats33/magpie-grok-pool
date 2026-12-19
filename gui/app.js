const $ = (id) => document.getElementById(id);
const session = document.querySelector('meta[name="gb-session"]')?.content || "";

let activeTab = "sso";
let ssoAccounts = [];
let selectedIds = new Set();
let buildAccounts = [];
let importJobId = "";
let importPollTimer = null;
let migrateJobId = "";
let migrateJob = null;
let migratePollTimer = null;

const IMPORT_STATUS_LABEL = {
  pending: "等待中",
  ok: "已导入",
  skipped: "已跳过",
  unauthorized: "SSO 失效",
  unlinked: "未关联 Console",
  forbidden: "被上游拒绝",
  error: "失败",
  timeout: "超时",
};

const MIGRATE_STATUS_LABEL = {
  pending: "等待中",
  ok: "已迁移",
  skipped: "已跳过",
  paused: "已暂停",
  unauthorized: "SSO 失效",
  browser_verification: "需浏览器验证",
  manual: "待浏览器确认",
  error: "失败",
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString();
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

function showNotice(id, text, isError = false) {
  const el = $(id);
  el.textContent = text;
  el.className = "notice" + (isError ? " error" : "");
  el.hidden = false;
}

function hideNotice(id) {
  $(id).hidden = true;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------
function setTab(tab) {
  activeTab = tab === "build" ? "build" : "sso";
  for (const btn of document.querySelectorAll(".tab-btn")) btn.classList.toggle("active", btn.dataset.tab === activeTab);
  $("ssoPanel").hidden = activeTab !== "sso";
  $("buildPanel").hidden = activeTab !== "build";
  if (activeTab === "build") loadBuildAccounts();
  else loadSsoAccounts();
}

// ---------------------------------------------------------------------------
// SSO import into SSO pool only
// ---------------------------------------------------------------------------
function updateSsoLineCount() {
  const n = $("ssoInput").value.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).length;
  $("ssoLineCount").textContent = `${n} 行`;
}

function renderImportJob(job) {
  const items = job.items || [];
  const ok = items.filter((i) => i.status === "ok").length;
  const skipped = items.filter((i) => i.status === "skipped").length;
  const fail = items.filter((i) => !["ok", "skipped", "pending"].includes(i.status)).length;
  $("ssoImportBar").style.width = `${job.total ? Math.round((job.done / job.total) * 100) : 0}%`;
  $("ssoImportSummary").textContent = job.error
    ? `结束（出错：${job.error}）`
    : `${ok} 成功 / ${skipped} 跳过 / ${fail} 失败 / ${job.total} 共`;
  if (job.error) $("ssoImportProgress").textContent = `任务出错：${job.error}`;
  else if (job.finished) $("ssoImportProgress").textContent = `全部处理完成：${ok} 个成功，${skipped} 个跳过，${fail} 个失败。`;
  else $("ssoImportProgress").textContent = `正在校验并导入 SSO 号池… 已完成 ${job.done}/${job.total}`;
  if (items.length) {
    $("ssoImportRows").innerHTML = items
      .map((it) => {
        const label = IMPORT_STATUS_LABEL[it.status] || it.status;
        const channels = (it.channels || []).join(" / ") || "–";
        return `<tr>
          <td class="num">${esc(it.line)}</td>
          <td>${esc(it.email || it.hint || "")}</td>
          <td>${esc(channels)}</td>
          <td><span class="status ${esc(it.status)}">${esc(label)}</span></td>
          <td class="msg">${esc(it.message)}</td>
        </tr>`;
      })
      .join("");
  }
}

async function pollImportJob(id) {
  clearTimeout(importPollTimer);
  try {
    const job = await api("sso/import/job?id=" + encodeURIComponent(id));
    renderImportJob(job);
    if (!job.finished) {
      importPollTimer = setTimeout(() => pollImportJob(id), 600);
    } else {
      $("ssoImportStart").disabled = false;
      await loadSsoAccounts();
    }
  } catch (err) {
    $("ssoImportProgress").textContent = "轮询导入进度失败：" + err.message;
    $("ssoImportStart").disabled = false;
  }
}

async function startSsoImport() {
  const text = $("ssoInput").value;
  if (!text.trim()) {
    $("ssoImportProgress").textContent = "请先粘贴账号文本或选择 TXT 文件。";
    $("ssoInput").focus();
    return;
  }
  $("ssoImportStart").disabled = true;
  $("ssoImportSummary").textContent = "";
  $("ssoImportRows").innerHTML = '<tr><td colspan="5" class="empty">提交中…</td></tr>';
  $("ssoImportProgress").textContent = "正在提交…";
  hideNotice("ssoNotice");
  try {
    const data = await api("sso/import", {
      text,
      channel: $("importChannel").value || "web",
      concurrency: Number($("importConcurrency").value) || 1,
    });
    importJobId = data.jobId;
    await pollImportJob(data.jobId);
  } catch (err) {
    $("ssoImportProgress").textContent = "提交失败：" + err.message;
    $("ssoImportStart").disabled = false;
  }
}

// ---------------------------------------------------------------------------
// SSO account list + selection
// ---------------------------------------------------------------------------
function unmigratedIds() {
  return ssoAccounts.filter((a) => !a.migrated).map((a) => a.id);
}

function syncSelection() {
  const valid = new Set(ssoAccounts.filter((a) => !a.migrated).map((a) => a.id));
  for (const id of [...selectedIds]) if (!valid.has(id)) selectedIds.delete(id);
  $("statSsoSelected").textContent = String(selectedIds.size);
  const allUn = unmigratedIds();
  const box = $("selectAllUnmigrated");
  box.checked = allUn.length > 0 && allUn.every((id) => selectedIds.has(id));
  box.indeterminate = selectedIds.size > 0 && !box.checked;
}

function channelBadge(label, ch) {
  if (!ch) return `<span class="badge channel-off" title="未添加">${esc(label)} ✗</span>`;
  const cls = label === "Console" ? "channel-console" : "channel-web";
  const title = `${ch.key}${ch.disabled ? "（已停用）" : ""}${ch.tier ? ` · ${ch.tier}` : ""}`;
  return `<span class="badge ${cls} ${ch.disabled ? "channel-disabled" : ""}" title="${esc(title)}">${esc(label)} ✓${ch.disabled ? "（停用）" : ""}</span>`;
}

function renderSsoAccounts() {
  const box = $("ssoAccounts");
  $("statSsoTotal").textContent = String(ssoAccounts.length);
  $("statSsoMigrated").textContent = String(ssoAccounts.filter((a) => a.migrated).length);
  if (!ssoAccounts.length) {
    box.innerHTML = '<div class="pool-empty">SSO 号池还没有账号。粘贴账号|密码|sso 行后点击「开始导入 SSO 号池」。</div>';
    syncSelection();
    return;
  }
  box.innerHTML = ssoAccounts
    .map((a) => {
      const checked = selectedIds.has(a.id);
      const web = a.channels?.web;
      const consoleCh = a.channels?.console;
      const migratedInfo = a.migrated
        ? `已迁移${a.migratedKey ? ` → <code>${esc(a.migratedKey)}</code>` : ""}${a.migratedAt ? ` · ${esc(fmtTime(a.migratedAt))}` : ""}${a.migratedByEmail ? "（按邮箱关联）" : ""}`
        : "未迁移";
      const keyList = (a.keys || []).map((k) => `<code>${esc(k)}</code>`).join(" ");
      const toggleLabel = a.disabled ? "全部启用" : "全部停用";
      const channelToggles = Object.entries(a.channels || {})
        .map(([name, ch]) => `<button type="button" class="mini ghost sso-toggle" data-key="${esc(ch.key)}" data-disabled="${ch.disabled ? "1" : "0"}" data-scope="channel" title="${esc(ch.key)}">${ch.disabled ? `启用 ${ch.label}` : `停用 ${ch.label}`}</button>`)
        .join("");
      const statusBadge = a.disabled
        ? '<span class="badge off">已停用</span>'
        : a.partialDisabled
          ? '<span class="badge warn">部分停用</span>'
          : '<span class="badge ok">启用</span>';
      return `<div class="account sso-account" data-id="${esc(a.id)}">
        <input type="checkbox" class="sso-check" data-id="${esc(a.id)}" ${a.migrated ? "disabled" : ""} ${checked ? "checked" : ""} aria-label="选择 ${esc(a.email || a.id)}">
        <div class="avatar">${esc((a.email || "?").slice(0, 1).toUpperCase())}</div>
        <div class="account-main">
          <div class="email">${esc(a.email || "(未命名)")} ${channelBadge("Web", web)} ${channelBadge("Console", consoleCh)} ${statusBadge}</div>
          <div class="meta">${keyList}${a.tier ? ` · ${esc(a.tier)}` : ""} · ${a.migrated ? `<span class="badge ok">${migratedInfo}</span>` : `<span class="badge">${migratedInfo}</span>`}</div>
        </div>
        <div class="account-actions">
          <button type="button" class="mini ghost sso-migrate" data-id="${esc(a.id)}" ${a.migrated ? "disabled" : ""}>${a.migrated ? "已迁移" : "迁移到 Build"}</button>
          <button type="button" class="mini ghost sso-toggle" data-id="${esc(a.id)}" data-disabled="${a.disabled ? "1" : "0"}">${toggleLabel}</button>
          ${channelToggles}
          <button type="button" class="mini ghost sso-delete" data-id="${esc(a.id)}">删除</button>
        </div>
      </div>`;
    })
    .join("");
  syncSelection();
}

async function loadSsoAccounts() {
  try {
    const data = await api("sso/accounts");
    ssoAccounts = data.accounts || [];
    renderSsoAccounts();
  } catch (err) {
    $("ssoAccounts").innerHTML = `<div class="empty">读取 SSO 号池失败：${esc(err.message)}</div>`;
  }
}

async function deleteSsoAccount(id, btn) {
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
    const data = await api("sso/delete", { id });
    ssoAccounts = data.accounts || [];
    renderSsoAccounts();
    hideNotice("ssoNotice");
  } catch (err) {
    showNotice("ssoNotice", `删除失败：${err.message}`, true);
  }
}

async function toggleSsoAccount(payload) {
  try {
    const data = await api("sso/toggle", payload);
    ssoAccounts = data.accounts || [];
    renderSsoAccounts();
  } catch (err) {
    showNotice("ssoNotice", `切换失败：${err.message}`, true);
  }
}

// ---------------------------------------------------------------------------
// SSO -> Grok Build migration jobs
// ---------------------------------------------------------------------------
function migrationOptions() {
  return {
    exitMode: $("exitMode").value || "direct",
    pauseThreshold: Number($("pauseThreshold").value) || 2,
    concurrency: Number($("concurrency").value) || 1,
  };
}

function renderMigrateJob(job) {
  migrateJob = job;
  const items = job.items || [];
  const ok = items.filter((i) => i.status === "ok").length;
  const skipped = items.filter((i) => i.status === "skipped").length;
  const manual = items.filter((i) => i.status === "manual").length;
  const pausedCount = items.filter((i) => i.status === "paused").length;
  const pendingCount = items.filter((i) => i.status === "pending").length;
  const fail = items.filter((i) => !["ok", "skipped", "pending", "paused", "manual"].includes(i.status)).length;
  const needAction = manual + pausedCount + pendingCount;
  const effectivelyPaused = job.paused && needAction > 0;
  $("migrateBar").style.width = `${job.total ? Math.round((job.done / job.total) * 100) : 0}%`;
  $("migrateSummary").textContent = effectivelyPaused
    ? `已暂停${manual ? ` · 待确认 ${manual}` : ""}${pausedCount ? ` · 剩余 ${pausedCount}` : ""}`
    : job.error
      ? `结束（出错：${job.error}）`
      : `${ok} 已迁移 / ${skipped} 跳过 / ${manual} 待确认 / ${fail} 失败 / ${job.total} 共`;
  if (effectivelyPaused) {
    $("migrateProgress").textContent = job.pauseReason || "已暂停";
    $("migrateResume").hidden = pausedCount + pendingCount === 0;
  } else if (job.finished || job.paused || job.error) {
    $("migrateProgress").textContent = job.error
      ? `任务出错：${job.error}`
      : `全部处理完成：${ok} 个已迁移，${skipped} 个跳过${manual ? `，${manual} 个待确认` : ""}，${fail} 个失败。`;
    $("migrateResume").hidden = true;
  } else {
    $("migrateProgress").textContent = `正在转换为 Grok Build… 已完成 ${job.done}/${job.total}`;
    $("migrateResume").hidden = true;
  }
  if (items.length) {
    $("migrateRows").innerHTML = items
      .map((it) => {
        const label = MIGRATE_STATUS_LABEL[it.status] || it.status;
        let action = "";
        if (it.status === "manual") {
          action = `<div class="row-actions">
            <button type="button" class="mini open-confirm" data-index="${esc(it.index)}">打开浏览器确认</button>
            <button type="button" class="mini ghost done-confirm" data-index="${esc(it.index)}">我已完成</button>
          </div>`;
        }
        return `<tr>
          <td class="num">${esc(it.index + 1)}</td>
          <td>${esc(it.email || it.hint || "")}</td>
          <td>${esc(it.channel || "")}</td>
          <td class="node" title="${esc(it.node || "")}">${esc(it.node || "")}</td>
          <td><span class="status ${esc(it.status)}">${esc(label)}</span></td>
          <td class="msg">${esc(it.message)}${action}</td>
        </tr>`;
      })
      .join("");
  }
}

async function findJobInMap(id) {
  try {
    return await api("sso/migrate/job?id=" + encodeURIComponent(id));
  } catch {
    return null;
  }
}

async function pollMigrateJob(id) {
  clearTimeout(migratePollTimer);
  try {
    const job = await findJobInMap(id);
    if (!job) throw new Error("迁移任务不存在");
    renderMigrateJob(job);
    if (!job.finished && !job.paused) {
      migratePollTimer = setTimeout(() => pollMigrateJob(id), 700);
    } else {
      await loadSsoAccounts();
      if (job.finished) await loadBuildAccounts();
    }
  } catch (err) {
    $("migrateProgress").textContent = "轮询迁移进度失败：" + err.message;
    $("migrateSelected").disabled = false;
    $("migrateAll").disabled = false;
  }
}

function setMigrateButtonsDisabled(disabled) {
  $("migrateSelected").disabled = disabled;
  $("migrateAll").disabled = disabled;
}

async function startMigration(ids, allUnmigrated) {
  if (!allUnmigrated && (!ids || !ids.length)) {
    showNotice("migrateNotice", "请先勾选要迁移的 SSO 账号。", true);
    return;
  }
  setMigrateButtonsDisabled(true);
  hideNotice("migrateNotice");
  $("migrateSummary").textContent = "";
  $("migrateRows").innerHTML = '<tr><td colspan="6" class="empty">提交中…</td></tr>';
  $("migrateProgress").textContent = "正在提交迁移任务…";
  try {
    const data = await api("sso/migrate", {
      ...(allUnmigrated ? { allUnmigrated: true } : { ids }),
      ...migrationOptions(),
    });
    migrateJobId = data.jobId;
    await pollMigrateJob(data.jobId);
  } catch (err) {
    $("migrateProgress").textContent = "提交失败：" + err.message;
    renderMigrateJob({ id: "", total: 0, done: 0, finished: true, paused: false, error: err.message, items: [] });
    setMigrateButtonsDisabled(false);
  }
}

async function resumeMigration() {
  if (!migrateJobId) return;
  $("migrateResume").hidden = true;
  setMigrateButtonsDisabled(true);
  $("migrateProgress").textContent = "正在继续剩余 SSO 账号…";
  try {
    const data = await api("sso/migrate/resume", { id: migrateJobId, ...migrationOptions() });
    migrateJobId = data.jobId;
    await pollMigrateJob(data.jobId);
  } catch (err) {
    $("migrateProgress").textContent = "继续失败：" + err.message;
    setMigrateButtonsDisabled(false);
  }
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
  const it = (migrateJob?.items || []).find((x) => Number(x.index) === Number(index));
  if (!it || !it.confirmUrl) {
    showNotice("migrateNotice", "没有可用的确认链接，请重新发起该账号的迁移。", true);
    return;
  }
  const url = it.confirmUrl;
  let opened = null;
  try {
    opened = window.open(url, "_blank", "noopener,noreferrer");
  } catch {}
  if (opened) {
    showNotice("migrateNotice", `已打开浏览器确认页（代码 ${it.userCode || ""}）：登录对应 Grok 账号并点 Allow，然后回来点「我已完成」。`);
    return;
  }
  const copied = await copyText(url);
  const el = $("migrateNotice");
  el.innerHTML = `<div>当前页面禁止弹窗，${copied ? "确认链接已复制到剪贴板" : "请复制下面的确认链接"}，粘贴到浏览器打开（代码 <b>${esc(it.userCode || "")}</b>）：登录对应 Grok 账号 → 点 Allow → 回来点「我已完成」。</div>
     <div class="link-row"><input id="manualLink" readonly value="${esc(url)}"><button type="button" class="mini" id="copyManualLink">复制链接</button></div>`;
  el.className = "notice";
  el.hidden = false;
  const btn = $("copyManualLink");
  if (btn) {
    btn.addEventListener("click", async () => {
      const input = $("manualLink");
      if (input) input.select();
      const ok = await copyText(url);
      btn.textContent = ok ? "已复制" : "请手动复制";
    });
  }
}

async function finishManualConfirm(index) {
  if (!migrateJobId) return;
  showNotice("migrateNotice", "正在确认授权并写入 Build 号池…");
  try {
    const job = await api("sso/migrate/finish-manual", { id: migrateJobId, index: Number(index) });
    renderMigrateJob(job);
    hideNotice("migrateNotice");
    await loadSsoAccounts();
    await loadBuildAccounts();
  } catch (err) {
    showNotice("migrateNotice", `确认失败：${err.message}。请确认已在该浏览器点 Allow，然后再试。`, true);
  }
}

// ---------------------------------------------------------------------------
// Build 号池 (read-only)
// ---------------------------------------------------------------------------
function renderBuildAccounts() {
  const box = $("buildAccounts");
  $("statBuildTotal").textContent = String(buildAccounts.length);
  if (!buildAccounts.length) {
    box.innerHTML = '<div class="pool-empty">Build 号池还没有账号。</div>';
    return;
  }
  box.innerHTML = buildAccounts
    .map((a) => {
      const ok = a.status === "有效" || a.status === "已配置";
      return `<div class="account">
        <div class="avatar">${esc((a.email || a.identity || "?").slice(0, 1).toUpperCase())}</div>
        <div class="account-main">
          <div class="email">${esc(a.email || a.identity || "(未命名)")} <span class="badge ${ok ? "ok" : "warn"}">${esc(a.status || "已配置")}</span></div>
          <div class="meta"><code>${esc(a.key)}</code>${a.expires ? ` · 到期 ${esc(fmtTime(new Date(a.expires).toISOString()))}` : ""}</div>
        </div>
        <span class="badge">只读</span>
      </div>`;
    })
    .join("");
}

async function loadBuildAccounts() {
  try {
    const data = await api("build/accounts");
    buildAccounts = data.accounts || [];
    renderBuildAccounts();
  } catch (err) {
    $("buildAccounts").innerHTML = `<div class="empty">读取 Build 号池失败：${esc(err.message)}</div>`;
  }
}

async function loadConfig() {
  try {
    const data = await api("config");
    const clash = data.clash || {};
    const sel = $("exitMode");
    if (clash.available) {
      sel.querySelector('option[value="clash"]').textContent = `Clash 轮换节点（${clash.nodes} 个）`;
      $("clashInfo").textContent = `已检测到 Clash 分组「${clash.group}」共 ${clash.nodes} 个节点；使用 Clash 迁移时每个账号按顺序轮换出口并匹配节点时区，并发固定为 1，任务结束后恢复原节点。`;
    } else {
      sel.querySelector('option[value="clash"]').disabled = true;
      sel.value = "direct";
      $("clashInfo").textContent = "未检测到 Clash 配置，迁移使用服务器直连出口。";
    }
  } catch {
    $("clashInfo").textContent = "";
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => setTab(btn.dataset.tab));
}

$("ssoImportStart").addEventListener("click", startSsoImport);
$("ssoClear").addEventListener("click", () => {
  $("ssoInput").value = "";
  updateSsoLineCount();
  $("ssoInput").focus();
});
$("ssoInput").addEventListener("input", updateSsoLineCount);
$("ssoFileInput").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $("ssoInput").value = await file.text();
  updateSsoLineCount();
  e.target.value = "";
});
{
  const drop = $("ssoInput");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("drag"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("drag"));
  drop.addEventListener("drop", async (e) => {
    e.preventDefault();
    drop.classList.remove("drag");
    const file = e.dataTransfer?.files?.[0];
    if (file) { drop.value = await file.text(); updateSsoLineCount(); }
  });
}
$("ssoRefresh").addEventListener("click", loadSsoAccounts);
$("buildRefresh").addEventListener("click", loadBuildAccounts);
$("selectAllUnmigrated").addEventListener("change", (e) => {
  if (e.target.checked) {
    for (const id of unmigratedIds()) selectedIds.add(id);
  } else {
    selectedIds.clear();
  }
  renderSsoAccounts();
});
$("ssoAccounts").addEventListener("change", (e) => {
  const chk = e.target.closest(".sso-check");
  if (!chk) return;
  if (chk.checked) selectedIds.add(chk.dataset.id);
  else selectedIds.delete(chk.dataset.id);
  syncSelection();
});
$("ssoAccounts").addEventListener("click", (e) => {
  const mig = e.target.closest(".sso-migrate");
  if (mig) { startMigration([mig.dataset.id], false); return; }
  const tgl = e.target.closest(".sso-toggle");
  if (tgl) {
    if (tgl.dataset.scope === "channel") {
      toggleSsoAccount({ key: tgl.dataset.key, disabled: tgl.dataset.disabled !== "1", scope: "channel" });
    } else {
      toggleSsoAccount({ id: tgl.dataset.id, disabled: tgl.dataset.disabled !== "1" });
    }
    return;
  }
  const del = e.target.closest(".sso-delete");
  if (del) { deleteSsoAccount(del.dataset.id, del); return; }
});
$("migrateSelected").addEventListener("click", () => startMigration([...selectedIds], false));
$("migrateAll").addEventListener("click", () => startMigration([], true));
$("migrateResume").addEventListener("click", resumeMigration);
$("migrateRows").addEventListener("click", (e) => {
  const openBtn = e.target.closest(".open-confirm");
  if (openBtn) { openManualConfirm(openBtn.dataset.index); return; }
  const doneBtn = e.target.closest(".done-confirm");
  if (doneBtn) finishManualConfirm(doneBtn.dataset.index);
});

updateSsoLineCount();
loadConfig();
loadSsoAccounts();
loadBuildAccounts();
