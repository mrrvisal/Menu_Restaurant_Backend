function slugifyRestaurantName(name) {
  const base = String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return base || "restaurant";
}

async function generateUniqueRestaurantSlug(executor, name, excludeId = null) {
  const base = slugifyRestaurantName(name);
  let candidate = base;
  let suffix = 2;

  while (true) {
    const params = [candidate];
    let sql = "SELECT id FROM restaurants WHERE slug = ?";
    if (excludeId) {
      sql += " AND id != ?";
      params.push(excludeId);
    }
    sql += " LIMIT 1";

    const [rows] = await executor.query(sql, params);
    if (!rows.length) return candidate;
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
}

module.exports = {
  generateUniqueRestaurantSlug,
  slugifyRestaurantName,
};
