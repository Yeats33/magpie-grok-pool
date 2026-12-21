import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createXSearchService,
  extractXSearchResults,
  handleXSearchMcpMessage,
} from "../lib/x-search.mjs";
import { resolveModel } from "../lib/catalog.mjs";
import { normalizeConsoleRequestBody } from "../lib/console-client.mjs";

function authFile(rows) {
  const root = mkdtempSync(join(tmpdir(), "grok-x-search-"));
  const dir = join(root, "magpie");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "plugin-auth.json");
  const auth = {};
  for (const [key, email, sso, provider = "grok-console"] of rows) {
    auth[key] = {
      type: "api",
      key: "grok-sso",
      accountId: email,
      metadata: {
        provider,
        email,
        sso,
        ...(provider === "grok-console" ? { apiKeyId: `key-${email}` } : {}),
      },
    };
  }
  writeFileSync(file, JSON.stringify(auth));
  return file;
}

function responseFor(email = "writer@example.com") {
  return Response.json({
    output: [{
      type: "message",
      content: [{
        type: "output_text",
        text: JSON.stringify({
          results: [{
            url: "https://x.com/openai/status/123456789",
            author: "@openai",
            time: "2026-12-20T12:00:00Z",
            text: `post from ${email}`,
          }],
        }),
        annotations: [{
          type: "url_citation",
          url: "https://x.com/openai/status/123456789",
        }],
      }],
    }],
  });
}

test("extractXSearchResults keeps real X citations and rejects unrelated domains", () => {
  const payload = {
    output: [{
      type: "message",
      content: [{
        type: "output_text",
        text: JSON.stringify({
          results: [
            { url: "https://x.com/example/status/1", author: "example", time: 1766232000, text: "one" },
            { url: "https://example.com/fake/status/2", author: "fake", text: "drop" },
            { author: "citation-user", time: "2026-12-20T12:00:00Z", text: "citation" },
          ],
        }),
        annotations: [
          { type: "url_citation", url: "https://example.com/unrelated" },
          { type: "url_citation", url: "https://twitter.com/citation-user/status/2" },
        ],
      }],
    }],
  };
  assert.deepEqual(extractXSearchResults(payload, 10), [{
    url: "https://x.com/example/status/1",
    author: "example",
    time: "2025-12-20T12:00:00.000Z",
    title: null,
    text: "one",
  }, {
    url: "https://twitter.com/citation-user/status/2",
    author: "citation-user",
    time: "2026-12-20T12:00:00.000Z",
    title: null,
    text: "citation",
  }]);
});

test("x_search reads Console pool accounts, rotates, and applies account/date filters", async () => {
  const file = authFile([
    ["grok-console#aaa", "a@example.com", "sso-a"],
    ["grok-console#bbb", "b@example.com", "sso-b"],
  ]);
  const seen = [];
  const service = createXSearchService({
    authFile: file,
    requester: async ({ request, account }) => {
      const body = await request.json();
      seen.push({ email: account.email, body });
      return responseFor(account.email);
    },
  });
  const first = await service.search({
    query: "OpenAI",
    from_date: "2026-12-01",
    to_date: "2026-12-21",
    limit: 3,
  });
  const second = await service.search({ query: "OpenAI", limit: 3 });
  const filtered = await service.search({ query: "OpenAI", account: "b@example.com", limit: 1 });
  assert.deepEqual(seen.map((item) => item.email), ["a@example.com", "b@example.com", "b@example.com"]);
  assert.equal(first.account.email, "a@example.com");
  assert.equal(first.filters.from_date, "2026-12-01");
  assert.equal(first.filters.to_date, "2026-12-21");
  assert.equal(first.results[0].url, "https://x.com/openai/status/123456789");
  assert.equal(filtered.account.email, "b@example.com");
  assert.deepEqual(seen[0].body.tools[0], {
    type: "web_search",
    filters: { allowed_domains: ["x.com", "twitter.com"] },
  });
  const finalBody = normalizeConsoleRequestBody(
    seen[0].body,
    resolveModel("grok-console", seen[0].body.model),
  );
  assert.equal(finalBody.model, "grok-4.7");
  assert.deepEqual(finalBody.tools, [{
    type: "web_search",
    enable_image_understanding: true,
    filters: { allowed_domains: ["x.com", "twitter.com"] },
  }]);
  assert.equal(finalBody.tool_choice, "auto");
  assert.match(seen[0].body.input, /Search public X posts for this query: OpenAI/);
  assert.match(seen[0].body.input, /from_date=2026-12-01, to_date=2026-12-21/);
  assert.match(seen[0].body.input, /at most 3 results/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8"))["grok-console#aaa"].metadata, {
    provider: "grok-console",
    email: "a@example.com",
    sso: "sso-a",
    apiKeyId: "key-a@example.com",
  });
});

