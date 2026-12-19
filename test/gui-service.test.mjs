import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPageService, GUI_PORT } from "../lib/gui-service.mjs";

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

test("SSO list combines Web/Console channels and computes migration association; Build list is read-only", async () => {
  const future = Date.now() + 3600_000;
  const ctx = await bootWithAuth({
    grok: { type: "oauth", refresh: "/tmp/build-home", access: "a", expires: future, accountId: "build@example.com" },
    "grok-web#aaa": { type: "api", key: "grok-sso", accountId: "build@example.com", metadata: { email: "build@example.com", sso: "s1", disabled: false } },
    "grok-console#bbb": { type: "api", key: "grok-sso", accountId: "console@example.com", metadata: { email: "console@example.com", sso: "s2", disabled: false, cursorMerged: true } },
    "grok-web#ccc": { type: "api", key: "grok-sso", accountId: "recorded@example.com", metadata: { email: "recorded@example.com", sso: "s3", migratedKey: "grok#rec", migratedAt: "2026-01-01T00:00:00.000Z" } },
    "grok#rec": { type: "oauth", refresh: "/tmp/rec", access: "b", expires: future, accountId: "recorded@example.com" },
  });
  try {
    const sso = await ctx.get("/api/sso/accounts");
    assert.equal(sso.status, 200);
    const byKey = Object.fromEntries(sso.body.accounts.map((a) => [a.key, a]));
    assert.equal(sso.body.accounts.length, 3);
    assert.equal(byKey["grok-web#aaa"].channel, "Web");
    assert.equal(byKey["grok-web#aaa"].migrated, true);
    assert.equal(byKey["grok-web#aaa"].migratedKey, "grok");
    assert.equal(byKey["grok-web#aaa"].migratedByEmail, true);
    assert.equal(byKey["grok-console#bbb"].channel, "Console");
    assert.equal(byKey["grok-console#bbb"].migrated, false);
    assert.equal(byKey["grok-web#ccc"].migrated, true);
    assert.equal(byKey["grok-web#ccc"].migratedKey, "grok#rec");
    assert.equal(byKey["grok-web#ccc"].migratedRecorded, true);
    assert.ok(byKey["grok-web#ccc"].migratedAt);
    const build = await ctx.get("/api/build/accounts");
    assert.equal(build.status, 200);
    assert.deepEqual(build.body.accounts.map((a) => a.key).sort(), ["grok", "grok#rec"].sort());
    assert.ok(build.body.accounts.every((a) => a.status === "有效"));
    // SSO delete/toggle guard: never touch Build keys
    const del = await ctx.post("/api/sso/delete", { key: "grok#rec" });
    assert.equal(del.status, 400);
    assert.match(del.body.error, /provider 参数无效|invalid pool account key/);
    const toggle = await ctx.post("/api/sso/toggle", { key: "grok", disabled: true });
    assert.equal(toggle.status, 400);
    // toggle/delete SSO account works
    const t = await ctx.post("/api/sso/toggle", { key: "grok-console#bbb", disabled: true });
    assert.equal(t.status, 200);
    assert.equal(t.body.accounts.find((a) => a.key === "grok-console#bbb").disabled, true);
  } finally {
    await ctx.close();
  }
});

test("SSO import job runs and skips duplicate emails per channel without network", async () => {
  const ctx = await bootWithAuth({
    "grok-web#a": { type: "api", key: "grok-sso", accountId: "a@example.com", metadata: { email: "a@example.com", sso: "s1" } },
    "grok-console#b": { type: "api", key: "grok-sso", accountId: "b@example.com", metadata: { email: "b@example.com", sso: "s2", cursorMerged: true } },
  });
  try {
    for (const [channel, email] of [["web", "a@example.com"], ["console", "b@example.com"]]) {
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
      assert.equal(job.items[0].status, "skipped");
      assert.match(job.items[0].message, /跳过/);
    }
  } finally {
    await ctx.close();
  }
});

test("migration job skips existing Build email, records association and never duplicates grok keys", async () => {
  const future = Date.now() + 3600_000;
  const auth = {
    grok: { type: "oauth", refresh: "/tmp/build-home", access: "a", expires: future, accountId: "build@example.com" },
    "grok-web#aaa": { type: "api", key: "grok-sso", accountId: "build@example.com", metadata: { email: "build@example.com", sso: "s1", disabled: false } },
    "grok-console#bbb": { type: "api", key: "grok-sso", accountId: "Build@Example.com", metadata: { email: "Build@Example.com", sso: "s2", disabled: false, cursorMerged: true } },
    "grok-web#ccc": { type: "api", key: "grok-sso", accountId: "fresh@example.com", metadata: { email: "fresh@example.com", sso: "s3", disabled: false } },
  };
  const ctx = await bootWithAuth(auth);
  try {
    // select both same-email SSO rows; existing Build email skips both and marks associations
    const r = await ctx.post("/api/sso/migrate", { keys: ["grok-web#aaa", "grok-console#bbb"], exitMode: "direct", pauseThreshold: 2, concurrency: 2 });
    assert.equal(r.status, 200);
    let job;
    for (let i = 0; i < 40; i++) {
      await new Promise((res) => setTimeout(res, 100));
      job = (await ctx.get("/api/sso/migrate/job?id=" + r.body.jobId)).body;
      if (job.finished) break;
    }
    assert.ok(job.finished);
    assert.equal(job.items.length, 2);
    assert.deepEqual(job.items.map((i) => i.status), ["skipped", "skipped"]);
    assert.ok(job.items.every((i) => i.buildKey === "grok" && i.message.includes("已在 Build 号池")));
    const stored = JSON.parse(readFileSync(join(ctx.dir, "magpie", "plugin-auth.json"), "utf8"));
    assert.equal(stored["grok-web#aaa"].metadata.migratedKey, "grok");
    assert.equal(stored["grok-web#aaa"].metadata.sso, "s1");
    assert.equal(stored["grok-console#bbb"].metadata.migratedKey, "grok");
    assert.equal(stored["grok-web#ccc"].metadata.migratedKey, undefined);
    assert.deepEqual(Object.keys(stored).filter((k) => k === "grok" || k.startsWith("grok#")), ["grok"]);
    // allUnmigrated only selects the remaining fresh account; Build existing rows excluded
    const all = await ctx.get("/api/sso/accounts");
    const unmigrated = all.body.accounts.filter((a) => !a.migrated).map((a) => a.key);
    assert.deepEqual(unmigrated, ["grok-web#ccc"]);
    // delete works for SSO row, leaves Build intact
    const del = await ctx.post("/api/sso/delete", { key: "grok-web#ccc" });
    assert.equal(del.status, 200);
    assert.equal(del.body.accounts.some((a) => a.key === "grok-web#ccc"), false);
    const stored2 = JSON.parse(readFileSync(join(ctx.dir, "magpie", "plugin-auth.json"), "utf8"));
    assert.ok(stored2.grok);
    // empty import text rejected
    const imp = await ctx.post("/api/sso/import", { text: "", channel: "web" });
    assert.equal(imp.status, 400);
    // invalid channel falls back to web; no entries still 400
    const imp2 = await ctx.post("/api/sso/import", { text: "# only comment", channel: "bogus" });
    assert.equal(imp2.status, 400);
  } finally {
    await ctx.close();
  }
});
