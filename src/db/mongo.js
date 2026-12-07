import { MongoClient } from 'mongodb';
import { config } from '../config/index.js';
import { getDb } from './index.js';

let cachedClient = null;
let cachedDb = null;
let clientPromise = null;
let mongoOfflineUntil = 0;
const MONGO_OFFLINE_COOLDOWN_MS = 30000;

/**
 * Returns a connected MongoDB client (reusing instance in serverless / hot environments)
 */
export async function getMongoClient() {
  if (cachedClient) {
    return cachedClient;
  }

  if (!process.env.VERCEL && Date.now() < mongoOfflineUntil) {
    throw new Error('MongoDB offline (cooldown active)');
  }

  if (!clientPromise) {
    const uri = config.mongo.uri;
    const timeoutMs = process.env.VERCEL ? 5000 : 2000;
    const client = new MongoClient(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: timeoutMs,
      connectTimeoutMS: timeoutMs,
      socketTimeoutMS: 20000,
    });
    clientPromise = client.connect().then((c) => {
      cachedClient = c;
      mongoOfflineUntil = 0;
      console.log('[KiranaOS Mongo] Connected to MongoDB Atlas cluster');
      return c;
    }).catch((err) => {
      clientPromise = null;
      if (!process.env.VERCEL) {
        mongoOfflineUntil = Date.now() + MONGO_OFFLINE_COOLDOWN_MS;
      }
      console.error('[KiranaOS Mongo] Failed to connect to MongoDB Atlas:', err.message);
      throw err;
    });
  }

  return clientPromise;
}

/**
 * Returns the MongoDB Database instance
 */
export async function getMongoDb() {
  if (cachedDb) return cachedDb;
  const client = await getMongoClient();
  cachedDb = client.db(config.mongo.dbName);
  return cachedDb;
}

/**
 * Returns the users collection with unique email index
 */
export async function getUsersCollection() {
  const db = await getMongoDb();
  const col = db.collection('users');
  try {
    await col.createIndex({ email: 1 }, { unique: true });
  } catch (e) {
    // Index already exists
  }
  return col;
}

