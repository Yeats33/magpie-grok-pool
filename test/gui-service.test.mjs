import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPageService, GUI_PORT } from "../lib/gui-service.mjs";

test("page service serves relative-asset UI, requires session and never allows grok keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grok-pool-gui-"));
  process.env.XDG_CONFIG_HOME = dir;
  const port = GUI_PORT + 100 + Math.floor(Math.random() * 500);
  const server = await startPageService({ port });
  const base = `http://127.0.0.1:${port}`;
  try {
    const uiRes = await fetch(base + "/ui", { headers: { Origin: "null" } });
    const ui = await uiRes.text();
    assert.equal(uiRes.status, 200);
    assert.ok(ui.includes("Grok 号池"));
    assert.ok(ui.includes("Web 号池"));
    assert.ok(ui.includes("Console 号池"));
    assert.ok(ui.includes("Grok Build 迁移中"));
    assert.ok(!ui.includes('"/ui/'));
    assert.match(uiRes.headers.get("content-security-policy") || "", /connect-src 'self'/);
    const cap = ui.match(/name="gb-session" content="([0-9a-f]+)"/)[1];
    assert.ok(cap.length >= 32);
    // relative assets
    const js = await fetch(base + "/assets/app.js", { headers: { Origin: "null" } });
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") || "", /javascript/);
    // wrong origin denied
    const badOrigin = await fetch(base + "/ui", { headers: { Origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);
    // API requires session
    const noSession = await fetch(base + "/api/pool?provider=grok-web", { headers: { Origin: "null" } });
    assert.equal(noSession.status, 403);
    const empty = await fetch(base + "/api/pool?provider=grok-web", { headers: { Origin: "null", "X-GB-Session": cap } });
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json()).accounts, []);
    // deleting a grok key rejected
    const del = await fetch(base + "/api/pool/delete", {
      method: "POST",
      headers: { Origin: "null", "X-GB-Session": cap, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "grok-web", key: "grok#deadbeef" }),
    });
    assert.equal(del.status, 400);
    assert.match((await del.json()).error, /invalid pool account key/);
    // build accounts endpoint only reports grok keys
    const acc = await fetch(base + "/api/accounts", { headers: { Origin: "null", "X-GB-Session": cap } });
    assert.equal(acc.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
