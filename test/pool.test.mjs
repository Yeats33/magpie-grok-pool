import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listAccounts, listAllAccounts, getAccountDetail, upsertAccount, removeAccount, setAccountDisabled,
  readPluginAuth, pluginAuthPath, withMigrationStatus, markAccountMigrated, aggregateAccounts,
} from "../lib/pool.mjs";
import { listGrokAccounts, registerAccount } from "../lib/build/store.mjs";

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), "grok-pool-unit-"));
  process.env.XDG_CONFIG_HOME = dir;
  return dir;
}

test("upsert writes provider#hash keys, 0600, and never touches grok keys", async () => {
  const dir = tempHome();
  mkdirSync(join(dir, "magpie"), { recursive: true });
  writeFileSync(pluginAuthPath(), JSON.stringify({
    grok: { type: "oauth", refresh: "/tmp/x", access: "a", expires: 1, accountId: "build@example.com" },
    "grok#deadbeef": { type: "oauth", refresh: "/tmp/y", access: "b", expires: 1, accountId: "build2@example.com" },
  }, null, 2));
  const before = readFileSync(pluginAuthPath(), "utf8");
  const r1 = await upsertAccount(null, "grok-web", { sso: "sso-token-1", email: "a@example.com", userId: "u1", tier: "basic" });
  assert.match(r1.key, /^grok-web#[0-9a-f]{12}$/);
  assert.equal(r1.updated, false);
  const r2 = await upsertAccount(null, "grok-console", { sso: "sso-token-1", email: "a@example.com", cursorMerged: true });
  assert.match(r2.key, /^grok-console#[0-9a-f]{12}$/);
  assert.notEqual(r1.key, r2.key);
  // reimport same email in same provider returns the existing key without replacing its token
  const r3 = await upsertAccount(null, "grok-web", { sso: "sso-token-1-new", email: "A@example.com", tier: "super" });
  assert.equal(r3.key, r1.key);
  assert.equal(r3.updated, true);
  assert.equal(r3.existing, true);
  const all = readPluginAuth();
  assert.ok(all.grok && all["grok#deadbeef"]);
  assert.deepEqual(all.grok, JSON.parse(before).grok);
  assert.deepEqual(all["grok#deadbeef"], JSON.parse(before)["grok#deadbeef"]);
  assert.equal(Object.keys(all).filter((k) => k.startsWith("grok-web#")).length, 1);
  assert.equal(Object.keys(all).filter((k) => k.startsWith("grok-console#")).length, 1);
  assert.equal(statSync(pluginAuthPath()).mode & 0o777, 0o600);
  const web = listAccounts("grok-web");
  assert.equal(web.length, 1);
  assert.equal(web[0].email, "a@example.com");
  assert.equal(web[0].tier, "basic");
  assert.ok(!JSON.stringify(web).includes("sso-token"));
  assert.equal(all[r1.key].metadata.sso, "sso-token-1");
  // build store only sees grok / grok# keys
  const build = listGrokAccounts();
  assert.deepEqual(build.map((a) => a.key).sort(), ["grok", "grok#deadbeef"].sort());
});

test("concurrent same-channel upserts serialize and preserve the first SSO token", async () => {
  tempHome();
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "magpie"), { recursive: true });
  writeFileSync(pluginAuthPath(), "{}");
  const writes = [];
  const client = { auth: { set: async (o) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const all = readPluginAuth();
    all[o.path.id] = o.body;
    writeFileSync(pluginAuthPath(), JSON.stringify(all, null, 2));
    writes.push(o);
  } } };
  const results = await Promise.all([
    upsertAccount(client, "grok-web", { sso: "token-A", email: "same@example.com" }),
    upsertAccount(client, "grok-web", { sso: "token-B", email: "SAME@example.com" }),
  ]);
  assert.equal(results[0].key, results[1].key);
  assert.equal(writes.length, 1);
  assert.equal(readPluginAuth()[results[0].key].metadata.sso, "token-A");
});

