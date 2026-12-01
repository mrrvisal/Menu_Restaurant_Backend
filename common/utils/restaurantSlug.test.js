const test = require("node:test");
const assert = require("node:assert/strict");
const {
  slugifyRestaurantName,
  generateUniqueRestaurantSlug,
} = require("./restaurantSlug");

test("slugifyRestaurantName creates ASCII URL-safe slugs", () => {
  assert.equal(slugifyRestaurantName("  Café & Kitchen  "), "cafe-kitchen");
  assert.equal(slugifyRestaurantName("មីនុយ"), "restaurant");
});

test("generateUniqueRestaurantSlug adds a collision suffix", async () => {
  const existing = new Set(["my-cafe"]);
  const executor = {
    query: async (_sql, params) => [
      existing.has(params[0]) ? [{ id: 99 }] : [],
      [],
    ],
  };

  const slug = await generateUniqueRestaurantSlug(executor, "My Cafe");
  assert.equal(slug, "my-cafe-2");
});
