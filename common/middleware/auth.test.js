const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

const dbPath = require.resolve("../../config/db");
const secretsPath = require.resolve("../config/secrets");
const authPath = require.resolve("./auth");
const originalDbModule = require.cache[dbPath];
const originalSecretsModule = require.cache[secretsPath];

let currentUser;
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params) => {
      assert.equal(
        sql,
        "SELECT role, status, email_verified_at FROM users WHERE id = ? LIMIT 1",
      );
      assert.deepEqual(params, [currentUser.id]);
      return [[currentUser], []];
    },
  },
};

const secret = "test-jwt-secret-with-at-least-32-characters";
require.cache[secretsPath] = {
  id: secretsPath,
  filename: secretsPath,
  loaded: true,
  exports: { JWT_SECRET: secret },
};

const { auth, requireSuperAdmin } = require("./auth");

test.after(() => {
  delete require.cache[authPath];
  if (originalDbModule) require.cache[dbPath] = originalDbModule;
  else delete require.cache[dbPath];
  if (originalSecretsModule) require.cache[secretsPath] = originalSecretsModule;
  else delete require.cache[secretsPath];
});

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("auth uses the current database role instead of a stale JWT role", async () => {
  currentUser = {
    id: 17,
    role: "owner",
    status: "active",
    email_verified_at: new Date(),
  };
  const req = {
    headers: {
      authorization: `Bearer ${jwt.sign(
        { id: currentUser.id, email: "admin@example.com", role: "super_admin" },
        secret,
      )}`,
    },
  };
  const res = createResponse();
  let nextCalled = false;

  await auth(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.user.role, "owner");

  let adminRouteReached = false;
  requireSuperAdmin(req, res, () => {
    adminRouteReached = true;
  });
  assert.equal(adminRouteReached, false);
  assert.equal(res.statusCode, 403);
});

test("auth rejects a token for a currently suspended account", async () => {
  currentUser = {
    id: 23,
    role: "super_admin",
    status: "suspended",
    email_verified_at: new Date(),
  };
  const req = {
    headers: {
      authorization: `Bearer ${jwt.sign(
        { id: currentUser.id, email: "admin@example.com", role: "super_admin" },
        secret,
      )}`,
    },
  };
  const res = createResponse();
  let nextCalled = false;

  await auth(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "token_invalid");
});
