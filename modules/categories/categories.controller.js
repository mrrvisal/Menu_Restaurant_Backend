const db = require("../../config/db");
const {
  assertResourceCapacity,
  sendPlanLimitError,
} = require("../subscriptions/planAccess.service");
const {
  resolvePublicRestaurantId,
} = require("../../common/utils/restaurantResolver");

// Helper: resolve restaurant ID for public or authenticated requests
async function getRestaurantId(req) {
  return resolvePublicRestaurantId(req, db);
}

// GET /api/categories?restaurant_id=X&menu_id=Y
exports.getAll = async (req, res) => {
  try {
    const restaurantId = await getRestaurantId(req);
    if (!restaurantId) {
      return res
        .status(400)
        .json({ error: "No restaurant found — specify ?restaurant_id" });
    }

    const { menu_id } = req.query;
    let sql =
      "SELECT id, restaurant_id, menu_id, name, sort_order FROM categories WHERE restaurant_id = ?";
    const params = [restaurantId];

    if (menu_id) {
      sql += " AND menu_id = ?";
      params.push(menu_id);
    }
    sql += " ORDER BY sort_order ASC, id ASC";

    let [rows] = await db.query(sql, params);

    // Collapse duplicate category names for public menu views
    if (!menu_id) {
      const seen = new Set();
      rows = rows.filter((cat) => {
        const key = String(cat.name || "")
          .trim()
          .toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    const result = rows.map((cat) => ({
      id: cat.id,
      restaurant_id: cat.restaurant_id,
      menu_id: cat.menu_id,
      label_km: cat.name,
      label: cat.name,
      sort_order: cat.sort_order,
    }));

    res.json(result);
  } catch (err) {
    console.error("Categories error:", err);
    res.status(500).json({ error: "Server error" });
  }
};

// POST /api/categories
exports.create = async (req, res) => {
  let connection;
  let transactionStarted = false;
  try {
    const name = req.body.name || req.body.label_km;
    let menuId = req.body.menu_id || null;

    if (!name)
      return res.status(400).json({ error: "Category name is required" });

    // Scope the category to the restaurant selected in the dashboard. The
    // client sends `restaurant_id`; without it the backend would fall back to
    // the account's FIRST restaurant, so creating a category while another
    // restaurant was selected wrote it to the wrong one.
    let restaurantId = null;
    if (req.body.restaurant_id) {
      const [owned] = await db.query(
        "SELECT id FROM restaurants WHERE id = ? AND owner_id = ?",
        [parseInt(req.body.restaurant_id), req.user.id],
      );
      if (!owned.length)
        return res
          .status(404)
          .json({ error: "Restaurant not found or not owned by you" });
      restaurantId = owned[0].id;
    } else {
      const [rows] = await db.query(
        "SELECT id FROM restaurants WHERE owner_id = ? ORDER BY id ASC LIMIT 1",
        [req.user.id],
      );
      if (!rows.length)
        return res.status(404).json({ error: "Restaurant not found" });
      restaurantId = rows[0].id;
    }

    // If a menu_id is given, make sure it belongs to THIS restaurant (and
    // that the restaurant is owned by the caller) — otherwise the category
    // would be attached to a menu from a different restaurant.
    if (menuId) {
      const [menu] = await db.query(
        "SELECT m.id FROM menus m JOIN restaurants r ON r.id = m.restaurant_id WHERE m.id = ? AND m.restaurant_id = ? AND r.owner_id = ?",
        [menuId, restaurantId, req.user.id],
      );
      if (!menu.length)
        return res
          .status(404)
          .json({ error: "Menu not found or not owned by you" });
    } else {
      // Default to the restaurant's first menu so the category is always scoped
      const [defMenu] = await db.query(
        "SELECT id FROM menus WHERE restaurant_id = ? ORDER BY id ASC LIMIT 1",
        [restaurantId],
      );
      menuId = defMenu.length ? defMenu[0].id : null;
    }

    // Block duplicate category names within the same restaurant + menu.
    // `<=>` is MySQL's NULL-safe equality (menu_id may be NULL). The table's
    // utf8mb4_unicode_ci collation makes this case/spacing-insensitive too.
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    await assertResourceCapacity(connection, {
      userId: req.user.id,
      resource: "categories",
      restaurantId,
    });

    const [dup] = await connection.query(
      "SELECT id FROM categories WHERE restaurant_id = ? AND name = ? AND menu_id <=> ? LIMIT 1",
      [restaurantId, String(name).trim(), menuId],
    );
    if (dup.length) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "You already have a category with this name",
        code: "DUPLICATE_CATEGORY",
      });
    }

    const [position] = await connection.query(
      "SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM categories WHERE restaurant_id = ?",
      [restaurantId],
    );
    const [result] = await connection.query(
      "INSERT INTO categories (restaurant_id, menu_id, name, sort_order) VALUES (?, ?, ?, ?)",
      [restaurantId, menuId, name, position[0].next_order],
    );
    await connection.commit();
    transactionStarted = false;

    const [newCat] = await db.query("SELECT * FROM categories WHERE id = ?", [
      result.insertId,
    ]);

    res.status(201).json({
      id: newCat[0].id,
      restaurant_id: newCat[0].restaurant_id,
      menu_id: newCat[0].menu_id,
      label_km: newCat[0].name,
      label: newCat[0].name,
      sort_order: newCat[0].sort_order,
      name: newCat[0].name,
    });
  } catch (err) {
    if (sendPlanLimitError(res, err, req.get("accept-language"))) return;
    console.error(err);
    res.status(500).json({ error: "Server error" });
  } finally {
    if (transactionStarted && connection) await connection.rollback();
    if (connection) connection.release();
  }
};

