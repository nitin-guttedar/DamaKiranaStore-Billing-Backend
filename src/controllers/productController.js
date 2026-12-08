import crypto from 'crypto';
import { getDb } from '../db/index.js';
import { syncLocalDiskJson } from '../services/diskJsonBackup.js';
import {
  ensureStoreCatalogHydrated,
  flushPendingMongoOps,
  recordPendingMongoOp,
  syncProductToMongoOrQueue,
  syncProductsBatchToMongoOrQueue,
  deleteProductFromMongoOrQueue,
  upsertMongoCategory
} from '../db/mongo.js';

function parseStrictFinite(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : NaN;
  }
  if (typeof val !== 'string') return NaN;
  const trimmed = val.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return NaN;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : NaN;
}

function parseOptionalFinite(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = parseStrictFinite(val);
  return Number.isFinite(n) ? n : fallback;
}

function findDuplicateItemCode(db, storeId, rawCode, excludeId = null) {
  const code = String(rawCode || '').trim();
  if (!code) return null;
  let sql = `
    SELECT id, name, barcode, sku
    FROM products
    WHERE store_id = ?
      AND is_active = 1
      AND (
        LOWER(TRIM(COALESCE(barcode, ''))) = LOWER(?)
        OR LOWER(TRIM(COALESCE(sku, ''))) = LOWER(?)
      )
  `;
  const params = [storeId, code, code];
  if (excludeId) {
    sql += ' AND id != ?';
    params.push(excludeId);
  }
  sql += ' LIMIT 1';
  return db.get(sql, params);
}

function createSerialBarcodeAllocator(db, storeId) {
  const rows = db.query(
    'SELECT id, name, barcode, sku, stock_quantity FROM products WHERE store_id = ? AND is_active = 1',
    [storeId]
  );
  const used = new Set();
  const byBarcode = new Map();
  const byName = new Map();
  let maxSerial = 99;

  for (const r of rows) {
    if (r.name) byName.set(String(r.name).trim().toLowerCase(), r);
    for (const val of [r.barcode, r.sku]) {
      if (!val) continue;
      const b = String(val).trim();
      if (!b) continue;
      used.add(b);
      if (val === r.barcode && !byBarcode.has(b)) byBarcode.set(b, r);
      if (/^\d{1,7}$/.test(b)) {
        const n = parseInt(b, 10);
        if (n > maxSerial) maxSerial = n;
      }
    }
  }

  return {
    used,
    byBarcode,
    byName,
    reserveCode(code) {
      if (!code) return;
      const b = String(code).trim();
      if (!b) return;
      used.add(b);
      if (/^\d{1,7}$/.test(b)) {
        const n = parseInt(b, 10);
        if (n > maxSerial) maxSerial = n;
      }
    },
    nextCode() {
      let next = maxSerial + 1;
      while (used.has(String(next))) {
        next++;
      }
      maxSerial = next;
      const code = String(next);
      used.add(code);
      return code;
    }
  };
}

function getNextSerialBarcode(db, storeId) {
  return createSerialBarcodeAllocator(db, storeId).nextCode();
}

