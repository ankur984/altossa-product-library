import assert from "node:assert/strict";
import test from "node:test";
import { createSession, isOpenPath, isValidSession, passwordMatches, SESSION_SECONDS } from "../lib/accessGate.ts";

test("only the sign-in routes and the cron worker are open", () => {
  for (const path of ["/login", "/api/login", "/api/batch-intake/worker"]) assert.equal(isOpenPath(path), true, path);
  for (const path of ["/", "/library", "/api/projects", "/api/login/x", "/login/x", "/api/batch-intake"]) assert.equal(isOpenPath(path), false, path);
});

test("sessions expire and cannot be forged", () => {
  const now = 1_000_000;
  const token = createSession("pass", "secret", now);
  assert.equal(isValidSession(token, "pass", "secret", now), true);
  assert.equal(isValidSession(token, "pass", "secret", now + SESSION_SECONDS * 1000), false);
  assert.equal(isValidSession(token, "other", "secret", now), false);
  assert.equal(isValidSession(token, "pass", "other", now), false);
  const [expires, signature] = token.split(".");
  assert.equal(isValidSession(`${Number(expires) + 1}.${signature}`, "pass", "secret", now), false);
  for (const bad of [undefined, "", "abc", `${expires}.`]) assert.equal(isValidSession(bad, "pass", "secret", now), false);
  assert.equal(passwordMatches("pass", "pass"), true);
  assert.equal(passwordMatches("pas", "pass"), false);
});