function toEpochMs(val) {
  if (!val) return 0;
  if (val instanceof Date) return val.getTime();
  const s = String(val).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export function buildMongoStoreAndSettings(storeRow, settingsRow) {
  if (!storeRow || !storeRow.id) return { store_data: null, settings_data: null };
  const store_data = {
    id: storeRow.id,
    name: storeRow.name || 'Kirana Store',
    slug: storeRow.slug || `store-${storeRow.id}`,
    phone: storeRow.phone || '',
    email: storeRow.email || '',
    address: storeRow.address || '',
    city: storeRow.city || '',
    state: storeRow.state || '',
    pincode: storeRow.pincode || '',
    gstin: storeRow.gstin || '',
    status: storeRow.status || 'ACTIVE',
    updated_at: storeRow.updated_at || new Date().toISOString()
  };

  const settings_data = settingsRow ? {
    id: settingsRow.id || `set_${storeRow.id}`,
    store_id: storeRow.id,
    invoice_prefix: settingsRow.invoice_prefix || 'INV',
    next_invoice_number: Number(settingsRow.next_invoice_number) || 1,
    receipt_printer_type: settingsRow.receipt_printer_type || '58mm',
    enable_gst: settingsRow.enable_gst !== undefined ? (settingsRow.enable_gst ? 1 : 0) : 1,
    default_tax_rate: Number(settingsRow.default_tax_rate ?? 5),
    upi_id: settingsRow.upi_id || '',
    upi_name: settingsRow.upi_name || '',
    terms_and_conditions: settingsRow.terms_and_conditions ?? '',
    updated_at: settingsRow.updated_at || new Date().toISOString()
  } : null;

  return { store_data, settings_data };
}

export function formatStoreForClient(storeRow, settingsRow = null) {
  if (!storeRow) return null;
  return {
    id: storeRow.id,
    name: storeRow.name,
    slug: storeRow.slug,
    status: storeRow.status || 'ACTIVE',
    phone: storeRow.phone || '',
    email: storeRow.email || '',
    address: storeRow.address || '',
    city: storeRow.city || '',
    state: storeRow.state || '',
    pincode: storeRow.pincode || '',
    gstin: storeRow.gstin || '',
    invoicePrefix: settingsRow?.invoice_prefix || storeRow.invoicePrefix || 'INV',
    printerType: settingsRow?.receipt_printer_type || storeRow.printerType || storeRow.receiptPrinterType || '58mm',
    receiptPrinterType: settingsRow?.receipt_printer_type || storeRow.receiptPrinterType || storeRow.printerType || '58mm',
    enableGst: settingsRow ? Boolean(settingsRow.enable_gst) : true,
    defaultTaxRate: Number(settingsRow?.default_tax_rate ?? 5),
    upiId: settingsRow?.upi_id || storeRow.upiId || '',
    upiName: settingsRow?.upi_name || storeRow.upiName || storeRow.name || '',
    terms: settingsRow ? (settingsRow.terms_and_conditions ?? '') : (storeRow.terms ?? '')
  };
}

/**
 * Ensures store, settings, and subscription exist in SQLite without clobbering newer local edits
 */
export function syncStoreToSqlite(storeData, subscriptionData, settingsData = null) {
  if (!storeData || !storeData.id) return;
  try {
    const db = getDb();
    if (!db || typeof db.run !== 'function') return;

    const existingStore = db.get('SELECT * FROM stores WHERE id = ?', [storeData.id]);
    const incomingStoreMs = toEpochMs(storeData.updated_at);
    const existingStoreMs = toEpochMs(existingStore?.updated_at);
    const isPlaceholderStore =
      !existingStore ||
      existingStore.updated_at === '1970-01-01 00:00:00' ||
      (existingStore.name || '').trim() === '' ||
      existingStore.name === 'Kirana Store' ||
      existingStore.name === 'Kirana Retail Store' ||
      /'s Store$/i.test(existingStore.name || '') ||
      (existingStore.address === 'Market Road' && existingStore.pincode === '560001');
    const isPlaceholderIncoming =
      storeData.updated_at === '1970-01-01 00:00:00' ||
      (storeData.name || '').trim() === '' ||
      /'s Store$/i.test(storeData.name || '');

    const shouldWriteStore =
      !existingStore ||
      (isPlaceholderStore && !isPlaceholderIncoming) ||
      (!isPlaceholderIncoming && incomingStoreMs >= existingStoreMs);

    if (shouldWriteStore) {
      db.run(
        `INSERT INTO stores (id, name, slug, phone, email, address, city, state, pincode, gstin, status, is_active, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, COALESCE(?, CURRENT_TIMESTAMP))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           phone = COALESCE(excluded.phone, stores.phone),
           email = COALESCE(excluded.email, stores.email),
           address = COALESCE(excluded.address, stores.address),
           city = COALESCE(excluded.city, stores.city),
           state = COALESCE(excluded.state, stores.state),
           pincode = COALESCE(excluded.pincode, stores.pincode),
           gstin = COALESCE(excluded.gstin, stores.gstin),
           status = 'ACTIVE',
           updated_at = COALESCE(excluded.updated_at, CURRENT_TIMESTAMP)`,
        [
          storeData.id,
          storeData.name || 'Kirana Store',
          storeData.slug || `store-${storeData.id}`,
          storeData.phone !== undefined ? storeData.phone : null,
          storeData.email !== undefined ? storeData.email : null,
          storeData.address !== undefined ? storeData.address : null,
          storeData.city !== undefined ? storeData.city : null,
          storeData.state !== undefined ? storeData.state : null,
          storeData.pincode !== undefined ? storeData.pincode : null,
          storeData.gstin !== undefined ? storeData.gstin : null,
          storeData.updated_at || null
        ]
      );
    }

    const existingSettings = db.get('SELECT * FROM store_settings WHERE store_id = ?', [storeData.id]);
    if (settingsData) {
      const incomingSettingsMs = toEpochMs(settingsData.updated_at);
      const existingSettingsMs = toEpochMs(existingSettings?.updated_at);
      const isPlaceholderSettings =
        !existingSettings ||
        existingSettings.updated_at === '1970-01-01 00:00:00' ||
        existingSettings.terms_and_conditions === 'Goods once sold cannot be returned without receipt within 3 days.';
      if (isPlaceholderSettings || incomingSettingsMs >= existingSettingsMs) {
        db.run(
          `INSERT INTO store_settings (
            id, store_id, invoice_prefix, next_invoice_number, receipt_printer_type,
            enable_gst, default_tax_rate, upi_id, upi_name, terms_and_conditions, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
          ON CONFLICT(store_id) DO UPDATE SET
            invoice_prefix = excluded.invoice_prefix,
            receipt_printer_type = excluded.receipt_printer_type,
            enable_gst = excluded.enable_gst,
            default_tax_rate = excluded.default_tax_rate,
            upi_id = excluded.upi_id,
            upi_name = excluded.upi_name,
            terms_and_conditions = excluded.terms_and_conditions,
            updated_at = COALESCE(excluded.updated_at, CURRENT_TIMESTAMP)`,
          [
            settingsData.id || `set_${storeData.id}`,
            storeData.id,
            settingsData.invoice_prefix || 'INV',
            Number(settingsData.next_invoice_number) || 1,
            settingsData.receipt_printer_type || '58mm',
            settingsData.enable_gst !== undefined ? (settingsData.enable_gst ? 1 : 0) : 1,
            Number(settingsData.default_tax_rate ?? 5.0),
            settingsData.upi_id ?? '',
            settingsData.upi_name ?? (storeData.name || ''),
            settingsData.terms_and_conditions ?? '',
            settingsData.updated_at || null
          ]
        );
      }
    } else if (!existingSettings) {
      db.run(
        `INSERT INTO store_settings (id, store_id, invoice_prefix, next_invoice_number, receipt_printer_type, enable_gst, upi_name, terms_and_conditions)
         VALUES (?, ?, 'INV', 1, '58mm', 0, ?, '')
         ON CONFLICT(store_id) DO NOTHING`,
        [`set_${storeData.id}`, storeData.id, storeData.name || 'Kirana Store']
      );
    }

    const planId = subscriptionData?.plan_id || 'plan_annual';
    const startsAt = subscriptionData?.starts_at || new Date().toISOString();
    const expiresAt = subscriptionData?.expires_at || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const subId = subscriptionData?.id || `sub_${storeData.id}`;

    db.run(
      `INSERT INTO subscriptions (id, store_id, plan_id, status, starts_at, expires_at)
       VALUES (?, ?, ?, 'ACTIVE', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = 'ACTIVE',
         expires_at = excluded.expires_at`,
      [subId, storeData.id, planId, startsAt, expiresAt]
    );
  } catch (err) {
    console.warn('[KiranaOS Sync] SQLite store sync warning:', err.message);
  }
}

/**
 * Syncs a MongoDB user document into the local SQLite users table.
 * Ensures the referenced store exists first so foreign keys never fail.
 */
export function syncUserToSqlite(userDoc) {
  if (!userDoc || !userDoc.id || !userDoc.email) return;
  try {
    const db = getDb();
    if (!db || typeof db.run !== 'function') return;

    // 1. If user has store_id, ensure store and settings are synced safely in SQLite
    if (userDoc.store_id && userDoc.store_data) {
      syncStoreToSqlite(userDoc.store_data, userDoc.subscription_data, userDoc.settings_data || null);
    } else if (userDoc.store_id) {
      const existingStore = db.get('SELECT id FROM stores WHERE id = ?', [userDoc.store_id]);
      if (!existingStore) {
        syncStoreToSqlite({
          id: userDoc.store_id,
          name: 'Kirana Store',
          slug: `store-${userDoc.store_id}`,
          phone: userDoc.phone,
          email: userDoc.email,
          updated_at: '1970-01-01 00:00:00'
        }, userDoc.subscription_data, userDoc.settings_data || null);
      }
    }

    // 2. Insert or update user record
    db.run(
      `INSERT INTO users (id, store_id, email, password_hash, full_name, phone, role, is_active, must_change_password)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         store_id = excluded.store_id,
         email = excluded.email,
         password_hash = excluded.password_hash,
         full_name = excluded.full_name,
         phone = excluded.phone,
         role = excluded.role,
         is_active = excluded.is_active,
         must_change_password = excluded.must_change_password,
         updated_at = CURRENT_TIMESTAMP`,
      [
        userDoc.id,
        userDoc.store_id || null,
        userDoc.email.toLowerCase().trim(),
        userDoc.password_hash,
        userDoc.full_name || '',
        userDoc.phone || null,
        userDoc.role,
        userDoc.is_active !== undefined ? (userDoc.is_active ? 1 : 0) : 1,
        userDoc.must_change_password ? 1 : 0
      ]
    );
  } catch (err) {
    console.warn('[KiranaOS Sync] SQLite user sync warning:', err.message);
  }
}

/**
 * Find a user document by email (case-insensitive)
 */
export async function findMongoUserByEmail(email) {
  if (!email) return null;
  const col = await getUsersCollection();
  const normalizedEmail = email.toLowerCase().trim();
  return col.findOne({ email: normalizedEmail });
}

/**
 * Find a user document by id
 */
export async function findMongoUserById(id) {
  if (!id) return null;
  const col = await getUsersCollection();
  return col.findOne({ id });
}

/**
 * Create a new user document in MongoDB and sync to SQLite
 */
export async function createMongoUser(userData) {
  const col = await getUsersCollection();
  const normalizedEmail = userData.email.toLowerCase().trim();

  const existing = await col.findOne({ email: normalizedEmail });
  if (existing) {
    throw new Error('A user with this email address already exists in MongoDB.');
  }

  const doc = {
    id: userData.id,
    store_id: userData.store_id || null,
    email: normalizedEmail,
    password_hash: userData.password_hash,
    full_name: userData.full_name,
    phone: userData.phone || null,
    role: userData.role, // SUPER_ADMIN, STORE_OWNER, STORE_MANAGER, CASHIER
    is_active: userData.is_active !== undefined ? (userData.is_active ? 1 : 0) : 1,
    must_change_password: userData.must_change_password ? 1 : 0,
    store_data: userData.store_data || null,
    subscription_data: userData.subscription_data || null,
    created_at: userData.created_at || new Date(),
    updated_at: new Date()
  };

  await col.insertOne(doc);
  syncUserToSqlite(doc);
  return doc;
}

/**
 * Update a user document in MongoDB and sync to SQLite
 */
export async function updateMongoUser(id, updates) {
  const col = await getUsersCollection();
  const updatePayload = {
    ...updates,
    updated_at: new Date()
  };

  if (updatePayload.email) {
    updatePayload.email = updatePayload.email.toLowerCase().trim();
  }

  await col.updateOne({ id }, { $set: updatePayload });
  const updatedUser = await col.findOne({ id });
  if (updatedUser) {
    syncUserToSqlite(updatedUser);
  }
  return updatedUser;
}

/**
 * Update user password hash in MongoDB
 */
export async function updateMongoPassword(id, passwordHash) {
  return updateMongoUser(id, {
    password_hash: passwordHash,
    must_change_password: 0
  });
}

/**
 * List users from MongoDB with optional filter (e.g. by store_id)
 */
export async function listMongoUsers(filter = {}) {
  const col = await getUsersCollection();
  return col.find(filter).project({ password_hash: 0 }).sort({ created_at: -1 }).toArray();
}

/**
 * Permanently delete a user from MongoDB Atlas
 */
export async function deleteMongoUser(id, email = null) {
  const col = await getUsersCollection();
  const conditions = [];
  if (id) conditions.push({ id });
  if (email) conditions.push({ email: email.toLowerCase().trim() });
  if (conditions.length === 0) return { deletedCount: 0 };
  return col.deleteOne({ $or: conditions });
}

/**
 * Seed default credentials into MongoDB if collection is empty or users are missing
 */
export async function seedMongoCredentials(seedUsers = []) {
  try {
    const col = await getUsersCollection();
    for (const u of seedUsers) {
      const existing = await col.findOne({ email: u.email.toLowerCase().trim() });
      if (!existing) {
        await col.insertOne({
          id: u.id,
          store_id: u.store_id || null,
          email: u.email.toLowerCase().trim(),
          password_hash: u.password_hash,
          full_name: u.full_name,
          phone: u.phone || null,
          role: u.role,
          is_active: 1,
          must_change_password: u.must_change_password ? 1 : 0,
          created_at: new Date(),
          updated_at: new Date()
        });
        console.log(`[KiranaOS Mongo] Seeded user credentials into MongoDB: ${u.email} (${u.role})`);
      }
    }
  } catch (err) {
    console.error('[KiranaOS Mongo] Failed to seed credentials into MongoDB:', err.message);
  }
}

const hydratedCatalogStores = new Set();
const hydratedSettingsStores = new Set();
const hydratingSettingsPromises = new Map();
const hydratedUsers = new Set();
const hydratingUserPromises = new Map();

export async function ensureUserHydratedInSqlite(tokenUser, storeId = null) {
  const userId = tokenUser?.userId || tokenUser?.id;
  if (!userId) return;

  const db = getDb();
  if (!db || typeof db.get !== 'function') return;

  const existing = db.get('SELECT id FROM users WHERE id = ?', [userId]);
  if (existing) {
    hydratedUsers.add(userId);
    return;
  }

  if (!hydratedUsers.has(userId)) {
    if (hydratingUserPromises.has(userId)) {
      await hydratingUserPromises.get(userId);
    } else {
      const run = (async () => {
        try {
          const mongoUser = await findMongoUserById(userId);
          if (mongoUser) {
            syncUserToSqlite(mongoUser);
          }
          hydratedUsers.add(userId);
        } catch (err) {
          console.warn('[KiranaOS Mongo] User hydration warning:', err.message);
        } finally {
          hydratingUserPromises.delete(userId);
        }
      })();
      hydratingUserPromises.set(userId, run);
      await run;
    }
  }

  // Offline / fallback guarantee so SQLite FOREIGN KEY (cashier_id -> users.id) never fails
  const stillMissing = db.get('SELECT id FROM users WHERE id = ?', [userId]);
  if (!stillMissing) {
    const resolvedStoreId = storeId || tokenUser?.storeId || null;
    if (resolvedStoreId) {
      const storeRow = db.get('SELECT id FROM stores WHERE id = ?', [resolvedStoreId]);
      if (!storeRow) {
        syncStoreToSqlite({
          id: resolvedStoreId,
          name: 'Kirana Store',
          slug: `store-${resolvedStoreId}`,
          updated_at: '1970-01-01 00:00:00'
        }, null);
      }
    }
    const rawEmail = (tokenUser?.email || `${userId}@session.local`).toLowerCase().trim();
    const emailTaken = db.get('SELECT id FROM users WHERE LOWER(email) = ?', [rawEmail]);
    const safeEmail = emailTaken ? `${userId}@session.local` : rawEmail;
    db.run(
      `INSERT OR IGNORE INTO users (id, store_id, email, password_hash, full_name, role, is_active, must_change_password)
       VALUES (?, ?, ?, 'token-session', ?, ?, 1, 0)`,
      [
        userId,
        resolvedStoreId,
        safeEmail,
        tokenUser?.fullName || 'Store Staff',
        tokenUser?.role || 'STORE_OWNER'
      ]
    );
  }
}

export async function syncStoreSettingsToMongo(storeId, storeRow, settingsRow) {
  if (!storeId || !storeRow) return;
  const col = await getUsersCollection();
  const { store_data, settings_data } = buildMongoStoreAndSettings(storeRow, settingsRow);
  const updateFields = { updated_at: new Date() };
  if (store_data) updateFields.store_data = store_data;
  if (settings_data) updateFields.settings_data = settings_data;

  await col.updateMany({ store_id: storeId }, { $set: updateFields });
  hydratedSettingsStores.add(storeId);
}

export async function ensureStoreSettingsHydrated(storeId, { force = false } = {}) {
  if (!storeId || (!force && hydratedSettingsStores.has(storeId))) return;

  const db = getDb();
  if (!db || typeof db.get !== 'function') return;

  if (!force && !process.env.VERCEL) {
    const localStore = db.get('SELECT id, name, updated_at FROM stores WHERE id = ?', [storeId]);
    const localSettings = db.get('SELECT id FROM store_settings WHERE store_id = ?', [storeId]);
    const hasLocalConfig =
      localStore &&
      localStore.updated_at !== '1970-01-01 00:00:00' &&
      (localStore.name || '').trim() !== '' &&
      localStore.name !== 'Kirana Store' &&
      localSettings;
    if (hasLocalConfig) {
      hydratedSettingsStores.add(storeId);
      return;
    }
  }

  if (!force && hydratingSettingsPromises.has(storeId)) {
    return hydratingSettingsPromises.get(storeId);
  }

  const run = (async () => {
    try {
      const col = await getUsersCollection();
      const doc =
        (await col.findOne({ store_id: storeId, settings_data: { $ne: null } })) ||
        (await col.findOne({ store_id: storeId, store_data: { $ne: null } }));
      if (doc?.store_data) {
        syncStoreToSqlite(doc.store_data, doc.subscription_data, doc.settings_data || null);
      }
      hydratedSettingsStores.add(storeId);
    } catch (err) {
      console.warn('[KiranaOS Mongo] Store settings hydration warning:', err.message);
    } finally {
      hydratingSettingsPromises.delete(storeId);
    }
  })();

  hydratingSettingsPromises.set(storeId, run);
  return run;
}

export async function getCategoriesCollection() {
  const db = await getMongoDb();
  const col = db.collection('categories');
  try {
    await col.createIndex({ id: 1 }, { unique: true });
    await col.createIndex({ store_id: 1 });
  } catch (e) {}
  return col;
}

export async function getProductsCollection() {
  const db = await getMongoDb();
  const col = db.collection('products');
  try {
    await col.createIndex({ id: 1 }, { unique: true });
    await col.createIndex({ store_id: 1 });
  } catch (e) {}
  return col;
}

export async function upsertMongoCategory(cat) {
  if (!cat || !cat.id) return;
  const col = await getCategoriesCollection();
  await col.updateOne(
    { id: cat.id },
    {
      $set: {
        id: cat.id,
        store_id: cat.store_id,
        name: cat.name,
        description: cat.description || '',
        is_active: cat.is_active !== undefined ? (cat.is_active ? 1 : 0) : 1,
        created_at: cat.created_at || new Date().toISOString()
      }
    },
    { upsert: true }
  );
}

export async function upsertMongoProduct(prod) {
  if (!prod || !prod.id) return;
  const col = await getProductsCollection();
  await col.updateOne(
    { id: prod.id },
    {
      $set: {
        id: prod.id,
        store_id: prod.store_id,
        category_id: prod.category_id || null,
        supplier_id: prod.supplier_id || null,
        name: prod.name,
        sku: prod.sku || null,
        barcode: prod.barcode || null,
        brand: prod.brand || null,
        unit: prod.unit || 'PCS',
        purchase_cost: Number(prod.purchase_cost) || 0,
        selling_price: Number(prod.selling_price) || 0,
        mrp: Number(prod.mrp) || 0,
        stock_quantity: Math.max(0, Number(prod.stock_quantity) || 0),
        reorder_threshold: Number(prod.reorder_threshold) || 10,
        hsn_code: prod.hsn_code || '2106',
        tax_rate: Number(prod.tax_rate) || 0,
        is_loose_weight: prod.is_loose_weight ? 1 : 0,
        expiry_date: prod.expiry_date || null,
        is_active: prod.is_active !== undefined ? (prod.is_active ? 1 : 0) : 1,
        created_at: prod.created_at || new Date().toISOString(),
        updated_at: prod.updated_at || new Date().toISOString()
      }
    },
    { upsert: true }
  );
}

export async function deleteMongoProduct(id, storeId = null) {
  if (!id) return;
  const col = await getProductsCollection();
  const filter = storeId ? { id, store_id: storeId } : { id };
  await col.deleteOne(filter);
}

export async function syncLocalCatalogToMongo(storeId = null) {
  const db = getDb();
  if (!db || typeof db.query !== 'function') return { categories: 0, products: 0 };

  const cats = storeId
    ? db.query('SELECT * FROM categories WHERE store_id = ? AND is_active = 1', [storeId])
    : db.query('SELECT * FROM categories WHERE is_active = 1');
  const prods = storeId
    ? db.query('SELECT * FROM products WHERE store_id = ? AND is_active = 1', [storeId])
    : db.query('SELECT * FROM products WHERE is_active = 1');

  if (cats.length > 0) {
    const catCol = await getCategoriesCollection();
    await catCol.bulkWrite(
      cats.map((c) => ({
        updateOne: {
          filter: { id: c.id },
          update: {
            $set: {
              id: c.id,
              store_id: c.store_id,
              name: c.name,
              description: c.description || '',
              is_active: c.is_active ? 1 : 0,
              created_at: c.created_at || new Date().toISOString()
            }
          },
          upsert: true
        }
      })),
      { ordered: false }
    );
  }

  if (prods.length > 0) {
    const prodCol = await getProductsCollection();
    await prodCol.bulkWrite(
      prods.map((p) => ({
        updateOne: {
          filter: { id: p.id },
          update: {
            $set: {
              id: p.id,
              store_id: p.store_id,
              category_id: p.category_id || null,
              supplier_id: p.supplier_id || null,
              name: p.name,
              sku: p.sku || null,
              barcode: p.barcode || null,
              brand: p.brand || null,
              unit: p.unit || 'PCS',
              purchase_cost: Number(p.purchase_cost) || 0,
              selling_price: Number(p.selling_price) || 0,
              mrp: Number(p.mrp) || 0,
              stock_quantity: Math.max(0, Number(p.stock_quantity) || 0),
              reorder_threshold: Number(p.reorder_threshold) || 10,
              hsn_code: p.hsn_code || '2106',
              tax_rate: Number(p.tax_rate) || 0,
              is_loose_weight: p.is_loose_weight ? 1 : 0,
              expiry_date: p.expiry_date || null,
              is_active: p.is_active ? 1 : 0,
              created_at: p.created_at || new Date().toISOString(),
              updated_at: p.updated_at || new Date().toISOString()
            }
          },
          upsert: true
        }
      })),
      { ordered: false }
    );
  }

  const storesList = storeId
    ? db.query('SELECT * FROM stores WHERE id = ?', [storeId])
    : db.query('SELECT * FROM stores');
  for (const s of storesList) {
    const settingsRow = db.get('SELECT * FROM store_settings WHERE store_id = ?', [s.id]);
    await syncStoreSettingsToMongo(s.id, s, settingsRow);
  }

  return { categories: cats.length, products: prods.length };
}

export async function ensureStoreCatalogHydrated(storeId) {
  if (!storeId || hydratedCatalogStores.has(storeId)) return;

  const db = getDb();
  if (!db || typeof db.get !== 'function') return;

  const existingCount = db.get('SELECT COUNT(*) as count FROM products WHERE store_id = ?', [storeId])?.count || 0;
  if (existingCount > 0) {
    hydratedCatalogStores.add(storeId);
    return;
  }

  try {
    const catCol = await getCategoriesCollection();
    const prodCol = await getProductsCollection();
    const [mongoCats, mongoProds] = await Promise.all([
      catCol.find({ store_id: storeId, is_active: { $ne: 0 } }).toArray(),
      prodCol.find({ store_id: storeId, is_active: { $ne: 0 } }).toArray()
    ]);

    if (mongoCats.length > 0 || mongoProds.length > 0) {
      await ensureStoreSettingsHydrated(storeId);
      // Ensure store row exists so SQLite FKs never fail
      const storeRow = db.get('SELECT id FROM stores WHERE id = ?', [storeId]);
      if (!storeRow) {
        syncStoreToSqlite({ id: storeId, name: 'Kirana Store', slug: `store-${storeId}` }, null);
      }

      db.transaction((tx) => {
        for (const c of mongoCats) {
          tx.run(
            `INSERT INTO categories (id, store_id, name, description, is_active)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               is_active = excluded.is_active`,
            [c.id, storeId, c.name, c.description || '', c.is_active ? 1 : 0]
          );
        }

        for (const p of mongoProds) {
          tx.run(
            `INSERT INTO products (
              id, store_id, category_id, supplier_id, name, sku, barcode, brand, unit,
              purchase_cost, selling_price, mrp, stock_quantity, reorder_threshold,
              hsn_code, tax_rate, is_loose_weight, expiry_date, is_active
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              category_id = excluded.category_id,
              name = excluded.name,
              sku = excluded.sku,
              barcode = excluded.barcode,
              brand = excluded.brand,
              unit = excluded.unit,
              purchase_cost = excluded.purchase_cost,
              selling_price = excluded.selling_price,
              mrp = excluded.mrp,
              stock_quantity = excluded.stock_quantity,
              reorder_threshold = excluded.reorder_threshold,
              hsn_code = excluded.hsn_code,
              tax_rate = excluded.tax_rate,
              is_loose_weight = excluded.is_loose_weight,
              expiry_date = excluded.expiry_date,
              is_active = excluded.is_active,
              updated_at = CURRENT_TIMESTAMP`,
            [
              p.id,
              storeId,
              p.category_id || null,
              null,
              p.name,
              p.sku || null,
              p.barcode || null,
              p.brand || null,
              p.unit || 'PCS',
              Number(p.purchase_cost) || 0,
              Number(p.selling_price) || 0,
              Number(p.mrp) || 0,
              Math.max(0, Number(p.stock_quantity) || 0),
              Number(p.reorder_threshold) || 10,
              p.hsn_code || '2106',
              Number(p.tax_rate) || 0,
              p.is_loose_weight ? 1 : 0,
              p.expiry_date || null,
              p.is_active !== undefined ? (p.is_active ? 1 : 0) : 1
            ]
          );
        }
      });
      console.log(`[KiranaOS Mongo] Hydrated ${mongoCats.length} categories & ${mongoProds.length} products into SQLite for ${storeId}`);
    }
    hydratedCatalogStores.add(storeId);
  } catch (err) {
    console.warn('[KiranaOS Mongo] Catalog hydration warning:', err.message);
  }
}