export async function syncProductsCatalog(req, res) {
  try {
    const storeId = req.user.storeId;
    await flushPendingMongoOps(storeId).catch((e) =>
      console.warn('[KiranaOS Mongo] Flush pending ops warning:', e.message)
    );
    await ensureStoreCatalogHydrated(storeId, { force: true });
    const db = getDb();
    const products = db.query(
      `SELECT p.*, c.name as category_name, s.name as supplier_name
       FROM products p
       LEFT JOIN categories c ON p.category_id = c.id
       LEFT JOIN suppliers s ON p.supplier_id = s.id
       WHERE p.store_id = ? AND p.is_active = 1
       ORDER BY p.name ASC`,
      [storeId]
    );
    res.json({ success: true, count: products.length, products });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function getNextProductCode(req, res) {
  try {
    const storeId = req.user.storeId;
    await ensureStoreCatalogHydrated(storeId);
    const db = getDb();
    const nextCode = getNextSerialBarcode(db, storeId);
    res.json({ success: true, nextCode });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function getProducts(req, res) {
  try {
    const storeId = req.user.storeId;
    const { q, categoryId, lowStock, activeOnly = '1', refresh } = req.query;
    await ensureStoreCatalogHydrated(storeId, { force: refresh === '1' });
    const db = getDb();

    let query = `
      SELECT p.*, c.name as category_name, s.name as supplier_name
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN suppliers s ON p.supplier_id = s.id
      WHERE p.store_id = ?
    `;
    const params = [storeId];

    if (activeOnly === '1') {
      query += ' AND p.is_active = 1';
    }

    if (categoryId) {
      query += ' AND p.category_id = ?';
      params.push(categoryId);
    }

    if (lowStock === '1') {
      query += ' AND p.stock_quantity <= p.reorder_threshold';
    }

    if (q && q.trim()) {
      const trimmed = q.trim();
      if (/^\d+$/.test(trimmed)) {
        query += ' AND (p.barcode = ? OR LOWER(COALESCE(p.sku, \'\')) = LOWER(?))';
        params.push(trimmed, trimmed);
        query += ` ORDER BY
          CASE WHEN p.barcode = ? THEN 0 ELSE 1 END,
          p.name ASC`;
        params.push(trimmed);
      } else {
        const term = `%${trimmed}%`;
        const prefix = `${trimmed}%`;
        query += ' AND (p.name LIKE ? OR p.barcode LIKE ? OR p.sku LIKE ? OR p.brand LIKE ?)';
        params.push(term, term, term, term);
        query += ` ORDER BY
          CASE
            WHEN LOWER(COALESCE(p.barcode, '')) = LOWER(?) THEN 0
            WHEN LOWER(COALESCE(p.sku, '')) = LOWER(?) THEN 1
            WHEN COALESCE(p.barcode, '') LIKE ? THEN 2
            ELSE 3
          END,
          p.name ASC`;
        params.push(trimmed, trimmed, prefix);
      }
    } else {
      query += ' ORDER BY p.name ASC';
    }

    const products = db.query(query, params);
    res.json({ success: true, count: products.length, products });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function getProductByBarcode(req, res) {
  try {
    const storeId = req.user.storeId;
    await ensureStoreCatalogHydrated(storeId);
    const { barcode } = req.params;
    const db = getDb();

    const product = db.get(
      `SELECT p.*, c.name as category_name
       FROM products p
       LEFT JOIN categories c ON p.category_id = c.id
       WHERE p.store_id = ? AND (p.barcode = ? OR p.sku = ?) AND p.is_active = 1
       ORDER BY CASE WHEN p.barcode = ? THEN 0 ELSE 1 END
       LIMIT 1`,
      [storeId, barcode, barcode, barcode]
    );

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found for scanned barcode' });
    }

    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function bulkUploadProducts(req, res) {
  const storeId = req.user.storeId;
  if (!storeId) {
    return res.status(400).json({ success: false, error: 'Store context required' });
  }

  const rows = req.body?.products;
  const mode = req.body?.mode === 'update' ? 'update' : 'skip';

  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ success: false, error: 'Upload at least one valid product row.' });
  }
  if (rows.length > 2000) {
    return res.status(400).json({ success: false, error: 'Please upload at most 2000 products per batch.' });
  }

  await ensureStoreCatalogHydrated(storeId);
  const db = getDb();

  const existingCategories = db.query(
    'SELECT id, name FROM categories WHERE store_id = ? AND is_active = 1',
    [storeId]
  );
  const catByName = new Map(
    existingCategories.map((c) => [String(c.name || '').trim().toLowerCase(), c.id])
  );
  const catById = new Set(existingCategories.map((c) => c.id));
  const allocator = createSerialBarcodeAllocator(db, storeId);

  const affectedIds = [];
  const createdCategories = [];
  const errors = [];
  const skipped = [];
  let created = 0;
  let updated = 0;

  try {
    db.transaction((tx) => {
      for (let i = 0; i < rows.length; i++) {
        const rowNum = i + 1;
        const raw = rows[i] || {};
        const name = String(raw.name || '').trim();
        const parsedPrice = parseStrictFinite(raw.sellingPrice);
        const hasMrp = raw.mrp !== undefined && raw.mrp !== '' && raw.mrp !== null;
        const rawMrp = hasMrp ? parseStrictFinite(raw.mrp) : parsedPrice;
        const hasCost = raw.purchaseCost !== undefined && raw.purchaseCost !== '' && raw.purchaseCost !== null;
        const parsedCost = hasCost ? parseStrictFinite(raw.purchaseCost) : 0;
        const hasExplicitStock = raw.stockQuantity !== undefined && raw.stockQuantity !== '' && raw.stockQuantity !== null;
        const rawParsedStock = hasExplicitStock ? parseStrictFinite(raw.stockQuantity) : 0;
        const parsedStock = Math.max(0, Number.isFinite(rawParsedStock) ? rawParsedStock : 0);
        const hasReorder = raw.reorderThreshold !== undefined && raw.reorderThreshold !== '' && raw.reorderThreshold !== null;
        const rawParsedReorder = hasReorder ? parseStrictFinite(raw.reorderThreshold) : 10;
        const parsedReorder = Math.max(0, Number.isFinite(rawParsedReorder) ? rawParsedReorder : 10);
        const hasTax = raw.taxRate !== undefined && raw.taxRate !== '' && raw.taxRate !== null;
        const rawParsedTax = hasTax ? parseStrictFinite(raw.taxRate) : 0;
        const parsedTax = Math.max(0, Number.isFinite(rawParsedTax) ? rawParsedTax : 0);

        if (
          !name ||
          !Number.isFinite(parsedPrice) || parsedPrice < 0 ||
          !Number.isFinite(rawMrp) || rawMrp < 0 ||
          !Number.isFinite(parsedCost) || parsedCost < 0 ||
          (hasExplicitStock && !Number.isFinite(rawParsedStock)) ||
          (hasReorder && !Number.isFinite(rawParsedReorder)) ||
          (hasTax && !Number.isFinite(rawParsedTax))
        ) {
          errors.push({
            row: rowNum,
            name: name || '(unnamed)',
            reason: 'Valid product name and non-negative numeric fields are required'
          });
          continue;
        }

        const trimmedBarcode = raw.barcode ? String(raw.barcode).trim() : '';
        const trimmedSku = raw.sku ? String(raw.sku).trim() : null;
        const trimmedBrand = raw.brand ? String(raw.brand).trim() : null;
        const unit = raw.unit ? String(raw.unit).trim().toUpperCase() : 'PCS';
        const hsnCode = raw.hsnCode ? String(raw.hsnCode).trim() : '2106';
        const isLooseWeight = raw.isLooseWeight === 1 || raw.isLooseWeight === true || String(raw.isLooseWeight).trim() === '1' ? 1 : 0;

        let resolvedCatId = null;
        if (raw.categoryId && catById.has(String(raw.categoryId).trim())) {
          resolvedCatId = String(raw.categoryId).trim();
        } else if (raw.category && String(raw.category).trim()) {
          const catName = String(raw.category).trim();
          const normCat = catName.toLowerCase();
          if (catByName.has(normCat)) {
            resolvedCatId = catByName.get(normCat);
          } else {
            const newCatId = `cat_${crypto.randomUUID()}`;
            tx.run(
              'INSERT INTO categories (id, store_id, name, description, is_active) VALUES (?, ?, ?, ?, 1)',
              [newCatId, storeId, catName, '']
            );
            catByName.set(normCat, newCatId);
            catById.add(newCatId);
            resolvedCatId = newCatId;
            createdCategories.push({
              id: newCatId,
              store_id: storeId,
              name: catName,
              description: '',
              is_active: 1,
              created_at: new Date().toISOString()
            });
          }
        }

        const normName = name.toLowerCase();
        const existingMatch = trimmedBarcode
          ? allocator.byBarcode.get(trimmedBarcode)
          : allocator.byName.get(normName);

        if (existingMatch) {
          if (mode === 'update') {
            const prevStock = Math.max(0, Number(existingMatch.stock_quantity) || 0);
            const hasExplicitStock = raw.stockQuantity !== undefined && raw.stockQuantity !== '' && raw.stockQuantity !== null;
            const nextStock = hasExplicitStock ? parsedStock : prevStock;

            tx.run(
              `UPDATE products SET
                name = ?,
                sku = COALESCE(?, sku),
                category_id = COALESCE(?, category_id),
                brand = COALESCE(?, brand),
                unit = ?,
                purchase_cost = ?,
                selling_price = ?,
                mrp = ?,
                stock_quantity = ?,
                reorder_threshold = ?,
                hsn_code = ?,
                tax_rate = ?,
                is_loose_weight = ?,
                updated_at = CURRENT_TIMESTAMP
              WHERE id = ? AND store_id = ?`,
              [
                name,
                trimmedSku,
                resolvedCatId,
                trimmedBrand,
                unit,
                parsedCost,
                parsedPrice,
                rawMrp,
                nextStock,
                parsedReorder,
                hsnCode,
                parsedTax,
                isLooseWeight,
                existingMatch.id,
                storeId
              ]
            );

            if (hasExplicitStock && nextStock !== prevStock) {
              tx.run(
                `INSERT INTO stock_movements (
                  id, store_id, product_id, movement_type, quantity, unit_cost, reference_type, reason, created_by
                ) VALUES (?, ?, ?, 'ADJUSTMENT', ?, ?, 'BULK_UPLOAD', 'Updated via bulk CSV upload', ?)`,
                [`mov_${crypto.randomUUID()}`, storeId, existingMatch.id, nextStock - prevStock, parsedCost, req.user.userId]
              );
            }
            existingMatch.stock_quantity = nextStock;
            affectedIds.push(existingMatch.id);
            updated++;
          } else {
            skipped.push({
              row: rowNum,
              name,
              reason: trimmedBarcode
                ? `Barcode '${trimmedBarcode}' already exists`
                : `Product '${name}' already exists`
            });
          }
          continue;
        }

        const finalBarcode = trimmedBarcode || allocator.nextCode();
        allocator.reserveCode(finalBarcode);
        const productId = `prd_${crypto.randomUUID()}`;

        tx.run(
          `INSERT INTO products (
            id, store_id, category_id, supplier_id, name, sku, barcode, brand, unit,
            purchase_cost, selling_price, mrp, stock_quantity, reorder_threshold,
            hsn_code, tax_rate, is_loose_weight, expiry_date, is_active
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1)`,
          [
            productId,
            storeId,
            resolvedCatId,
            name,
            trimmedSku,
            finalBarcode,
            trimmedBrand,
            unit,
            parsedCost,
            parsedPrice,
            rawMrp,
            parsedStock,
            parsedReorder,
            hsnCode,
            parsedTax,
            isLooseWeight
          ]
        );

        if (parsedStock > 0) {
          tx.run(
            `INSERT INTO stock_movements (
              id, store_id, product_id, movement_type, quantity, unit_cost, reference_type, reason, created_by
            ) VALUES (?, ?, ?, 'OPENING', ?, ?, 'BULK_UPLOAD', 'Opening stock via bulk CSV upload', ?)`,
            [`mov_${crypto.randomUUID()}`, storeId, productId, parsedStock, parsedCost, req.user.userId]
          );
        }

        const insertedStub = { id: productId, name, barcode: finalBarcode, sku: trimmedSku, stock_quantity: parsedStock };
        allocator.byBarcode.set(finalBarcode, insertedStub);
        allocator.byName.set(normName, insertedStub);
        affectedIds.push(productId);
        created++;
      }
    });

    let savedProducts = [];
    if (affectedIds.length > 0) {
      const placeholders = affectedIds.map(() => '?').join(', ');
      savedProducts = db.query(
        `SELECT p.*, c.name as category_name, s.name as supplier_name
         FROM products p
         LEFT JOIN categories c ON p.category_id = c.id
         LEFT JOIN suppliers s ON p.supplier_id = s.id
         WHERE p.store_id = ? AND p.id IN (${placeholders})`,
        [storeId, ...affectedIds]
      );
    }

    syncLocalDiskJson(storeId);
    for (const c of createdCategories) {
      try {
        await upsertMongoCategory(c);
      } catch (e) {
        recordPendingMongoOp(storeId, 'CATEGORY', c.id, 'UPSERT');
        console.warn('[KiranaOS Mongo] Bulk category sync warning:', e.message);
      }
    }
    if (savedProducts.length > 0) {
      await syncProductsBatchToMongoOrQueue(savedProducts, storeId);
    }

    res.status(201).json({
      success: true,
      summary: {
        total: rows.length,
        created,
        updated,
        skipped: skipped.length,
        failed: errors.length
      },
      skipped,
      errors,
      products: savedProducts
    });
  } catch (err) {
    console.error('[KiranaOS Product] Bulk upload error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function createProduct(req, res) {
  const storeId = req.user.storeId;
  if (!storeId) {
    return res.status(400).json({ success: false, error: 'Store context required' });
  }

  await ensureStoreCatalogHydrated(storeId);

  const {
    name,
    sku,
    barcode,
    categoryId,
    supplierId,
    brand,
    unit = 'PCS',
    purchaseCost = 0,
    sellingPrice,
    mrp,
    stockQuantity = 0,
    reorderThreshold = 10,
    hsnCode = '2106',
    taxRate = 5,
    isLooseWeight = 0,
    expiryDate = null
  } = req.body;

  if (!name || sellingPrice === undefined || mrp === undefined) {
    return res.status(400).json({ success: false, error: 'Name, selling price, and MRP are required' });
  }

  const db = getDb();
  const trimmedBarcode = barcode !== undefined && barcode !== null ? String(barcode).trim() : '';

  if (!trimmedBarcode) {
    return res.status(400).json({
      success: false,
      error: 'Item code / barcode is required. Products without an item code cannot be added.'
    });
  }

  // Validate duplicate barcode / item code in store
  const duplicate = findDuplicateItemCode(db, storeId, trimmedBarcode);
  if (duplicate) {
    return res.status(400).json({
      success: false,
      error: `Product '${duplicate.name}' already exists with item code '${trimmedBarcode}'. Products with the same item code cannot be added.`
    });
  }

  const finalBarcode = trimmedBarcode;

  // Safe category verification (prevent foreign key violation)
  let cleanCategoryId = null;
  if (categoryId && typeof categoryId === 'string' && categoryId.trim()) {
    const cat = db.get('SELECT id FROM categories WHERE id = ? AND store_id = ?', [categoryId.trim(), storeId]);
    if (cat) cleanCategoryId = cat.id;
  }

  // Safe supplier verification (prevent foreign key violation)
  let cleanSupplierId = null;
  if (supplierId && typeof supplierId === 'string' && supplierId.trim()) {
    const sup = db.get('SELECT id FROM suppliers WHERE id = ? AND store_id = ?', [supplierId.trim(), storeId]);
    if (sup) cleanSupplierId = sup.id;
  }

  const productId = `prd_${crypto.randomUUID()}`;
  const parsedCost = parseFloat(purchaseCost) || 0;
  const parsedPrice = parseFloat(sellingPrice);
  const parsedMrp = parseFloat(mrp);
  const parsedStock = Math.max(0, parseFloat(stockQuantity) || 0);

  try {
    db.transaction((tx) => {
      tx.run(
        `INSERT INTO products (
          id, store_id, category_id, supplier_id, name, sku, barcode, brand, unit,
          purchase_cost, selling_price, mrp, stock_quantity, reorder_threshold,
          hsn_code, tax_rate, is_loose_weight, expiry_date, is_active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          productId,
          storeId,
          cleanCategoryId,
          cleanSupplierId,
          name.trim(),
          sku ? sku.trim() : null,
          finalBarcode,
          brand ? brand.trim() : null,
          unit,
          parsedCost,
          parsedPrice,
          parsedMrp,
          parsedStock,
          Math.max(0, parseOptionalFinite(reorderThreshold, 10)),
          hsnCode,
          Math.max(0, parseOptionalFinite(taxRate, 0)),
          isLooseWeight ? 1 : 0,
          expiryDate || null
        ]
      );

      // If opening stock > 0, log movement
      if (parsedStock > 0) {
        tx.run(
          `INSERT INTO stock_movements (
            id, store_id, product_id, movement_type, quantity, unit_cost, reference_type, reason, created_by
          ) VALUES (?, ?, ?, 'OPENING', ?, ?, 'INITIAL_ENTRY', 'Initial opening stock entry', ?)`,
          [`mov_${crypto.randomUUID()}`, storeId, productId, parsedStock, parsedCost, req.user?.userId || null]
        );
      }
    });

    const created = db.get(
      `SELECT p.*, c.name as category_name, s.name as supplier_name
       FROM products p
       LEFT JOIN categories c ON p.category_id = c.id
       LEFT JOIN suppliers s ON p.supplier_id = s.id
       WHERE p.id = ?`,
      [productId]
    );
    syncLocalDiskJson(storeId);
    await syncProductToMongoOrQueue(created);
    res.status(201).json({ success: true, product: created });
  } catch (err) {
    console.error('[KiranaOS Product] Create product error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function updateProduct(req, res) {
  const storeId = req.user.storeId;
  const { id } = req.params;
  await ensureStoreCatalogHydrated(storeId);
  const db = getDb();

  const product = db.get('SELECT * FROM products WHERE id = ? AND store_id = ?', [id, storeId]);
  if (!product) {
    return res.status(404).json({ success: false, error: 'Product not found' });
  }

  const {
    name,
    sku,
    barcode,
    categoryId,
    supplierId,
    brand,
    unit,
    purchaseCost,
    sellingPrice,
    mrp,
    reorderThreshold,
    hsnCode,
    taxRate,
    isLooseWeight,
    isActive,
    expiryDate
  } = req.body;

  // Safe category verification
  let cleanCategoryId = undefined;
  if (categoryId !== undefined) {
    if (categoryId && typeof categoryId === 'string' && categoryId.trim()) {
      const cat = db.get('SELECT id FROM categories WHERE id = ? AND store_id = ?', [categoryId.trim(), storeId]);
      cleanCategoryId = cat ? cat.id : null;
    } else {
      cleanCategoryId = null;
    }
  }

  // Safe supplier verification
  let cleanSupplierId = undefined;
  if (supplierId !== undefined) {
    if (supplierId && typeof supplierId === 'string' && supplierId.trim()) {
      const sup = db.get('SELECT id FROM suppliers WHERE id = ? AND store_id = ?', [supplierId.trim(), storeId]);
      cleanSupplierId = sup ? sup.id : null;
    } else {
      cleanSupplierId = null;
    }
  }

  // Validate required and non-duplicate item code when provided
  if (barcode !== undefined) {
    const trimmedBarcode = barcode !== null ? String(barcode).trim() : '';
    if (!trimmedBarcode) {
      return res.status(400).json({
        success: false,
        error: 'Item code / barcode is required and cannot be empty.'
      });
    }
    if (trimmedBarcode.toLowerCase() !== String(product.barcode || '').trim().toLowerCase()) {
      const duplicate = findDuplicateItemCode(db, storeId, trimmedBarcode, id);
      if (duplicate) {
        return res.status(400).json({
          success: false,
          error: `Product '${duplicate.name}' already exists with item code '${trimmedBarcode}'. Products with the same item code cannot be added.`
        });
      }
    }
  }

  try {
    db.run(
      `UPDATE products SET
        name = COALESCE(?, name),
        sku = COALESCE(?, sku),
        barcode = COALESCE(?, barcode),
        category_id = CASE WHEN ? = 1 THEN ? ELSE category_id END,
        supplier_id = CASE WHEN ? = 1 THEN ? ELSE supplier_id END,
        brand = COALESCE(?, brand),
        unit = COALESCE(?, unit),
        purchase_cost = COALESCE(?, purchase_cost),
        selling_price = COALESCE(?, selling_price),
        mrp = COALESCE(?, mrp),
        reorder_threshold = COALESCE(?, reorder_threshold),
        hsn_code = COALESCE(?, hsn_code),
        tax_rate = COALESCE(?, tax_rate),
        is_loose_weight = COALESCE(?, is_loose_weight),
        is_active = COALESCE(?, is_active),
        expiry_date = COALESCE(?, expiry_date),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND store_id = ?`,
      [
        name !== undefined ? name.trim() : null,
        sku !== undefined ? (sku ? sku.trim() : null) : null,
        barcode !== undefined ? (barcode ? barcode.trim() : null) : null,
        cleanCategoryId !== undefined ? 1 : 0,
        cleanCategoryId !== undefined ? cleanCategoryId : null,
        cleanSupplierId !== undefined ? 1 : 0,
        cleanSupplierId !== undefined ? cleanSupplierId : null,
        brand !== undefined ? (brand ? brand.trim() : null) : null,
        unit !== undefined ? unit : null,
        purchaseCost !== undefined ? parseFloat(purchaseCost) : null,
        sellingPrice !== undefined ? parseFloat(sellingPrice) : null,
        mrp !== undefined ? parseFloat(mrp) : null,
        reorderThreshold !== undefined ? parseFloat(reorderThreshold) : null,
        hsnCode !== undefined ? hsnCode : null,
        taxRate !== undefined ? parseFloat(taxRate) : null,
        isLooseWeight !== undefined ? (isLooseWeight ? 1 : 0) : null,
        isActive !== undefined ? (isActive ? 1 : 0) : null,
        expiryDate !== undefined ? (expiryDate || null) : null,
        id,
        storeId
      ]
    );

    const updated = db.get(
      `SELECT p.*, c.name as category_name, s.name as supplier_name
       FROM products p
       LEFT JOIN categories c ON p.category_id = c.id
       LEFT JOIN suppliers s ON p.supplier_id = s.id
       WHERE p.id = ?`,
      [id]
    );
    syncLocalDiskJson(storeId);
    await syncProductToMongoOrQueue(updated);
    res.json({ success: true, product: updated });
  } catch (err) {
    console.error('[KiranaOS Product] Update product error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function adjustStock(req, res) {
  const storeId = req.user.storeId;
  const { productId, adjustmentQuantity, reason = '' } = req.body;

  if (!productId || adjustmentQuantity === undefined) {
    return res.status(400).json({
      success: false,
      error: 'Product ID and adjustment quantity are required'
    });
  }

  await ensureStoreCatalogHydrated(storeId);

  const db = getDb();
  const product = db.get('SELECT * FROM products WHERE id = ? AND store_id = ?', [productId, storeId]);
  if (!product) {
    return res.status(404).json({ success: false, error: 'Product not found' });
  }

  const qty = parseFloat(adjustmentQuantity);
  if (isNaN(qty) || qty === 0) {
    return res.status(400).json({ success: false, error: 'Adjustment quantity cannot be zero' });
  }

  const cleanReason = String(reason || '').trim() || 'Stock adjustment';
  const previousStock = Math.max(0, Number(product.stock_quantity) || 0);
  const nextStock = Math.max(0, previousStock + qty);
  const actualDelta = nextStock - previousStock;

  db.transaction((tx) => {
    tx.run(
      'UPDATE products SET stock_quantity = MAX(0, COALESCE(stock_quantity, 0) + ?), updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [qty, productId]
    );

    tx.run(
      `INSERT INTO stock_movements (
        id, store_id, product_id, movement_type, quantity, unit_cost, reference_type, reason, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', ?, ?, 'MANUAL_ADJUSTMENT', ?, ?)`,
      [
        `mov_${crypto.randomUUID()}`,
        storeId,
        productId,
        actualDelta,
        product.purchase_cost || 0,
        cleanReason,
        req.user.userId
      ]
    );
  });

  const updated = db.get('SELECT * FROM products WHERE id = ?', [productId]);
  syncLocalDiskJson(storeId);
  await syncProductToMongoOrQueue(updated);
  res.json({
    success: true,
    message: previousStock + qty < 0
      ? `Stock reduced to 0 ${product.unit} (clamped at 0)`
      : `Stock adjusted by ${qty > 0 ? '+' : ''}${qty} ${product.unit}`,
    stockQuantity: updated.stock_quantity
  });
}

export async function deleteProduct(req, res) {
  const storeId = req.user.storeId;
  const { id } = req.params;
  const db = getDb();

  const product = db.get('SELECT * FROM products WHERE id = ? AND store_id = ?', [id, storeId]);
  if (!product) {
    return res.status(404).json({ success: false, error: 'Product not found' });
  }

  try {
    let mode = 'deleted';
    db.transaction((tx) => {
      const hasSale = tx.get('SELECT 1 as hit FROM sale_items WHERE product_id = ? LIMIT 1', [id]);
      const hasPurchase = tx.get('SELECT 1 as hit FROM purchase_items WHERE product_id = ? LIMIT 1', [id]);
      const hasReturn = tx.get('SELECT 1 as hit FROM return_items WHERE product_id = ? LIMIT 1', [id]);

      if (hasSale || hasPurchase || hasReturn) {
        mode = 'archived';
        // Preserve invoice history while hiding item and freeing its numeric barcode/SKU
        tx.run(
          `UPDATE products
           SET is_active = 0, barcode = NULL, sku = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND store_id = ?`,
          [id, storeId]
        );
      } else {
        tx.run('DELETE FROM products WHERE id = ? AND store_id = ?', [id, storeId]);
      }
    });

    syncLocalDiskJson(storeId);
    await deleteProductFromMongoOrQueue(id, storeId);

    res.json({
      success: true,
      deletedId: id,
      mode,
      message: mode === 'archived'
        ? 'Product removed from catalog (invoice history preserved).'
        : 'Product deleted permanently.'
    });
  } catch (err) {
    console.error('[KiranaOS Product] Delete product error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

export function exportCsv(req, res) {
  const storeId = req.user.storeId;
  const db = getDb();
  const products = db.query(
    `SELECT p.name, p.barcode, p.sku, p.brand, p.unit, p.purchase_cost, p.selling_price, p.mrp,
            p.stock_quantity, p.reorder_threshold, p.hsn_code, p.tax_rate, p.is_loose_weight,
            c.name as category
     FROM products p
     LEFT JOIN categories c ON p.category_id = c.id
     WHERE p.store_id = ? AND p.is_active = 1
     ORDER BY p.name ASC`,
    [storeId]
  );

  const header = 'Name,Barcode,SKU,Brand,Category,Unit,CostPrice,SellingPrice,MRP,Stock,ReorderThreshold,HSN,TaxRate,IsLooseWeight\n';
  const rows = products.map(p => [
    `"${(p.name || '').replace(/"/g, '""')}"`,
    `"${p.barcode || ''}"`,
    `"${p.sku || ''}"`,
    `"${p.brand || ''}"`,
    `"${p.category || ''}"`,
    p.unit || 'PCS',
    p.purchase_cost || 0,
    p.selling_price || 0,
    p.mrp || 0,
    p.stock_quantity || 0,
    p.reorder_threshold || 10,
    p.hsn_code || '',
    p.tax_rate || 0,
    p.is_loose_weight ? 1 : 0
  ].join(',')).join('\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=kirana_products_${Date.now()}.csv`);
  res.send(header + rows);
}

export async function getCategories(req, res) {
  try {
    const storeId = req.user.storeId;
    await ensureStoreCatalogHydrated(storeId);
    const db = getDb();
    let categories = db.query(
      'SELECT * FROM categories WHERE store_id = ? AND is_active = 1 ORDER BY name ASC',
      [storeId]
    );

    // If store has 0 categories, auto-seed default retail categories
    if (!categories || categories.length === 0) {
      const defaultCats = [
        { name: 'General / FMCG', desc: 'General Kirana products and commodities' },
        { name: 'Groceries & Staples', desc: 'Rice, wheat, atta, pulses, sugar, oil' },
        { name: 'Snacks & Biscuits', desc: 'Chips, biscuits, namkeen, confectionery' },
        { name: 'Beverages & Soft Drinks', desc: 'Tea, coffee, soft drinks, juices' },
        { name: 'Dairy & Milk', desc: 'Milk, curd, butter, ghee, paneer' },
        { name: 'Personal Care & Cleaning', desc: 'Soaps, detergents, shampoo, toothpaste' }
      ];

      try {
        for (const dc of defaultCats) {
          const catId = `cat_${crypto.randomUUID().slice(0, 8)}_${storeId.replace(/[^a-zA-Z0-9]/g, '').slice(-6)}`;
          db.run(
            'INSERT INTO categories (id, store_id, name, description, is_active) VALUES (?, ?, ?, ?, 1) ON CONFLICT(id) DO NOTHING',
            [catId, storeId, dc.name, dc.desc]
          );
        }
        categories = db.query(
          'SELECT * FROM categories WHERE store_id = ? AND is_active = 1 ORDER BY name ASC',
          [storeId]
        );
      } catch (e) {
        console.warn('Auto-seed categories warning:', e.message);
      }
    }

    res.json({ success: true, categories });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

export async function createCategory(req, res) {
  const storeId = req.user.storeId;
  const { name, description } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ success: false, error: 'Category name is required' });
  }

  const db = getDb();
  const id = `cat_${crypto.randomUUID()}`;
  try {
    db.run(
      'INSERT INTO categories (id, store_id, name, description, is_active) VALUES (?, ?, ?, ?, 1)',
      [id, storeId, name.trim(), description || '']
    );
    const created = db.get('SELECT * FROM categories WHERE id = ?', [id]);
    try {
      await upsertMongoCategory(created);
    } catch (e) {
      recordPendingMongoOp(storeId, 'CATEGORY', id, 'UPSERT');
      console.warn('[KiranaOS Mongo] Category upsert warning:', e.message);
    }
    res.status(201).json({ success: true, category: created });
  } catch (err) {
    res.status(400).json({ success: false, error: 'Category with this name already exists' });
  }
}
