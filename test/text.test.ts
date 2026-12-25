import assert from "node:assert/strict";
import test from "node:test";

import { promptTitle } from "../src/adapters/claudeCode.ts";
import { classifyCommand, outcomeOf } from "../src/core/classify.ts";
import { diffSnippets } from "../src/core/diff.ts";
import { cleanText, cleanValue, redactText } from "../src/core/redact.ts";
import { options } from "./helpers.ts";

// Assembled at run time so that this file holds nothing that looks like a real key.
const body = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const secrets: Record<string, string> = {
  anthropic: `sk-ant-api03-${body}`,
  openai: `sk-proj-${body}`,
  github: `ghp_${body}`,
  slack: `xoxb-1234567890-${body}`,
  aws: `AKIA${"ABCDEFGH23456789"}`,
  google: `AIza${body}`,
  npm: `npm_${body}`,
  jwt: `eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.${body}`,
  pem: `-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body}\n-----END RSA PRIVATE KEY-----`,
};

for (const [name, secret] of Object.entries(secrets)) {
  test(`removes ${name} secrets`, () => {
    const out = redactText(`before ${secret} after`);
    assert.ok(!out.includes(body) && !out.includes(secret), out);
    assert.match(out, /^before \[REDACTED:[a-z-]+\] after$/);
  });
}

test("removes secrets identified by their name", () => {
  for (const text of [`DB_PASSWORD=hunter2hunter2`, `"api_key": "zzzzzzzzzzzz"`, `password = 'correcthorse'`, `Authorization: Bearer ${body}`, `postgres://app:s3cretpw@db/x`]) {
    assert.match(redactText(text), /REDACTED/, text);
  }
  assert.deepEqual(cleanValue({ password: "short", nested: { token: "abc" }, path: "/a" }, 100), { password: "[REDACTED:secret]", nested: { token: "[REDACTED:secret]" }, path: "/a" });
});

test("leaves ordinary code alone", () => {
  for (const text of ["const token = nextToken();", "type A = { password: string }", "input_tokens: 123456789", "https://example.com/a@b", "task-list-of-things-to-do-now-please"]) {
    assert.equal(redactText(text), text);
  }
});

test("redacts before shortening, so a cut key cannot slip through", () => {
  const out = cleanText(`${"x".repeat(90)} ${secrets.github}`, 100);
  assert.ok(!out.includes("ghp_"));
});

test("a piped or chained command does not count as a passing test", () => {
  assert.equal(outcomeOf("npm test", true), true);
  assert.equal(outcomeOf("npm test 2>&1", true), true);
  assert.equal(outcomeOf("cd app && npm test", false), false);
  assert.equal(outcomeOf("npm run build && npm test", true), true);
  assert.equal(outcomeOf("npm run build && npm test", false), null);
  assert.equal(outcomeOf("npm test | tail -5", true), null);
  assert.equal(outcomeOf("npm test; echo done", true), null);
  assert.equal(outcomeOf("npm test || true", true), null);
  assert.equal(outcomeOf("npm test", null), null);
});

test("recognises test and build commands", () => {
  assert.equal(classifyCommand("npx vitest run", options.rules), "test");
  assert.equal(classifyCommand("npm run build", options.rules), "build");
  assert.equal(classifyCommand("ls -la", options.rules), null);
});

test("diffs snippets by line", () => {
  assert.deepEqual(diffSnippets("a\nb\nc", "a\nx\nc\nd"), { additions: 2, deletions: 1, diff: " a\n-b\n+x\n c\n+d" });
});

test("prompt titles skip context added by the editor", () => {
  assert.equal(promptTitle("<ide_opened_file>The user opened x.ts</ide_opened_file>\nFix the   bug"), "Fix the bug");
  assert.equal(promptTitle("<command-name>/review</command-name><command-args>high</command-args>"), "/review high");
});
