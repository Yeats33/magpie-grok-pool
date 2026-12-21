import test from "node:test";
import assert from "node:assert/strict";
import { normalizeConsoleRequestBody } from "../lib/console-client.mjs";
import { autoCreateApiKeyEnabled } from "../index.mjs";

const spec43 = { id: "grok-4.3", reasoning: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", maxOutputTokens: 1000000 };
const spec42nr = { id: "grok-4.20-0309-non-reasoning", reasoning: false, efforts: [], maxOutputTokens: 1000000 };
const spec45 = { id: "grok-4.5", reasoning: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", maxOutputTokens: 1000000, noSearchTools: true };

test("normalizes stateful fields, model, reasoning, input content", () => {
  const out = normalizeConsoleRequestBody({
    model: "grokgarbage",
    input: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] }],
    store: true,
    previous_response_id: "resp_1",
    metadata: { a: 1 },
    reasoning: { effort: "max" },
    tools: [{ type: "web_search_preview" }, { type: "function", name: "f", parameters: {} }],
    tool_choice: "required",
  }, spec43);
  assert.equal(out.model, "grok-4.3");
  assert.equal(out.store, false);
  assert.equal("previous_response_id" in out, false);
  assert.equal("metadata" in out, false);
  assert.equal(out.reasoning.effort, "xhigh");
  assert.equal(out.include.includes("reasoning.encrypted_content"), true);
  assert.equal(out.input[0].content[0].type, "input_text");
  assert.equal(out.input[0].content[1].type, "input_image");
  assert.equal(out.input[0].content[1].image_url, "data:image/png;base64,AA");
  assert.equal(out.tools[0].type, "web_search");
  assert.equal(out.tools[1].type, "function");
  assert.equal(out.tool_choice, "required");
  assert.equal(out.max_output_tokens, 1000000);
});

test("grok-4.5 strips search tools, non-reasoning drops reasoning", () => {
  const out = normalizeConsoleRequestBody({
    model: "grok-4.5",
    input: "hi",
    reasoning: { effort: "low" },
    tools: [{ type: "web_search" }, { type: "x_search" }, { type: "function", name: "f" }],
  }, spec45);
  assert.deepEqual(out.tools.map((t) => t.type), ["function"]);
  assert.equal(out.tool_choice, "auto");
  const out2 = normalizeConsoleRequestBody({ model: "grok-4.20-0309-non-reasoning", input: "hi", reasoning: { effort: "high" } }, spec42nr);
  assert.equal("reasoning" in out2, false);
  // search-only tools stripped -> tool_choice dropped
  const out3 = normalizeConsoleRequestBody({ model: "grok-4.5", input: "hi", tools: [{ type: "web_search" }], tool_choice: "auto" }, spec45);
  assert.equal("tools" in out3, false);
  assert.equal("tool_choice" in out3, false);
});

test("web_search preserves bounded allowed domain filters", () => {
  const out = normalizeConsoleRequestBody({
    model: "grok-4.3",
    input: "search",
    tools: [{
      type: "web_search",
      filters: { allowed_domains: ["x.com", "twitter.com", " x.com "] },
    }],
  }, spec43);
  assert.deepEqual(out.tools[0], {
    type: "web_search",
    enable_image_understanding: true,
    filters: { allowed_domains: ["x.com", "twitter.com"] },
  });
});

test("web_search keeps the selected Console model while filtering domains", () => {
  const out = normalizeConsoleRequestBody({
    model: "grok-4.7",
    input: "search",
    tools: [{
      type: "web_search",
      filters: { allowed_domains: ["x.com", "twitter.com", "x.com"] },
    }],
  }, {
    id: "grok-4.7",
    reasoning: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    maxOutputTokens: 500000,
  });
  assert.equal(out.model, "grok-4.7");
  assert.deepEqual(out.tools[0].filters, { allowed_domains: ["x.com", "twitter.com"] });
});

test("request body validation", () => {
  assert.throws(() => normalizeConsoleRequestBody("not json", spec43), /JSON 无效/);
  assert.throws(() => normalizeConsoleRequestBody([], spec43), /JSON 对象/);
});

test("Console API key provisioning can be disabled by option or environment", () => {
  assert.equal(autoCreateApiKeyEnabled({}), true);
  assert.equal(autoCreateApiKeyEnabled({ autoCreateApiKey: false }), false);
  assert.equal(autoCreateApiKeyEnabled({ provisionApiKey: false }), false);
  assert.equal(autoCreateApiKeyEnabled({ autoCreateApiKey: true }, { GROK_CONSOLE_AUTO_CREATE_API_KEY: "0" }), true);
  assert.equal(autoCreateApiKeyEnabled({}, { GROK_CONSOLE_AUTO_CREATE_API_KEY: "off" }), false);
  assert.equal(autoCreateApiKeyEnabled({}, { GROK_CONSOLE_AUTO_CREATE_API_KEY: "yes" }), true);
});

test("x_search preserves bounded date, handle, and result filters", () => {
  const out = normalizeConsoleRequestBody({
    model: "grok-4.3",
    input: "search",
    tools: [{
      type: "x_search",
      from_date: "2026-01-01",
      to_date: "2026-01-31",
      max_search_results: 8,
      allowed_x_handles: ["OpenAI", "bad handle", "x"],
      excluded_x_handles: ["spam"],
    }],
  }, spec43);
  assert.deepEqual(out.tools[0], {
    type: "x_search",
    enable_video_understanding: true,
    from_date: "2026-01-01",
    to_date: "2026-01-31",
    max_search_results: 8,
    allowed_x_handles: ["OpenAI", "x"],
    excluded_x_handles: ["spam"],
  });
});