test("x_search uses one selected Grok Web account through Chat Completions", async () => {
  const file = authFile([
    ["grok-web#aaa", "web@example.com", "sso-web", "grok-web"],
  ]);
  const seen = [];
  const service = createXSearchService({
    authFile: file,
    requester: async () => {
      throw new Error("Console requester must not be used");
    },
    webRequester: async ({ request, account }) => {
      const body = await request.json();
      seen.push({
        url: request.url,
        email: account.email,
        provider: account.provider,
        body,
      });
      return Response.json({
        choices: [{
          message: {
            role: "assistant",
            content: JSON.stringify({
              results: [{
                url: "https://x.com/web/status/987654321",
                author: "@web",
                time: "2026-12-21T12:00:00Z",
                title: "Web result",
                text: "Public post",
              }],
            }),
          },
        }],
      });
    },
  });
  const result = await service.search({
    provider: "grok-web",
    account: "web@example.com",
    query: "public X query",
    limit: 1,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://grok.com/v1/chat/completions");
  assert.equal(seen[0].provider, "grok-web");
  assert.equal(seen[0].body.model, "grok-chat-fast");
  assert.equal(seen[0].body.stream, false);
  assert.match(seen[0].body.messages[0].content, /"results":\[\{"url"/);
  assert.equal(result.account.provider, "grok-web");
  assert.deepEqual(result.results[0], {
    url: "https://x.com/web/status/987654321",
    author: "@web",
    time: "2026-12-21T12:00:00.000Z",
    title: "Web result",
    text: "Public post",
  });
});

test("Web chat errors do not retry across accounts or switch to Console", async () => {
  const file = authFile([
    ["grok-web#aaa", "a@example.com", "fake-a", "grok-web"],
    ["grok-web#bbb", "b@example.com", "fake-b", "grok-web"],
    ["grok-console#ccc", "c@example.com", "fake-c"],
  ]);
  const calls = [];
  const service = createXSearchService({
    authFile: file,
    provider: "grok-web",
    webRequester: async () => {
      calls.push("web");
      return Response.json({ error: { code: "unavailable" } }, { status: 503 });
    },
    requester: async () => {
      calls.push("console");
      return responseFor();
    },
  });
  await assert.rejects(service.search({ query: "public" }), { code: "upstream_error" });
  await assert.rejects(service.search({ query: "public", provider: "unknown" }), { code: "invalid_request" });
  await assert.rejects(service.search({ query: "public", account: 7 }), { code: "invalid_request" });
  assert.deepEqual(calls, ["web"]);
  const result = await service.search({ query: "public", provider: "grok-console" });
  assert.equal(result.account.provider, "grok-console");
  assert.deepEqual(calls, ["web", "console"]);
});

test("Web chat accepts missing fields and excludes malformed post links", () => {
  const results = [
    { url: "https://x.com/example/status/1" },
    { url: "https://x.com/example/status/2fake" },
    { url: "https://other@x.com/example/status/3" },
    { url: "https://x.com/extra/example/status/4" },
  ];
  const payload = { choices: [{ message: { content: JSON.stringify({ results }) } }] };
  assert.deepEqual(extractXSearchResults(payload, 10), [{
    url: results[0].url, author: "example", time: null, title: null, text: null,
  }]);
});

test("x_search MCP exposes one read-only tool and structured content", async () => {
  const file = authFile([["grok-console#aaa", "a@example.com", "sso-a"]]);
  const service = createXSearchService({
    authFile: file,
    requester: async () => responseFor(),
  });
  const listed = await handleXSearchMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, service);
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["x_search"]);
  const called = await handleXSearchMcpMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "x_search", arguments: { query: "OpenAI", limit: 1 } },
  }, service);
  assert.equal(called.result.isError, false);
  assert.deepEqual(called.result.structuredContent.account, { provider: "grok-console" });
  assert.doesNotMatch(JSON.stringify(called.result), /a@example\.com|grok-console#aaa/);
  assert.equal(called.result.structuredContent.results[0].url, "https://x.com/openai/status/123456789");
});

test("x_search applies inclusive local time filtering after upstream response", async () => {
  const file = authFile([["grok-console#aaa", "a@example.com", "sso-a"]]);
  const service = createXSearchService({
    authFile: file,
    requester: async () => Response.json({
      output: [{
        type: "message",
        content: [{
          type: "output_text",
          text: JSON.stringify({
            results: [
              { url: "https://x.com/example/status/1", time: "2026-12-01T10:00:00Z", text: "in" },
              { url: "https://x.com/example/status/2", time: "2026-12-22T10:00:00Z", text: "out" },
            ],
          }),
        }],
      }],
    }),
  });
  const result = await service.search({
    query: "OpenAI",
    from_date: "2026-12-01",
    to_date: "2026-12-21",
    limit: 10,
  });
  assert.deepEqual(result.results.map((item) => item.url), ["https://x.com/example/status/1"]);
});

test("x_search excludes disabled Console accounts and recovers after re-enable", async () => {
  const file = authFile([["grok-console#aaa", "a@example.com", "sso-a"]]);
  const service = createXSearchService({
    authFile: file,
    requester: async () => responseFor(),
  });
  const all = JSON.parse(readFileSync(file, "utf8"));
  all["grok-console#aaa"].metadata.disabled = true;
  writeFileSync(file, JSON.stringify(all));
  assert.deepEqual(service.listAccounts(), []);
  await assert.rejects(
    service.search({ query: "OpenAI" }),
    (error) => error.code === "account_unavailable",
  );
  all["grok-console#aaa"].metadata.disabled = false;
  writeFileSync(file, JSON.stringify(all));
  const result = await service.search({ query: "OpenAI", limit: 1 });
  assert.equal(result.account.email, "a@example.com");
  assert.equal(JSON.parse(readFileSync(file, "utf8"))["grok-console#aaa"].metadata.apiKeyId, "key-a@example.com");
});
