import test from "node:test";
import assert from "node:assert/strict";
import { parseInputLine, parseImportText, normalizeSso, slotFor, safeErrorMessage, sanitizeUpstreamMessage } from "../lib/common.mjs";

test("parseInputLine supports |, ---- and --- separators", () => {
  const a = parseInputLine("user@example.com|password|sso=abc123");
  assert.equal(a.hint, "user@example.com");
  assert.equal(a.sso, "abc123");
  const b = parseInputLine("user@example.com----pass----abc123");
  assert.equal(b.hint, "user@example.com");
  assert.equal(b.sso, "abc123");
  const c = parseInputLine("user@example.com---pass---sso=abc123; sso-rw=abc123");
  assert.equal(c.sso, "abc123");
  const d = parseInputLine("abc123");
  assert.equal(d.hint, "");
  assert.equal(d.sso, "abc123");
  const e = parseInputLine("Cookie: foo=1; sso=abc123; sso-rw=abc123");
  assert.equal(e.sso, "abc123");
});

test("parseImportText skips blanks/comments", () => {
  const rows = parseImportText("\uFEFF# comment\n\nuser@example.com|p|sso=tok1\nplain-token\n");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].line, 3);
  assert.equal(rows[0].hint, "user@example.com");
  assert.equal(rows[0].sso, "tok1");
  assert.equal(rows[1].sso, "plain-token");
});

test("slotFor is provider-scoped and stable", () => {
  const a = slotFor("grok-web", "a@example.com", "tok");
  const b = slotFor("grok-web", "A@example.com", "other");
  const c = slotFor("grok-console", "a@example.com", "tok");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{12}$/);
});

test("error sanitizers strip secrets", () => {
  const msg = safeErrorMessage(new Error("failed sso=secret123 eyJabcdefgh.abcdefgh.abcdefgh"));
  assert.ok(!msg.includes("secret123"));
  assert.ok(!msg.includes("eyJabcdefgh"));
  const up = sanitizeUpstreamMessage("<html><body>Cloudflare blocked</body></html>");
  assert.equal(up, "Cloudflare blocked");
  assert.equal(normalizeSso("sso=xyz; sso-rw=xyz"), "xyz");
});
