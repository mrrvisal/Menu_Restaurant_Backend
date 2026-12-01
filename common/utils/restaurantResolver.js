async function resolvePublicRestaurantId(req, db) {
  if (req.query.slug) {
    const slug = String(req.query.slug).trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return null;
    const [rows] = await db.query(
      "SELECT id FROM restaurants WHERE slug = ? AND status = 'active' LIMIT 1",
      [slug],
    );
    return rows.length ? rows[0].id : null;
  }

  if (req.query.restaurant_id) {
    const id = parseInt(req.query.restaurant_id, 10);
    if (!Number.isFinite(id) || id <= 0) return null;

    if (req.user) {
      if (req.user.role === "super_admin") {
        const [rows] = await db.query(
          "SELECT id FROM restaurants WHERE id = ? LIMIT 1",
          [id],
        );
        return rows.length ? rows[0].id : null;
      }
      const [rows] = await db.query(
        "SELECT id FROM restaurants WHERE id = ? AND owner_id = ? LIMIT 1",
        [id, req.user.id],
      );
      return rows.length ? rows[0].id : null;
    }

    const [rows] = await db.query(
      "SELECT id FROM restaurants WHERE id = ? AND status = 'active' LIMIT 1",
      [id],
    );
    return rows.length ? rows[0].id : null;
  }

  if (req.user && req.user.role !== "super_admin") {
    const [rows] = await db.query(
      "SELECT id FROM restaurants WHERE owner_id = ? ORDER BY id ASC LIMIT 1",
      [req.user.id],
    );
    return rows.length ? rows[0].id : null;
  }
  return null;
}

module.exports = { resolvePublicRestaurantId };