test("concurrent Build allocation returns an existing key and never writes a second credential", async () => {
  tempHome();
  mkdirSync(join(process.env.XDG_CONFIG_HOME, "magpie"), { recursive: true });
  writeFileSync(pluginAuthPath(), JSON.stringify({ grok: { type: "oauth", accountId: "other@example.com" } }));
  const writes = [];
  const client = { auth: { set: async (o) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const all = readPluginAuth();
    all[o.path.id] = o.body;
    writeFileSync(pluginAuthPath(), JSON.stringify(all, null, 2));
    writes.push(o);
  } } };
  const rec = (access) => ({ accessToken: access, refreshToken: `r-${access}`, idToken: "", expiresMs: Date.now() + 60000, expired: new Date(Date.now() + 60000).toISOString(), createdAt: new Date().toISOString(), email: "same@example.com", sub: "user" });
  const results = await Promise.all([registerAccount(client, rec("A")), registerAccount(client, rec("B"))]);
  assert.equal(results[0].key, results[1].key);
  assert.equal(results[1].existing, true);
  assert.equal(writes.length, 1);
  assert.equal(readPluginAuth()[results[0].key].access, "A");
});

test("missing email identities use stable user IDs and do not collapse into generic Grok", () => {
  const out = aggregateAccounts([
    { key: "grok-web#one", provider: "grok-web", email: "", userId: "user-one" },
    { key: "grok-console#one", provider: "grok-console", email: "", userId: "user-one" },
    { key: "grok-web#two", provider: "grok-web", email: "", userId: "user-two" },
  ], []);
  assert.equal(out.length, 2);
  const one = out.find((x) => x.id === "uid:user-one");
  assert.deepEqual(one.keys.sort(), ["grok-console#one", "grok-web#one"]);
  assert.equal(out.some((x) => x.id === "email:grok"), false);
});

test("toggle, remove and reject non-pool keys", async () => {
  tempHome();
  const { key } = await upsertAccount(null, "grok-web", { sso: "tok", email: "b@example.com" });
  await setAccountDisabled(null, "grok-web", key, true);
  assert.equal(listAccounts("grok-web")[0].disabled, true);
  await setAccountDisabled(null, "grok-web", key, false);
  assert.equal(listAccounts("grok-web")[0].disabled, false);
  await assert.rejects(() => removeAccount(null, "grok-web", "grok#x"), /invalid pool account key/);
  await assert.rejects(() => removeAccount(null, "grok-web", "grok"), /invalid pool account key/);
  await assert.rejects(() => setAccountDisabled(null, "grok-web", "grok#x", true), /invalid pool account key/);
  await removeAccount(null, "grok-web", key);
  assert.equal(listAccounts("grok-web").length, 0);
});

test("upsert uses client.auth.set with the exact pool key", async () => {
  tempHome();
  const writes = [];
  const client = { auth: { set: async (o) => { writes.push(o); }, remove: async (o) => { writes.push({ remove: o }); } } };
  const r = await upsertAccount(client, "grok-web", { sso: "tok", email: "c@example.com" });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path.id, r.key);
  assert.match(r.key, /^grok-web#/);
  assert.equal(writes[0].body.metadata.sso, "tok");
  await removeAccount(client, "grok-web", r.key);
  assert.equal(writes[1].remove.path.id, r.key);
});


test("withMigrationStatus joins Web/Console rows with Build accounts", () => {
  const now = new Date().toISOString();
  const accounts = [
    { key: "grok-web#a", provider: "grok-web", email: "a@example.com", migratedKey: "grok#ka", migratedAt: now },
    { key: "grok-console#a", provider: "grok-console", email: "A@example.com", migratedKey: "" },
    { key: "grok-web#b", provider: "grok-web", email: "b@example.com", migratedKey: "grok#gone" },
  ];
  const build = [{ key: "grok", email: "a@example.com" }, { key: "grok#ka", email: "x@example.com" }];
  const out = withMigrationStatus(accounts, build);
  assert.equal(out[0].channel, "Web");
  assert.equal(out[0].migrated, true);
  assert.equal(out[0].migratedKey, "grok#ka");
  assert.equal(out[0].migratedRecorded, true);
  assert.equal(out[1].channel, "Console");
  assert.equal(out[1].migrated, true);
  assert.equal(out[1].migratedKey, "grok");
  assert.equal(out[1].migratedByEmail, true);
  // stale migratedKey whose Build account no longer exists is not treated as migrated
  assert.equal(out[2].migrated, false);
  assert.equal(out[2].migratedKey, "");
});

