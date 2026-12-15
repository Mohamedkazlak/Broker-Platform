/**
 * POST /api/auth/reset-password
 * Run with: node --test --experimental-test-module-mocks server/tests/resetPassword.test.js
 *
 * Mocks the Supabase admin client the same way the domain checkout tests mock
 * their collaborators, then hits the real requireAuth middleware and controller.
 */
import { before, after, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";

const USER_ID = "11111111-1111-1111-1111-111111111111";
const TOKEN = "recovery-access-token";

if (!process.env.SUPABASE_URL) {
  process.env.SUPABASE_URL = "https://placeholder.supabase.co";
}
if (!process.env.SUPABASE_ANON_KEY) {
  process.env.SUPABASE_ANON_KEY = "placeholder-anon-key";
}

const calls = {
  updateUserById: [],
  signOut: [],
};

const moduleUrl = (path) => new URL(path, import.meta.url).href;

mock.module(moduleUrl("../config/supabase.js"), {
  exports: {
    supabaseAdmin: {
      auth: {
        getUser: async (token) => {
          if (token === TOKEN) {
            return { data: { user: { id: USER_ID } }, error: null };
          }
          return { data: { user: null }, error: { message: "invalid" } };
        },
        admin: {
          updateUserById: async (id, attributes) => {
            calls.updateUserById.push({ id, attributes });
            return { data: { user: { id } }, error: null };
          },
          signOut: async (jwt, scope) => {
            calls.signOut.push({ jwt, scope });
            return { data: null, error: null };
          },
        },
      },
    },
    createUserClient() {
      return {};
    },
  },
});

const { resetPassword } = await import("../controllers/authController.js");
const { requireAuth } = await import("../middleware/auth.js");

function startApp() {
  const app = express();
  app.use(express.json());
  app.post("/api/auth/reset-password", requireAuth, resetPassword);
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function postJson(server, { token, body }) {
  const payload = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.address().port,
        path: "/api/auth/reset-password",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode,
            json: raw ? JSON.parse(raw) : null,
          });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

let server;
before(async () => {
  server = await startApp();
});
after(() => server.close());

beforeEach(() => {
  calls.updateUserById.length = 0;
  calls.signOut.length = 0;
});

test("weak password is rejected with policy codes", async () => {
  const res = await postJson(server, {
    token: TOKEN,
    body: { password: "short" },
  });

  assert.equal(res.status, 400);
  assert.equal(res.json.status, "error");
  assert.deepEqual(res.json.errors, [
    "too_short",
    "no_uppercase",
    "no_special",
  ]);
  assert.equal(calls.updateUserById.length, 0);
  assert.equal(calls.signOut.length, 0);
});

test("valid password calls updateUserById with the token user id", async () => {
  const password = "Abcdefg!";
  const res = await postJson(server, {
    token: TOKEN,
    body: { password },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { status: "success" });
  assert.deepEqual(calls.updateUserById, [
    { id: USER_ID, attributes: { password } },
  ]);
  assert.deepEqual(calls.signOut, [{ jwt: TOKEN, scope: "others" }]);
});

test("missing token is rejected", async () => {
  const res = await postJson(server, {
    body: { password: "Abcdefg!" },
  });

  assert.equal(res.status, 401);
  assert.equal(res.json.status, "error");
  assert.equal(res.json.error, "Missing or invalid Authorization header");
  assert.equal(calls.updateUserById.length, 0);
});
