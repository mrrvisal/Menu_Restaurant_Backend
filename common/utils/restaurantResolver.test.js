const test = require("node:test");
const assert = require("node:assert/strict");
const { resolvePublicRestaurantId } = require("./restaurantResolver");

test("resolvePublicRestaurantId rejects invalid slugs", async () => {
  const db = { query: async () => { throw new Error("should not query"); } };
  const req = { query: { slug: "../other" }, user: null };
  assert.equal(await resolvePublicRestaurantId(req, db), null);
});

test("resolvePublicRestaurantId resolves an active slug", async () => {
  const db = {
    query: async (sql, params) => {
      assert.match(sql, /slug = \?/);
      assert.deepEqual(params, ["my-cafe"]);
      return [[{ id: 17 }], []];
    },
  };
  const req = { query: { slug: "my-cafe" }, user: null };
  assert.equal(await resolvePublicRestaurantId(req, db), 17);
});

test("resolvePublicRestaurantId verifies owner restaurants", async () => {
  const db = {
    query: async (_sql, params) => [[{ id: params[0] }], []],
  };
  const req = {
    query: { restaurant_id: "17" },
    user: { id: 5, role: "owner" },
  };
  assert.equal(await resolvePublicRestaurantId(req, db), 17);
});