test("getAccountDetail, listAllAccounts and markAccountMigrated", async () => {
  tempHome();
  const w = await upsertAccount(null, "grok-web", { sso: "tok-w", email: "w@example.com", tier: "basic" });
  const c = await upsertAccount(null, "grok-console", { sso: "tok-c", email: "c@example.com", cursorMerged: true });
  const all = listAllAccounts();
  assert.equal(all.length, 2);
  const detail = getAccountDetail(w.key);
  assert.equal(detail.provider, "grok-web");
  assert.equal(detail.channel, "Web");
  assert.equal(detail.sso, "tok-w");
  assert.equal(detail.email, "w@example.com");
  await markAccountMigrated(null, "grok-web", w.key, { buildKey: "grok#k1", buildEmail: "W@example.com" });
  const after = listAccounts("grok-web")[0];
  assert.equal(after.migratedKey, "grok#k1");
  assert.equal(after.migratedEmail, "w@example.com");
  assert.ok(after.migratedAt);
  assert.equal(getAccountDetail(w.key).sso, "tok-w");
  assert.equal(getAccountDetail(c.key).sso, "tok-c");
  assert.throws(() => getAccountDetail("grok#x"), /invalid pool account key/);
  await assert.rejects(() => markAccountMigrated(null, "grok-web", "grok#x", { buildKey: "grok" }), /invalid pool account key/);
});


test("aggregateAccounts merges Web/Console credentials by email identity", () => {
  const now = new Date().toISOString();
  const accounts = [
    { key: "grok-web#a", provider: "grok-web", email: "a@example.com", tier: "basic", disabled: false, migrated: false, migratedKey: "", migratedAt: "", migratedRecorded: false, migratedByEmail: false },
    { key: "grok-console#a", provider: "grok-console", email: "A@example.com", tier: "", disabled: true, migrated: false, migratedKey: "", migratedAt: "", migratedRecorded: false, migratedByEmail: false },
    { key: "grok-web#b", provider: "grok-web", email: "b@example.com", tier: "super", disabled: true, migrated: false, migratedKey: "", migratedAt: "", migratedRecorded: false, migratedByEmail: false },
    { key: "grok-web#c", provider: "grok-web", email: "c@example.com", tier: "heavy", disabled: false, migrated: true, migratedKey: "grok#k", migratedAt: now, migratedRecorded: true, migratedByEmail: false },
  ];
  const build = [{ key: "grok#k", email: "c@example.com" }];
  const out = aggregateAccounts(accounts, build);
  assert.equal(out.length, 3);
  const a = out.find((g) => g.email.toLowerCase() === "a@example.com");
  assert.equal(a.id, "email:a@example.com");
  assert.deepEqual(a.keys.sort(), ["grok-console#a", "grok-web#a"]);
  assert.deepEqual(a.channelLabels, ["Web", "Console"]);
  assert.equal(a.disabled, false);
  assert.equal(a.partialDisabled, true);
  assert.equal(a.channels.web.disabled, false);
  assert.equal(a.channels.console.disabled, true);
  const b = out.find((g) => g.email === "b@example.com");
  assert.equal(b.disabled, true);
  assert.equal(b.partialDisabled, false);
  const c = out.find((g) => g.email === "c@example.com");
  assert.equal(c.migrated, true);
  assert.equal(c.migratedKey, "grok#k");
  // identical email across providers with same key base aggregates too
  assert.equal(new Set(out.map((g) => g.id)).size, out.length);
});