// PATCH /api/categories/:id
exports.update = async (req, res) => {
  try {
    const name = req.body.name || req.body.label_km;

    const [rows] = await db.query(
      "SELECT c.* FROM categories c JOIN restaurants r ON r.id = c.restaurant_id WHERE c.id = ? AND r.owner_id = ?",
      [req.params.id, req.user.id],
    );
    if (!rows.length) return res.status(404).json({ error: "Not found" });

    // Renaming to a name that already exists in the same restaurant + menu
    // would create a duplicate tab — block it (the row being renamed is
    // excluded, so keeping its own name is fine).
    if (name && String(name).trim()) {
      const [dup] = await db.query(
        "SELECT id FROM categories WHERE restaurant_id = ? AND name = ? AND menu_id <=> ? AND id != ? LIMIT 1",
        [
          rows[0].restaurant_id,
          String(name).trim(),
          rows[0].menu_id,
          req.params.id,
        ],
      );
      if (dup.length)
        return res.status(409).json({
          error: "You already have a category with this name",
          code: "DUPLICATE_CATEGORY",
        });
    }

    await db.query(
      "UPDATE categories SET name = COALESCE(?, name) WHERE id = ?",
      [name || null, req.params.id],
    );

    const [updated] = await db.query("SELECT * FROM categories WHERE id = ?", [
      req.params.id,
    ]);
    res.json({
      id: updated[0].id,
      restaurant_id: updated[0].restaurant_id,
      menu_id: updated[0].menu_id,
      label_km: updated[0].name,
      label: updated[0].name,
      sort_order: updated[0].sort_order,
      name: updated[0].name,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
};

// PUT /api/categories/reorder
exports.reorder = async (req, res) => {
  const restaurantId = Number(req.body.restaurant_id);
  const menuId =
    req.body.menu_id === null || req.body.menu_id === ""
      ? null
      : Number(req.body.menu_id);
  const categoryIds = req.body.category_ids;

  if (
    !Number.isInteger(restaurantId) ||
    restaurantId < 1 ||
    (menuId !== null && (!Number.isInteger(menuId) || menuId < 1)) ||
    !Array.isArray(categoryIds) ||
    categoryIds.length === 0 ||
    categoryIds.some((id) => !Number.isInteger(Number(id)) || Number(id) < 1) ||
    new Set(categoryIds.map(Number)).size !== categoryIds.length
  ) {
    return res.status(400).json({ error: "Invalid category order" });
  }

  const normalizedIds = categoryIds.map(Number);
  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [owned] = req.user.role === "super_admin"
      ? await connection.query(
          "SELECT id FROM restaurants WHERE id = ? FOR UPDATE",
          [restaurantId],
        )
      : await connection.query(
          "SELECT id FROM restaurants WHERE id = ? AND owner_id = ? FOR UPDATE",
          [restaurantId, req.user.id],
        );
    if (!owned.length) {
      await connection.rollback();
      return res
        .status(404)
        .json({ error: "Restaurant not found or not owned by you" });
    }

    const [categories] = await connection.query(
      "SELECT id FROM categories WHERE restaurant_id = ? AND menu_id <=> ? ORDER BY sort_order ASC, id ASC FOR UPDATE",
      [restaurantId, menuId],
    );
    const requestedIds = new Set(normalizedIds);
    if (
      categories.length !== normalizedIds.length ||
      categories.some((category) => !requestedIds.has(Number(category.id)))
    ) {
      await connection.rollback();
      return res.status(400).json({ error: "Category list has changed" });
    }

    const cases = normalizedIds.map(() => "WHEN ? THEN ?").join(" ");
    const values = normalizedIds.flatMap((id, sortOrder) => [id, sortOrder]);

    await connection.query(
      `UPDATE categories
       SET sort_order = CASE id ${cases} ELSE sort_order END
       WHERE restaurant_id = ? AND menu_id <=> ?`,
      [...values, restaurantId, menuId],
    );
    await connection.commit();
    res.json({ success: true, category_ids: normalizedIds });
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Category reorder rollback error:", rollbackError);
      }
    }
    console.error("Category reorder error:", err);
    res.status(500).json({ error: "Server error" });
  } finally {
    if (connection) connection.release();
  }
};

// DELETE /api/categories/:id
exports.remove = async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT c.* FROM categories c JOIN restaurants r ON r.id = c.restaurant_id WHERE c.id = ? AND r.owner_id = ?",
      [req.params.id, req.user.id],
    );
    if (!rows.length) return res.status(404).json({ error: "Not found" });

    await db.query("DELETE FROM categories WHERE id = ?", [req.params.id]);
    res.json({ message: "Deleted successfully" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
};
