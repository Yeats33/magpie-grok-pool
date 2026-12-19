import test from "node:test";
import assert from "node:assert/strict";
import { normalizeConsoleRequestBody } from "../lib/console-client.mjs";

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

test("request body validation", () => {
  assert.throws(() => normalizeConsoleRequestBody("not json", spec43), /JSON 无效/);
  assert.throws(() => normalizeConsoleRequestBody([], spec43), /JSON 对象/);
});
