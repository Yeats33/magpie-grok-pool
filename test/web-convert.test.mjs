import test from "node:test";
import assert from "node:assert/strict";
import { flattenMessages, quotaToUsage } from "../lib/web-client.mjs";

test("flattenMessages builds a prompt from chat messages", () => {
  const p = flattenMessages([
    { role: "system", content: "be brief" },
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "assistant", content: "hi" },
    { role: "user", content: "again" },
  ]);
  assert.match(p, /System:\nbe brief/);
  assert.match(p, /User:\nhello/);
  assert.match(p, /Assistant:\nhi/);
  assert.match(p, /User:\nagain/);
});

test("quotaToUsage maps remaining/total to used percent and amount", () => {
  const w = quotaToUsage({ windows: [{ mode: "fast", name: "Fast", total: 30, remaining: 29, windowSizeSeconds: 86400, resetsAt: new Date().toISOString() }] });
  assert.equal(w.length, 1);
  assert.ok(Math.abs(w[0].used - 3.3333) < 0.01);
  assert.equal(w[0].amount, 1);
  assert.equal(w[0].limit, 30);
  assert.equal(w[0].unit, "requests");
  assert.match(w[0].display, /29\/30 left/);
});
