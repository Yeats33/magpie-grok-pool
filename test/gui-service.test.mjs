import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPageService, GUI_PORT, migrationCandidatesForGroup, migrationCanFallback } from "../lib/gui-service.mjs";

async function bootWithAuth(entries) {
  const dir = mkdtempSync(join(tmpdir(), "grok-pool-gui-"));
  process.env.XDG_CONFIG_HOME = dir;
  mkdirSync(join(dir, "magpie"), { recursive: true });
  writeFileSync(join(dir, "magpie", "plugin-auth.json"), JSON.stringify(entries, null, 2));
  const port = GUI_PORT + 100 + Math.floor(Math.random() * 500);
  const server = await startPageService({ port });
  const base = `http://127.0.0.1:${port}`;
  const uiRes = await fetch(base + "/ui", { headers: { Origin: "null" } });
  const ui = await uiRes.text();
  const cap = ui.match(/name="gb-session" content="([0-9a-f]+)"/)[1];
  const headers = { Origin: "null", "X-GB-Session": cap, "Content-Type": "application/json" };
  const get = (path) => fetch(base + path, { headers }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const post = (path, body) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  return { dir, server, base, ui, uiRes, cap, headers, get, post, close: () => new Promise((r) => server.close(r)) };
}

test("migration candidates prefer usable Console when Web is disabled, and unauthorized Web can fall back", async () => {
  const ctx = await bootWithAuth({
    "grok-web#x": { type: "api", key: "grok-sso", accountId: "x@example.com", metadata: { email: "x@example.com", sso: "web-token", disabled: true } },
    "grok-console#x": { type: "api", key: "grok-sso", accountId: "x@example.com", metadata: { email: "x@example.com", sso: "console-token", disabled: false } },
  });
  try {
    const group = (await ctx.get("/api/sso/accounts")).body.accounts[0];
    const candidates = migrationCandidatesForGroup(group);
    assert.equal(candidates[0].provider, "grok-console");
    assert.equal(migrationCanFallback({ code: "unauthorized" }, 0, [{}, {}]), true);
    assert.equal(migrationCanFallback({ code: "browser_verification" }, 0, [{}, {}]), false);
    assert.equal(migrationCanFallback({ code: "unauthorized" }, 1, [{}, {}]), false);
  } finally {
    await ctx.close();
  }
});

test("page has two pools: SSO 号池 + read-only Build 号池, no raw Build import tab", async () => {
  const ctx = await bootWithAuth({});
  try {
    const ui = ctx.ui;
    assert.equal(ctx.uiRes.status, 200);
    assert.ok(ui.includes("SSO 号池"));
    assert.ok(ui.includes("Build 号池"));
    assert.ok(ui.includes("迁移到 Build"));
    assert.ok(ui.includes("迁移全部未迁移"));
    assert.ok(ui.includes("importChannel"));
    assert.ok(!ui.includes("Grok Build 迁移中"));
    assert.ok(!ui.includes("批量转换为 Grok Build"));
    assert.ok(!ui.includes('"/ui/'));
    assert.match(ctx.uiRes.headers.get("content-security-policy") || "", /connect-src 'self'/);
    const js = await fetch(ctx.base + "/assets/app.js", { headers: { Origin: "null" } });
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") || "", /javascript/);
    const badOrigin = await fetch(ctx.base + "/ui", { headers: { Origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);
    assert.equal((await fetch(ctx.base + "/api/sso/accounts", { headers: { Origin: "null" } })).status, 403);
  } finally {
    await ctx.close();
  }
});

test("SSO list aggregates same-email Web/Console credentials into one entry with both channels", async () => {
  const future = Date.now() + 3600_000;
  const ctx = await bootWithAuth({
    grok: { type: "oauth", refresh: "/tmp/build-home", access: "a", expires: future, accountId: "build@example.com" },
    "grok-web#aaa": { type: "api", key: "grok-sso", accountId: "linked@example.com", metadata: { email: "linked@example.com", sso: "s1", disabled: false, tier: "super" } },
    "grok-console#aaa": { type: "api", key: "grok-sso", accountId: "Linked@Example.com", metadata: { email: "Linked@Example.com", sso: "s1", disabled: false, cursorMerged: true } },
    "grok-web#bbb": { type: "api", key: "grok-sso", accountId: "webonly@example.com", metadata: { email: "webonly@example.com", sso: "s2" } },
    "grok-web#ccc": { type: "api", key: "grok-sso", accountId: "build@example.com", metadata: { email: "build@example.com", sso: "s3", migratedKey: "grok", migratedAt: "2026-01-01T00:00:00.000Z" } },
  });
  try {
    const sso = await ctx.get("/api/sso/accounts");
    assert.equal(sso.status, 200);
    assert.equal(sso.body.accounts.length, 3, "no duplicate rows for same identity");
    const byEmail = Object.fromEntries(sso.body.accounts.map((a) => [a.email.toLowerCase(), a]));
    const linked = byEmail["linked@example.com"];
    assert.equal(linked.id, "email:linked@example.com");
    assert.deepEqual(Object.keys(linked.channels).sort(), ["console", "web"]);
    assert.equal(linked.channels.web.key, "grok-web#aaa");
    assert.equal(linked.channels.console.key, "grok-console#aaa");
    assert.deepEqual(linked.keys.sort(), ["grok-console#aaa", "grok-web#aaa"]);
    assert.deepEqual(linked.channelLabels, ["Web", "Console"]);
    assert.equal(linked.tier, "super");
    assert.equal(linked.migrated, false);
    // single-channel identity
    const webonly = byEmail["webonly@example.com"];
    assert.deepEqual(Object.keys(webonly.channels), ["web"]);
    assert.deepEqual(webonly.channelLabels, ["Web"]);
    // identity already in Build is flagged migrated via email association
    const build = byEmail["build@example.com"];
    assert.equal(build.migrated, true);
    assert.equal(build.migratedKey, "grok");
    // Build list remains one row per grok key
    const b = await ctx.get("/api/build/accounts");
    assert.deepEqual(b.body.accounts.map((a) => a.key), ["grok"]);
    // reject Build key targets
    const del = await ctx.post("/api/sso/delete", { key: "grok" });
    assert.equal(del.status, 400);
    const toggle = await ctx.post("/api/sso/toggle", { key: "grok", disabled: true });
    assert.equal(toggle.status, 400);
  } finally {
    await ctx.close();
  }
});

test("merged toggle/delete apply to all channel credentials; per-channel scope works", async () => {
  const ctx = await bootWithAuth({
    "grok-web#aaa": { type: "api", key: "grok-sso", accountId: "linked@example.com", metadata: { email: "linked@example.com", sso: "s1", disabled: false } },
    "grok-console#aaa": { type: "api", key: "grok-sso", accountId: "linked@example.com", metadata: { email: "linked@example.com", sso: "s1", disabled: false, cursorMerged: true } },
    "grok-web#bbb": { type: "api", key: "grok-sso", accountId: "other@example.com", metadata: { email: "other@example.com", sso: "s2", disabled: false } },
  });
  try {
    const id = "email:linked@example.com";
    let r = await ctx.post("/api/sso/toggle", { id, disabled: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.toggled.sort(), ["grok-console#aaa", "grok-web#aaa"]);
    let linked = r.body.accounts.find((a) => a.id === id);
    assert.equal(linked.disabled, true);
    assert.equal(linked.partialDisabled, false);
    assert.equal(linked.channels.web.disabled, true);
    assert.equal(linked.channels.console.disabled, true);
    // per-channel enable only Web
    r = await ctx.post("/api/sso/toggle", { key: "grok-web#aaa", scope: "channel", disabled: false });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.toggled, ["grok-web#aaa"]);
    linked = r.body.accounts.find((a) => a.id === id);
    assert.equal(linked.disabled, false);
    assert.equal(linked.partialDisabled, true);
    assert.equal(linked.channels.web.disabled, false);
    assert.equal(linked.channels.console.disabled, true);
    // merged delete removes both channel keys, leaves other identity
    r = await ctx.post("/api/sso/delete", { id });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.deleted.sort(), ["grok-console#aaa", "grok-web#aaa"]);
    assert.deepEqual(r.body.accounts.map((a) => a.id), ["email:other@example.com"]);
    const stored = JSON.parse(readFileSync(join(ctx.dir, "magpie", "plugin-auth.json"), "utf8"));
    assert.deepEqual(Object.keys(stored), ["grok-web#bbb"]);
  } finally {
    await ctx.close();
  }
});

test("SSO import job skips duplicate emails per channel without network", async () => {
  const ctx = await bootWithAuth({
    "grok-web#a": { type: "api", key: "grok-sso", accountId: "a@example.com", metadata: { email: "a@example.com", sso: "s1" } },
    "grok-console#a": { type: "api", key: "grok-sso", accountId: "a@example.com", metadata: { email: "a@example.com", sso: "s1", cursorMerged: true } },
    "grok-console#b": { type: "api", key: "grok-sso", accountId: "b@example.com", metadata: { email: "b@example.com", sso: "s2", cursorMerged: true } },
  });
  try {
    for (const [channel, email] of [["web", "a@example.com"], ["console", "b@example.com"], ["both", "a@example.com"]]) {
      const r = await ctx.post("/api/sso/import", { text: `${email}|pass|sso=fake`, channel });
      assert.equal(r.status, 200);
      let job;
      for (let i = 0; i < 30; i++) {
        await new Promise((res) => setTimeout(res, 50));
        job = (await ctx.get("/api/sso/import/job?id=" + r.body.jobId)).body;
        if (job.finished) break;
      }
      assert.equal(job.error, "");
      assert.equal(job.finished, true);
      assert.equal(job.done, 1);
      if (channel === "both") {
        // both channels already present for a@example.com -> short-circuit skip
        assert.equal(job.items[0].status, "skipped");
      } else {
        assert.equal(job.items[0].status, "skipped");
      }
      assert.match(job.items[0].message, /跳过/);
    }
  } finally {
    await ctx.close();
  }
});

test("migration job is per identity: skips existing Build email once, records association on all channel keys", async () => {
  const future = Date.now() + 3600_000;
  const ctx = await bootWithAuth({
    grok: { type: "oauth", refresh: "/tmp/build-home", access: "a", expires: future, accountId: "build@example.com" },
    "grok-web#aaa": { type: "api", key: "grok-sso", accountId: "build@example.com", metadata: { email: "build@example.com", sso: "s1", disabled: false } },
    "grok-console#aaa": { type: "api", key: "grok-sso", accountId: "build@example.com", metadata: { email: "build@example.com", sso: "s1", disabled: false, cursorMerged: true } },
    "grok-web#ccc": { type: "api", key: "grok-sso", accountId: "fresh@example.com", metadata: { email: "fresh@example.com", sso: "s3", disabled: false } },
  });
  try {
    // migrate by merged identity id (same identity also passed by a channel key -> still ONE item)
    const r = await ctx.post("/api/sso/migrate", { ids: ["email:build@example.com", "grok-console#aaa"], exitMode: "direct", pauseThreshold: 2, concurrency: 2 });
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 1);
    let job;
    for (let i = 0; i < 40; i++) {
      await new Promise((res) => setTimeout(res, 100));
      job = (await ctx.get("/api/sso/migrate/job?id=" + r.body.jobId)).body;
      if (job.finished) break;
    }
    assert.ok(job.finished);
    assert.equal(job.items.length, 1);
    assert.equal(job.items[0].status, "skipped");
    assert.equal(job.items[0].buildKey, "grok");
    assert.equal(job.items[0].channel, "Web + Console");
    assert.deepEqual(job.items[0].ssoKeys.sort(), ["grok-console#aaa", "grok-web#aaa"]);
    assert.match(job.items[0].message, /已在 Build 号池/);
    const stored = JSON.parse(readFileSync(join(ctx.dir, "magpie", "plugin-auth.json"), "utf8"));
    assert.equal(stored["grok-web#aaa"].metadata.migratedKey, "grok");
    assert.equal(stored["grok-console#aaa"].metadata.migratedKey, "grok");
    assert.equal(stored["grok-web#aaa"].metadata.sso, "s1");
    assert.equal(stored["grok-web#ccc"].metadata.migratedKey, undefined);
    assert.deepEqual(Object.keys(stored).filter((k) => k === "grok" || k.startsWith("grok#")), ["grok"]);
    // allUnmigrated selects only the fresh identity (one item)
    const all = await ctx.get("/api/sso/accounts");
    const unmigrated = all.body.accounts.filter((a) => !a.migrated).map((a) => a.id);
    assert.deepEqual(unmigrated, ["email:fresh@example.com"]);
    // migrate by stale provider key (no longer exists) yields a clean error item, not a crash
    const stale = await ctx.post("/api/sso/migrate", { keys: ["grok-web#missing"], exitMode: "direct" });
    assert.equal(stale.status, 200);
    let sj;
    for (let i = 0; i < 20; i++) {
      await new Promise((res) => setTimeout(res, 50));
      sj = (await ctx.get("/api/sso/migrate/job?id=" + stale.body.jobId)).body;
      if (sj.finished) break;
    }
    assert.equal(sj.items[0].status, "error");
    assert.match(sj.items[0].message, /不存在或已删除/);
    // delete works for SSO identity, leaves Build intact
    const del = await ctx.post("/api/sso/delete", { id: "email:fresh@example.com" });
    assert.equal(del.status, 200);
    assert.equal(del.body.accounts.some((a) => a.id === "email:fresh@example.com"), false);
    const stored2 = JSON.parse(readFileSync(join(ctx.dir, "magpie", "plugin-auth.json"), "utf8"));
    assert.ok(stored2.grok);
    // empty import text rejected
    const imp = await ctx.post("/api/sso/import", { text: "", channel: "web" });
    assert.equal(imp.status, 400);
    const imp2 = await ctx.post("/api/sso/import", { text: "# only comment", channel: "bogus" });
    assert.equal(imp2.status, 400);
  } finally {
    await ctx.close();
  }
});
