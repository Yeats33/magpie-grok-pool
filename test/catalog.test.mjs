import test from "node:test";
import assert from "node:assert/strict";
import {
  webModelsForTier, webModelRows, consoleModelRows, inferWebTier, resolveModel, modelIdOf,
} from "../lib/catalog.mjs";

test("Web catalog is filtered by account tier", () => {
  assert.deepEqual(webModelsForTier("basic").map((m) => m.id), ["grok-chat-fast"]);
  assert.deepEqual(webModelsForTier("super").map((m) => m.id), ["grok-chat-fast", "grok-chat-auto", "grok-chat-expert"]);
  assert.equal(webModelsForTier("heavy").length, 4);
  // unknown tier falls back to basic
  assert.deepEqual(webModelsForTier("").map((m) => m.id), ["grok-chat-fast"]);
  const rows = webModelRows("super");
  assert.ok(rows["grok-chat-auto"]);
  assert.ok(!rows["grok-chat-heavy"]);
  assert.equal(rows["grok-chat-fast"].api.npm, "@ai-sdk/openai-compatible");
  assert.equal(rows["grok-chat-fast"].capabilities.toolcall, false);
});

test("Console catalog exposes text models with Responses npm", () => {
  const rows = consoleModelRows();
  assert.ok(rows["grok-4.3"]);
  assert.ok(rows["grok-build-0.1"]);
  assert.equal(rows["grok-4.3"].api.npm, "@ai-sdk/openai");
  assert.equal(rows["grok-4.3"].capabilities.toolcall, true);
  assert.deepEqual(Object.keys(rows["grok-4.3"].variants), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(Object.keys(rows["grok-4.20-0309-non-reasoning"].variants), []);
});

test("inferWebTier mirrors grok2api quota shapes", () => {
  assert.equal(inferWebTier([{ mode: "fast", total: 30 }, { mode: "auto", total: 7 }]), "basic");
  assert.equal(inferWebTier([{ mode: "fast", total: 140 }, { mode: "auto", total: 50 }]), "super");
  assert.equal(inferWebTier([{ mode: "fast", total: 400 }, { mode: "auto", total: 150 }]), "heavy");
  assert.equal(inferWebTier([]), "");
});

test("model resolution strips provider prefix", () => {
  assert.equal(resolveModel("grok-web", "grok-web/grok-chat-fast")?.id, "grok-chat-fast");
  assert.equal(resolveModel("grok-console", "grok-console/grok-4.5")?.id, "grok-4.5");
  assert.equal(resolveModel("grok-console", "nope"), null);
  assert.equal(modelIdOf("grok-console", "grok-console/grok-4.7"), "grok-4.7");
});
