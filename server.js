require('express-async-errors');
require('dotenv').config();
const express = require('express');
const multer = require('multer');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { query, queryOne, execute } = require('./database');
const cloudinary = require('./cloudinary');
const bcrypt = require('bcryptjs');

const app = express();
const PORT = process.env.PORT || 3000;
const sseClients = [];
const loginAttempts = new Map();
const SESSION_DURATION = 4 * 60 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MINUTES = 15;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/public', express.static(path.join(__dirname, 'public')));
app.use('/admin', express.static(path.join(__dirname, 'admin')));
// Isolated design-preview site. Served read-only; no API or DB changes.
app.use('/test-website', express.static(path.join(__dirname, 'public', 'test-website'), { extensions: ['html'] }));

// --- Helper ---
async function getSetting(key) {
  const row = await queryOne('SELECT value FROM settings WHERE key = $1', [key]);
  if (row) return row.value;
  const envMap = {
    shipping_charge: process.env.SHIPPING_CHARGE || '50',
    shipping_charge_thrift: process.env.SHIPPING_CHARGE_THRIFT || '50',
    shipping_charge_jewelry: process.env.SHIPPING_CHARGE_JEWELRY || '70',
    upi_id: process.env.UPI_ID || '8401535686@fam',
    upi_name: process.env.UPI_NAME || 'Mellowluv',
    contact_phone: process.env.CONTACT_PHONE || '8401535686',
    contact_instagram: process.env.CONTACT_INSTAGRAM || '@mellowluvv_',
    admin_username: process.env.ADMIN_USERNAME || 'admin',
    admin_password: process.env.ADMIN_PASSWORD || 'admin123',
    ntfy_topic: process.env.NTFY_TOPIC || ''
  };
  return envMap[key] || null;
}

async function getShippingForCategory(category) {
  if (category === 'thrift') return parseFloat(await getSetting('shipping_charge_thrift')) || 50;
  return parseFloat(await getSetting('shipping_charge_jewelry')) || 70;
}

// Build a strictly spec-shaped UPI intent link.
// - pa is kept RAW (some payment apps do not decode %40 back to @ and reject the VPA)
// - am uses exactly 2 decimals (bare integers are rejected by some apps)
// - tn avoids '#' and spaces, which can truncate the payload in stricter parsers
function buildUpiLink(upiId, upiName, amount, orderId) {
  const pa = String(upiId || '').trim();
  const pn = String(upiName || '').trim() || 'Mellowluv';
  const am = Number(amount || 0).toFixed(2);
  const tn = `Order-${orderId}`;
  return `upi://pay?pa=${pa}&pn=${encodeURIComponent(pn)}&am=${am}&tn=${encodeURIComponent(tn)}&cu=INR`;
}

// A larger, higher-resolution QR scans far more reliably off a phone screen.
// Keep the standard 4-module quiet zone around the code.
const QR_OPTIONS = { width: 512, margin: 4, errorCorrectionLevel: 'M' };

// Single source of truth for an order's payment details. The payment page
// fetches these by order id so the QR data URL never has to travel inside the
// page URL (which can be truncated by mobile browsers / in-app webviews).
async function buildPaymentDetails(order) {
  const upiId = String((await getSetting('upi_id')) || '').trim();
  const upiName = String((await getSetting('upi_name')) || '').trim() || 'Mellowluv';
  const amount = Math.round(Number(order.total) || 0);
  const upiLink = buildUpiLink(upiId, upiName, amount, order.id);
  const qrDataUrl = await QRCode.toDataURL(upiLink, QR_OPTIONS);
  return {
    order_id: order.id,
    amount,
    upi_id: upiId,
    upi_name: upiName,
    upi_link: upiLink,
    qr_code: qrDataUrl
  };
}

// --- Migrations ---
// Serverless (Vercel) freezes the process as soon as a response is sent, so a
// fire-and-forget migration can be killed halfway. Migrations must therefore be
// awaited before API traffic. Each statement is isolated so one failure cannot
// silently skip the rest (that is how the batches table could go missing).
const MIGRATION_STATEMENTS = [
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS city TEXT DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS state TEXT DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS whatsapp_optin BOOLEAN DEFAULT false",
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMP",
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_screenshot TEXT DEFAULT ''",
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS screenshot_uploaded_at TIMESTAMP",
  "CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, username TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
  "CREATE TABLE IF NOT EXISTS batches (id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)",
  "ALTER TABLE orders ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL",
  "ALTER TABLE products ADD COLUMN IF NOT EXISTS images TEXT DEFAULT '[]'",
  "ALTER TABLE products ADD COLUMN IF NOT EXISTS videos TEXT DEFAULT '[]'",
  "ALTER TABLE products ADD COLUMN IF NOT EXISTS offer_price REAL",
  "ALTER TABLE products ADD COLUMN IF NOT EXISTS offer_note TEXT",
  "ALTER TABLE products ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ"
];

const SCHEMA_VERSION = '2026-11-17-batches-v1';

let migrationsPromise = null;
let batchSchemaReady = false;

async function runMigrations() {
  // Fast path: a tiny version marker keeps warm/cold starts to one check
  // instead of re-running every DDL statement on each serverless boot.
  let alreadyApplied = false;
  try {
    await execute('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
    const applied = await queryOne('SELECT version FROM schema_migrations WHERE version = $1', [SCHEMA_VERSION]);
    alreadyApplied = !!applied;
  } catch (e) {
    console.error('Migration check warning:', e.message);
  }

  if (!alreadyApplied) {
    let allOk = true;
    for (const sql of MIGRATION_STATEMENTS) {
      try {
        await execute(sql);
      } catch (e) {
        allOk = false;
        console.error('Migration warning:', e.message, '|', sql.slice(0, 70));
      }
    }
    if (allOk) {
      try {
        await execute('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING', [SCHEMA_VERSION]);
      } catch (e) {
        console.error('Migration version warning:', e.message);
      }
      batchSchemaReady = true;
    }
  } else {
    batchSchemaReady = true;
  }
}

function ensureMigrations() {
  if (!migrationsPromise) migrationsPromise = runMigrations();
  return migrationsPromise;
}

// Batches are the newest feature; self-heal their schema on first use as well.
async function ensureBatchSchema() {
  if (batchSchemaReady) return;
  let ok = true;
  try {
    await execute('CREATE TABLE IF NOT EXISTS batches (id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)');
  } catch (e) { ok = false; console.error('Batch table migration warning:', e.message); }
  try {
    await execute('ALTER TABLE orders ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL');
  } catch (e) { ok = false; console.error('Order batch_id migration warning:', e.message); }
  if (ok) batchSchemaReady = true;
}

app.use(async (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    try { await ensureMigrations(); } catch (e) { console.error('Migration error:', e.message); }
  }
  next();
});

// --- SSE ---
app.get('/api/admin/events', async (req, res) => {
  const auth = req.headers.authorization || '';
  const token = (auth.startsWith('Bearer ') ? auth.split(' ')[1] : '') || req.query.token || '';
  const row = await queryOne('SELECT * FROM admin_sessions WHERE token = $1', [token]);
  if (!row || Date.now() - new Date(row.created_at).getTime() > SESSION_DURATION) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('data: {"type":"connected"}\n\n');
  sseClients.push(res);
  res.on('close', () => { const idx = sseClients.indexOf(res); if (idx > -1) sseClients.splice(idx, 1); });
});

async function notifyNewOrder(order) {
  const data = JSON.stringify({ type: 'new_order', order: { id: order.id, customer_name: order.customer_name, product_name: order.product_name, total: order.total, phone: order.phone } });
  sseClients.forEach(c => c.write('data: ' + data + '\n\n'));
}

function parseOrderItems(order) {
  const note = order.extra_note || '';
  const itemsMatch = note.match(/Items:\s*(\[.*\])$/);
  if (itemsMatch) {
    try { return JSON.parse(itemsMatch[1]); } catch (e) { console.error('Parse items error:', e); }
  }
  if (order.product_id && order.quantity) return [{ id: order.product_id, qty: order.quantity }];
  return [];
}

async function adminAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  const token = auth.split(' ')[1];
  const row = await queryOne('SELECT * FROM admin_sessions WHERE token = $1', [token]);
  if (!row) return res.status(401).json({ error: 'Unauthorized' });
  if (Date.now() - new Date(row.created_at).getTime() > SESSION_DURATION) {
    await execute('DELETE FROM admin_sessions WHERE token = $1', [token]);
    return res.status(401).json({ error: 'Session expired' });
  }
  next();
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Customer Auth ---
async function customerAuth(req, res, next) {
  const token = req.headers['x-customer-token'];
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  const customer = await queryOne('SELECT * FROM customers WHERE token = $1', [token]);
  if (!customer) return res.status(401).json({ error: 'Invalid session' });
  req.customer = customer;
  next();
}

app.post('/api/customer/signup', async (req, res) => {
  const { name, phone, password } = req.body;
  if (!name || !phone || !password) return res.status(400).json({ error: 'Name, phone, and password required' });
  if (!/^[0-9]{10}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number' });
  if (password.length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters' });
  const existing = await queryOne('SELECT * FROM customers WHERE phone = $1', [phone]);
  if (existing) return res.status(400).json({ error: 'Phone already registered. Login instead.' });
  const token = 'cust_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  const hashed = await bcrypt.hash(password, 10);
  await execute('INSERT INTO customers (phone, name, password, token, loyalty_points, discount_used) VALUES ($1, $2, $3, $4, 0, 0)', [phone, name, hashed, token]);
  res.json({ success: true, token, customer: { phone, name } });
});

app.post('/api/customer/login', async (req, res) => {
  const { phone, password } = req.body;
  if (!phone || !password) return res.status(400).json({ error: 'Phone and password required' });
  const customer = await queryOne('SELECT * FROM customers WHERE phone = $1', [phone]);
  if (!customer) return res.status(401).json({ error: 'Invalid phone or password' });
  const valid = await bcrypt.compare(password, customer.password);
  if (!valid) return res.status(401).json({ error: 'Invalid phone or password' });
  const token = 'cust_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  await execute('UPDATE customers SET token = $1 WHERE phone = $2', [token, phone]);
  res.json({ success: true, token, customer: { phone: customer.phone, name: customer.name } });
});

app.post('/api/customer/logout', customerAuth, (req, res) => {
  execute('UPDATE customers SET token = NULL WHERE phone = $1', [req.customer.phone]);
  res.json({ success: true });
});

app.get('/api/customer/session', async (req, res) => {
  const token = req.headers['x-customer-token'];
  if (!token) return res.json({ loggedIn: false });
  const customer = await queryOne('SELECT * FROM customers WHERE token = $1', [token]);
  if (!customer) return res.json({ loggedIn: false });
  res.json({ loggedIn: true, customer: { phone: customer.phone, name: customer.name } });
});

// --- Loyalty ---
async function ensureCustomer(phone, name) {
  const existing = await queryOne('SELECT * FROM customers WHERE phone = $1', [phone]);
  if (!existing) {
    await execute('INSERT INTO customers (phone, name, loyalty_points, discount_used) VALUES ($1, $2, 0, 0)', [phone, name || '']);
  }
}

async function getLoyaltyInfo(phone) {
  const result = await queryOne("SELECT COALESCE(SUM(loyalty_award), 0) as total FROM orders WHERE phone = $1 AND payment_status = 'verified'", [phone]);
  const totalScore = Number(result?.total) || 0;
  return {
    total_loyalty_score: totalScore,
    points_toward_next_discount: totalScore % 4,
    orders_until_discount: 3 - (totalScore % 4),
    discount_eligible: totalScore > 0 && totalScore % 4 === 3,
    prebook_eligible: totalScore >= 2
  };
}

app.get('/api/loyalty/check', async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'Phone number required' });
  await ensureCustomer(phone);
  const info = await getLoyaltyInfo(phone);
  const customer = await queryOne('SELECT name, loyalty_points, discount_used FROM customers WHERE phone = $1', [phone]);
  res.json({ ...info, name: customer?.name || '', discount_used: Number(customer?.discount_used) || 0 });
});

app.post('/api/prebook', async (req, res) => {
  const { customer_name, phone, instagram, address, city, state, pincode, product_id, urgency, whatsapp_optin } = req.body;
  if (!customer_name || !phone || !address || !pincode || !product_id) return res.status(400).json({ error: 'Missing required fields' });
  if (!/^[0-9]{10}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number (must be 10 digits)' });
  if (!/^[0-9]{6}$/.test(pincode)) return res.status(400).json({ error: 'Invalid pincode (must be 6 digits)' });
  const info = await getLoyaltyInfo(phone);
  if (!info.prebook_eligible) return res.status(403).json({ error: `Not eligible for pre-booking. You need ${Math.max(0, 2 - info.total_loyalty_score)} more purchase(s) to unlock pre-booking.`, loyalty: info });
  const product = await queryOne('SELECT * FROM products WHERE id = $1', [product_id]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  if (!product.scheduled_at || new Date(product.scheduled_at) <= new Date()) return res.status(400).json({ error: 'This product is already available for regular purchase.' });
  const unitPrice = (product.offer_price && product.offer_price > 0) ? product.offer_price : product.price;
  const category = product.category === 'jewelry' ? 'mellowluv' : 'thrift';
  const shipping = await getShippingForCategory(category);
  const prebookCharge = 50;
  const total = unitPrice + prebookCharge + shipping;
  const result = await execute(
    "INSERT INTO orders (customer_name, phone, instagram, address, city, state, pincode, urgency, aesthetics, extra_note, quantity, product_id, product_name, product_price, product_category, shipping_charge, total, payment_status, tracking_status, discount_applied, is_prebook, loyalty_award, whatsapp_optin) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '', '', 1, $9, $10, $11, $12, $13, $14, 'unpaid', 'unverified', 0, 1, 2, $15)",
    [customer_name, phone, instagram || '', address, city || '', state || '', pincode, urgency || '', product_id, product.name, product.price, category, shipping, Math.round(total), whatsapp_optin ? 1 : 0]
  );
  const payment = await buildPaymentDetails({ id: result.lastInsertRowid, total });
  const contactInsta = await getSetting('contact_instagram');
  res.json({
    success: true,
    ...payment,
    contact_instagram: contactInsta,
    is_prebook: true,
    loyalty: { points: info.total_loyalty_score, will_earn: 2, orders_until_discount: info.orders_until_discount, prebook_eligible: info.prebook_eligible }
  });
});

// --- Orders ---
app.post('/api/orders', async (req, res) => {
  const { customer_name, phone, instagram, address, city, state, pincode, urgency, aesthetics, extra_note, product_id, quantity, is_cart, cart_items, whatsapp_optin } = req.body;
  if (!customer_name || !phone || !address || !pincode) return res.status(400).json({ error: 'Missing required fields' });
  if (!/^[0-9]{10}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number (must be 10 digits)' });
  if (!/^[0-9]{6}$/.test(pincode)) return res.status(400).json({ error: 'Invalid pincode (must be 6 digits)' });
  await ensureCustomer(phone, customer_name);

  if (is_cart && cart_items && cart_items.length > 0) {
    let extraCharge = 0;
    let totalBeforeExtra = 0;
    let allItems = [];
    for (const item of cart_items) {
      const product = await queryOne('SELECT * FROM products WHERE id = $1', [item.id]);
      if (!product) return res.status(404).json({ error: `Product not found: ${item.id}` });
      if (product.stock < item.qty) return res.status(400).json({ error: `Not enough stock for ${product.name}` });
      if (product.scheduled_at && new Date(product.scheduled_at) > new Date()) return res.status(400).json({ error: `${product.name} is not available yet.` });
      const unitPrice = (product.offer_price && product.offer_price > 0) ? product.offer_price : product.price;
      const lineTotal = unitPrice * item.qty;
      totalBeforeExtra += lineTotal;
      const category = product.category === 'jewelry' ? 'mellowluv' : 'thrift';
      allItems.push({ product, qty: item.qty, unitPrice, lineTotal, category });
    }
    let shipping = 0;
    const allCats = [...new Set(allItems.map(i => i.product.category))];
    for (const cat of allCats) {
      const rate = await getShippingForCategory(cat === 'jewelry' ? 'mellowluv' : 'thrift');
      if (rate > shipping) shipping = rate;
    }

    if (urgency === 'urgent') extraCharge += 50;

    const loyaltyInfo = await getLoyaltyInfo(phone);
    let discountAmount = 0;
    let discountedItemIndex = -1;
    if (loyaltyInfo.discount_eligible) {
      let maxVal = 0;
      allItems.forEach((item, idx) => {
        const val = item.unitPrice * item.qty;
        if (val > maxVal) { maxVal = val; discountedItemIndex = idx; }
      });
      if (discountedItemIndex >= 0) {
        discountAmount = Math.round((allItems[discountedItemIndex].unitPrice * allItems[discountedItemIndex].qty) * 0.5);
      }
    }

    const grandTotal = totalBeforeExtra + shipping + extraCharge - discountAmount;

    for (const item of allItems) {
      const product = await queryOne('SELECT stock FROM products WHERE id = $1', [item.product.id]);
      if (!product || product.stock < item.qty) {
        return res.status(400).json({ error: `Not enough stock for ${item.product.name}` });
      }
    }

    const totalQty = allItems.reduce((s, i) => s + i.qty, 0);
    const itemNames = allItems.map(i => i.product.name).join(', ');
    const cats = [...new Set(allItems.map(i => i.product.category))];
    const mainCat = cats.length === 1 ? cats[0] : 'mixed';
    const category = mainCat === 'jewelry' ? 'mellowluv' : (mainCat === 'mixed' ? 'mixed' : 'thrift');
    const itemsJson = JSON.stringify(allItems.map(i => ({ id: i.product.id, name: i.product.name, qty: i.qty, price: i.unitPrice })));
    const cartNote = extra_note ? extra_note + ' | Items: ' + itemsJson : 'Items: ' + itemsJson;

    const result = await execute(
      "INSERT INTO orders (customer_name, phone, instagram, address, city, state, pincode, urgency, aesthetics, extra_note, quantity, product_id, product_name, product_price, product_category, shipping_charge, total, payment_status, tracking_status, discount_applied, whatsapp_optin) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, 'unpaid', 'unverified', $18, $19)",
      [customer_name, phone, instagram, address, city || '', state || '', pincode, urgency || '', aesthetics || '', cartNote, totalQty, allItems[0].product.id, 'Cart (' + allItems.length + ' items): ' + itemNames, allItems[0].product.price, category, shipping, Math.round(grandTotal), discountAmount > 0 ? 1 : 0, whatsapp_optin ? 1 : 0]
    );
    const firstOrderId = result.lastInsertRowid;

    const newCartOrder = await queryOne('SELECT * FROM orders WHERE id = $1', [firstOrderId]);
    if (newCartOrder) await notifyNewOrder(newCartOrder);

    const payment = await buildPaymentDetails({ id: firstOrderId, total: grandTotal });
    const contactInsta = await getSetting('contact_instagram');

    return res.json({
      success: true, ...payment, contact_instagram: contactInsta,
      is_cart: true, items: allItems.length, extra_charge: extraCharge, discount_applied: discountAmount > 0,
      loyalty: { points: loyaltyInfo.total_loyalty_score, will_earn: 1, orders_until_discount: loyaltyInfo.orders_until_discount, prebook_eligible: loyaltyInfo.prebook_eligible }
    });
  }

  if (!product_id) return res.status(400).json({ error: 'Missing product_id' });
  const qty = parseInt(quantity) || 1;
  if (qty < 1) return res.status(400).json({ error: 'Invalid quantity' });

  const product = await queryOne('SELECT * FROM products WHERE id = $1', [product_id]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  if (product.scheduled_at && new Date(product.scheduled_at) > new Date()) {
    return res.status(400).json({ error: 'This product is not available yet.' });
  }

  const productCheck = await queryOne('SELECT stock FROM products WHERE id = $1', [product_id]);
  if (!productCheck || productCheck.stock < qty) return res.status(400).json({ error: 'Not enough stock' });

  let extraCharge = 0;
  if (urgency === 'urgent') extraCharge += 50;

  const unitPrice = (product.offer_price && product.offer_price > 0) ? product.offer_price : product.price;
  const category = product.category === 'jewelry' ? 'mellowluv' : 'thrift';
  const shipping = await getShippingForCategory(category);
  let total = (unitPrice * qty) + shipping + extraCharge;

  const loyaltyInfo = await getLoyaltyInfo(phone);
  let discountApplied = 0;
  if (loyaltyInfo.discount_eligible) {
    const discountHalf = Math.round((unitPrice * qty) * 0.5);
    total -= discountHalf;
    discountApplied = 1;
  }

  const result = await execute(
    "INSERT INTO orders (customer_name, phone, instagram, address, city, state, pincode, urgency, aesthetics, extra_note, quantity, product_id, product_name, product_price, product_category, shipping_charge, total, payment_status, tracking_status, discount_applied, whatsapp_optin) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'unpaid', 'unverified', $18, $19)",
    [customer_name, phone, instagram, address, city || '', state || '', pincode, urgency || '', aesthetics || '', extra_note || '', qty, product_id, product.name, product.price, category, shipping, Math.round(total), discountApplied, whatsapp_optin ? 1 : 0]
  );

  const newOrder = await queryOne('SELECT * FROM orders WHERE id = $1', [result.lastInsertRowid]);
  if (newOrder) await notifyNewOrder(newOrder);

  const payment = await buildPaymentDetails({ id: result.lastInsertRowid, total });
  const contactInsta = await getSetting('contact_instagram');

  res.json({
    success: true,
    ...payment,
    contact_instagram: contactInsta,
    extra_charge: extraCharge,
    discount_applied: discountApplied === 1,
    loyalty: { points: loyaltyInfo.total_loyalty_score, will_earn: 1, orders_until_discount: loyaltyInfo.orders_until_discount, prebook_eligible: loyaltyInfo.prebook_eligible }
  });
});

app.get('/api/orders/by-phone', async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'Phone number is required' });
  const orders = await query('SELECT * FROM orders WHERE phone = $1 ORDER BY created_at DESC', [phone]);
  res.json(orders);
});

app.get('/api/orders/track', async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: 'Phone number is required' });
  const orders = await query('SELECT id, customer_name, product_name, quantity, total, status, payment_status, tracking_status, tracking_id, product_category, created_at FROM orders WHERE phone = $1 ORDER BY created_at DESC', [phone]);
  if (orders.length === 0) return res.status(404).json({ error: 'No orders found for this phone number.' });
  res.json(orders);
});

app.get('/api/orders/:id/payment', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid order ID' });
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.set('Cache-Control', 'no-store');
  const payment = await buildPaymentDetails(order);
  const contactInsta = await getSetting('contact_instagram');
  res.json({
    success: true,
    ...payment,
    payment_status: order.payment_status,
    contact_instagram: contactInsta
  });
});

app.get('/api/orders/:id', async (req, res) => {
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});

app.put('/api/orders/:id/pay', async (req, res) => {
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payment_status !== 'unpaid') return res.status(400).json({ error: 'Payment already marked' });
  await execute("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [req.params.id]);
  const topic = await getSetting('ntfy_topic');
  if (topic) {
    try {
      const body = '💰 A customer has marked payment. Please verify it.';
      const req2 = https.request('https://ntfy.sh/' + encodeURIComponent(topic), { method: 'POST', headers: { 'Content-Type': 'text/plain' } });
      req2.write(body);
      req2.end();
    } catch (e) { console.error('ntfy mark payment error:', e); }
  }
  res.json({ success: true });
});

app.post('/api/orders/:id/upload-proof', async (req, res) => {
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payment_status !== 'unpaid') return res.status(400).json({ error: 'Payment already submitted' });
  const { screenshot } = req.body;
  if (!screenshot) return res.status(400).json({ error: 'No screenshot provided' });
  const matches = screenshot.match(/^data:image\/(\w+);base64,(.+)$/);
  if (!matches) return res.status(400).json({ error: 'Invalid image format' });
  const buffer = Buffer.from(matches[2], 'base64');
  const result = await cloudinary.uploadBuffer(buffer, 'payment_proofs');
  const items = parseOrderItems(order);
  for (const item of items) {
    const dec = await execute('UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1', [item.qty, item.id]);
    if (dec.changes === 0) {
      for (const restored of items) {
        if (restored.id === item.id) break;
        await execute('UPDATE products SET stock = stock + $1 WHERE id = $2', [restored.qty, restored.id]);
      }
      return res.status(400).json({ error: 'Not enough stock' });
    }
  }
  await execute("UPDATE orders SET payment_screenshot = $1, payment_status = 'paid', screenshot_uploaded_at = NOW() WHERE id = $2", [result.url, req.params.id]);
  const topic = await getSetting('ntfy_topic');
  if (topic) {
    try {
      const body = '📸 A customer has uploaded a payment screenshot. Please verify it.';
      const req2 = https.request('https://ntfy.sh/' + encodeURIComponent(topic), { method: 'POST', headers: { 'Content-Type': 'text/plain' } });
      req2.write(body);
      req2.end();
    } catch (e) { console.error('ntfy upload proof error:', e); }
  }
  res.json({ success: true });
});

app.post('/api/orders/:id/reject-proof', adminAuth, async (req, res) => {
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.payment_screenshot) {
    try { const m = order.payment_screenshot.match(/\/upload\/(?:v\d+\/)?(.+)\.\w+$/); if (m) await cloudinary.deleteImage(m[1]); } catch (e) { console.error('Cloudinary delete error:', e); }
  }
  const items = parseOrderItems(order);
  for (const item of items) {
    await execute('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.qty, item.id]);
  }
  await execute("UPDATE orders SET payment_screenshot = '', screenshot_uploaded_at = NULL, payment_status = 'unpaid' WHERE id = $1", [req.params.id]);
  res.json({ success: true, message: 'Screenshot rejected, order reverted to unpaid' });
});

// --- Admin ---
app.all('/api/admin/reset-credentials', async (req, res) => {
  const master_key = req.body?.master_key || req.query?.key || '';
  if (master_key !== 'mellowluv_reset_2026') return res.status(403).json({ error: 'Invalid key' });
  await execute("DELETE FROM settings WHERE key IN ('admin_username', 'admin_password')");
  res.json({ success: true, message: 'Credentials reset to admin/admin123' });
});

app.post('/api/admin/login', async (req, res) => {
  const { username, password } = req.body;
  const attempts = loginAttempts.get(username) || { count: 0, lockedUntil: 0 };
  if (Date.now() < attempts.lockedUntil) {
    const mins = Math.ceil((attempts.lockedUntil - Date.now()) / 60000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${mins} minute(s).` });
  }
  const adminUser = await getSetting('admin_username');
  const adminPass = await getSetting('admin_password');
  if (username === adminUser && password === adminPass) {
    loginAttempts.delete(username);
    const token = crypto.randomBytes(32).toString('hex');
    await execute('INSERT INTO admin_sessions (token, username) VALUES ($1, $2)', [token, username]);
    return res.json({ success: true, token });
  }
  attempts.count += 1;
  if (attempts.count >= MAX_LOGIN_ATTEMPTS) {
    attempts.lockedUntil = Date.now() + LOGIN_LOCKOUT_MINUTES * 60 * 1000;
    attempts.count = 0;
  }
  loginAttempts.set(username, attempts);
  res.status(401).json({ error: 'Invalid credentials' });
});

app.get('/api/admin/dashboard', adminAuth, async (req, res) => {
  const totalOrders = await queryOne("SELECT COUNT(*) as count FROM orders");
  const totalRevenue = await queryOne("SELECT COALESCE(SUM(total - shipping_charge), 0) as total FROM orders WHERE payment_status = 'verified'");
  const totalShipping = await queryOne("SELECT COALESCE(SUM(shipping_charge), 0) as total FROM orders WHERE payment_status = 'verified'");
  const paidOrders = await queryOne("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'paid' OR payment_status = 'verified'");
  const unpaidOrders = await queryOne("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'unpaid'");
  const orders = await query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 5");
  const mostSold = await query("SELECT product_name, SUM(quantity) as total_qty FROM orders WHERE payment_status = 'verified' GROUP BY product_name ORDER BY total_qty DESC LIMIT 5");
  const revenueData = await query("SELECT TO_CHAR(created_at, 'DD-MM') as date, SUM(total - shipping_charge) as revenue FROM orders WHERE payment_status = 'verified' GROUP BY TO_CHAR(created_at, 'DD-MM') ORDER BY MIN(created_at) ASC LIMIT 30");
  const upcomingProducts = await query("SELECT * FROM products WHERE scheduled_at IS NOT NULL AND scheduled_at > NOW() ORDER BY scheduled_at ASC LIMIT 10");
  res.json({
    stats: {
      totalOrders: totalOrders?.count || 0, netRevenue: totalRevenue?.total || 0, totalShipping: totalShipping?.total || 0,
      paidOrders: paidOrders?.count || 0, unpaidOrders: unpaidOrders?.count || 0,
      urgentOrders: (await queryOne("SELECT COUNT(*) as count FROM orders WHERE urgency = 'urgent'"))?.count || 0,
      profit: totalRevenue?.total || 0, totalProducts: (await queryOne("SELECT COUNT(*) as count FROM products"))?.count || 0
    },
    recent_orders: orders, most_sold: mostSold, revenue_chart: revenueData, upcoming_products: upcomingProducts
  });
});

app.get('/api/admin/stats', adminAuth, async (req, res) => {
  const totalOrders = await queryOne("SELECT COUNT(*) as count FROM orders");
  const totalRevenue = await queryOne("SELECT COALESCE(SUM(total - shipping_charge), 0) as total FROM orders WHERE payment_status = 'verified'");
  const totalShipping = await queryOne("SELECT COALESCE(SUM(shipping_charge), 0) as total FROM orders WHERE payment_status = 'verified'");
  const paidOrders = await queryOne("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'paid' OR payment_status = 'verified'");
  const unpaidOrders = await queryOne("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'unpaid'");
  const urgentOrders = await queryOne("SELECT COUNT(*) as count FROM orders WHERE urgency = 'urgent'");
  const totalProducts = await queryOne("SELECT COUNT(*) as count FROM products");
  res.json({
    totalOrders: totalOrders?.count || 0, netRevenue: totalRevenue?.total || 0,
    totalShipping: totalShipping?.total || 0, paidOrders: paidOrders?.count || 0,
    unpaidOrders: unpaidOrders?.count || 0, urgentOrders: urgentOrders?.count || 0,
    profit: totalRevenue?.total || 0, totalProducts: totalProducts?.count || 0
  });
});

app.get('/api/admin/stats/daily-revenue', adminAuth, async (req, res) => {
  const revenueData = await query("SELECT TO_CHAR(created_at, 'YYYY-MM-DD') as day, SUM(total) as revenue FROM orders WHERE payment_status = 'verified' AND created_at >= NOW() - INTERVAL '7 days' GROUP BY TO_CHAR(created_at, 'YYYY-MM-DD') ORDER BY MIN(created_at) ASC");
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const day = d.toISOString().slice(0, 10);
    const found = revenueData.find(r => r.day === day);
    days.push({ day, revenue: found ? found.revenue : 0 });
  }
  res.json(days);
});

app.get('/api/admin/stats/most-sold', adminAuth, async (req, res) => {
  const mostSold = await query("SELECT product_name, COUNT(*) as times_sold, SUM(quantity) as total_qty FROM orders WHERE payment_status = 'verified' GROUP BY product_name ORDER BY total_qty DESC LIMIT 5");
  res.json(mostSold);
});

app.get('/api/admin/orders', adminAuth, async (req, res) => {
  try { await execute("DELETE FROM orders WHERE dispatched_at IS NOT NULL AND dispatched_at < NOW() - INTERVAL '28 days'"); } catch (e) { console.error('Cleanup error:', e); }
  let sql = 'SELECT * FROM orders WHERE 1=1';
  const params = [];
  let pIdx = 1;
  if (req.query.status) { sql += ` AND status = $${pIdx++}`; params.push(req.query.status); }
  if (req.query.payment_status) { sql += ` AND payment_status = $${pIdx++}`; params.push(req.query.payment_status); }
  if (req.query.dispatch_status === 'new') { sql += " AND (tracking_status IS NULL OR tracking_status != 'dispatched')"; }
  if (req.query.dispatch_status === 'previous') { sql += " AND tracking_status = 'dispatched'"; }
  if (req.query.phone) { sql += ` AND phone = $${pIdx++}`; params.push(req.query.phone); }
  if (req.query.search && typeof req.query.search === 'string' && req.query.search.trim()) {
    const term = req.query.search.trim();
    const s = '%' + term + '%';
    const clauses = [];
    for (const col of ['customer_name', 'phone', 'product_name', 'instagram', 'pincode', 'city', 'tracking_id']) {
      clauses.push(`${col} ILIKE $${pIdx}`);
      params.push(s);
      pIdx += 1;
    }
    const idPart = term.replace(/^#/, '');
    if (/^\d+$/.test(idPart)) {
      clauses.push(`id = $${pIdx}`);
      params.push(parseInt(idPart, 10));
      pIdx += 1;
    }
    sql += ` AND (${clauses.join(' OR ')})`;
  }
  if (req.query.category) { sql += ` AND (LOWER(product_category) = LOWER($${pIdx++}) OR product_category = 'mixed')`; params.push(req.query.category); }
  sql += ' ORDER BY created_at DESC';
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
  const offset = (page - 1) * limit;
  const total = (await queryOne(`SELECT COUNT(*) as count FROM (${sql}) sub`, params))?.count || 0;
  const rows = await query(sql + ` LIMIT $${pIdx++} OFFSET $${pIdx}`, [...params, limit, offset]);
  res.json({ orders: rows, total, page, pages: Math.ceil(total / limit) });
});

app.post('/api/admin/orders/manual', adminAuth, async (req, res) => {
  const { customer_name, phone, address, city, state, pincode, urgency, quantity, product_name, aesthetics, extra_note, total, shipping_charge, payment_status, category } = req.body;
  if (!customer_name || !customer_name.trim()) return res.status(400).json({ error: 'Customer name is required' });
  if (!product_name || !product_name.trim()) return res.status(400).json({ error: 'Item name is required' });
  const parsedTotal = parseFloat(total);
  if (isNaN(parsedTotal)) return res.status(400).json({ error: 'Valid total amount is required' });
  const qty = parseInt(quantity) || 1;
  const shipping = parseFloat(shipping_charge) || 0;
  const cat = category === 'jewelry' ? 'mellowluv' : (category === 'thrift' ? 'thrift' : 'mixed');
  const payStatus = payment_status === 'verified' ? 'verified' : 'unpaid';
  const result = await execute(
    "INSERT INTO orders (customer_name, phone, instagram, address, city, state, pincode, urgency, aesthetics, extra_note, quantity, product_id, product_name, product_price, product_category, shipping_charge, total, payment_status, tracking_status, discount_applied, whatsapp_optin) VALUES ($1, $2, '', $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, 0, $12, $13, $14, $15, 'unverified', 0, 0)",
    [customer_name.trim(), phone || '', address || '', city || '', state || '', pincode || '', urgency || '', aesthetics || '', extra_note || '', qty, product_name.trim(), cat, shipping, Math.round(parsedTotal), payStatus]
  );
  res.json({ success: true, order_id: result.lastInsertRowid });
});

app.get('/api/admin/verify', adminAuth, async (req, res) => {
  const pending = await query("SELECT * FROM orders WHERE payment_status = 'paid' AND payment_screenshot != '' ORDER BY created_at DESC");
  const verified = await query("SELECT * FROM orders WHERE payment_status = 'verified' ORDER BY created_at DESC");
  res.json({ pending, verified });
});

app.put('/api/admin/orders/:id', adminAuth, async (req, res) => {
  const { status, payment_status, quantity } = req.body;
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const updates = [];
  const params = [];
  let pIdx = 1;
  if (status) { updates.push(`status = $${pIdx++}`); params.push(status); }
  if (payment_status) { updates.push(`payment_status = $${pIdx++}`); params.push(payment_status); }
  if (quantity !== undefined && quantity !== null && quantity !== '') {
    const qty = parseInt(quantity, 10);
    if (!Number.isFinite(qty) || qty < 1 || qty > 10000) {
      return res.status(400).json({ error: 'Quantity must be between 1 and 10000' });
    }
    updates.push(`quantity = $${pIdx++}`);
    params.push(qty);
    // Deliberately leave `total` untouched: the stored row does not retain
    // offer prices, urgency fees or loyalty discounts, so recomputing money
    // here could charge the customer the wrong amount.
  }
  if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' });
  params.push(req.params.id);
  await execute(`UPDATE orders SET ${updates.join(', ')} WHERE id = $${pIdx}`, params);
  res.json({ success: true });
});

app.put('/api/admin/orders/:id/verify', adminAuth, async (req, res) => {
  const { payment_status, unverify } = req.body;
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (unverify) {
    if (order.payment_status !== 'verified') return res.status(400).json({ error: 'Order is not verified' });
    if (order.payment_screenshot) {
      try { const m = order.payment_screenshot.match(/\/upload\/(?:v\d+\/)?(.+)\.\w+$/); if (m) await cloudinary.deleteImage(m[1]); } catch (e) { console.error('Cloudinary delete error:', e); }
    }
    await execute('DELETE FROM orders WHERE id = $1', [req.params.id]);
    return res.json({ success: true, message: 'Order deleted' });
  }
  if (payment_status === 'verified') {
    if (order.payment_status === 'verified') return res.status(400).json({ error: 'Order already verified' });
    await execute("UPDATE orders SET payment_status = 'verified', tracking_status = 'verified', status = 'confirmed' WHERE id = $1", [req.params.id]);
    await ensureCustomer(order.phone);
    await execute('UPDATE customers SET loyalty_points = loyalty_points + 1 WHERE phone = $1', [order.phone]);
    if (order.payment_screenshot) {
      try { const m = order.payment_screenshot.match(/\/upload\/(?:v\d+\/)?(.+)\.\w+$/); if (m) await cloudinary.deleteImage(m[1]); } catch (e) { console.error('Cloudinary delete error:', e); }
    }
  } else {
    await execute('UPDATE orders SET payment_status = $1 WHERE id = $2', [payment_status, req.params.id]);
  }
  res.json({ success: true });
});

app.post('/api/admin/orders/bulk-verify', adminAuth, async (req, res) => {
  const { ids } = req.body;
  if (!ids || !Array.isArray(ids)) return res.status(400).json({ error: 'ids array required' });
  let verifiedCount = 0;
  for (const id of ids) {
    const order = await queryOne('SELECT * FROM orders WHERE id = $1', [id]);
    if (order && order.payment_status !== 'verified') {
      await execute("UPDATE orders SET payment_status = 'verified', tracking_status = 'verified', status = 'confirmed' WHERE id = $1", [id]);
      await ensureCustomer(order.phone);
      await execute('UPDATE customers SET loyalty_points = loyalty_points + 1 WHERE phone = $1', [order.phone]);
      if (order.payment_screenshot) {
        try { const m = order.payment_screenshot.match(/\/upload\/(?:v\d+\/)?(.+)\.\w+$/); if (m) await cloudinary.deleteImage(m[1]); } catch (e) { console.error('Cloudinary delete error:', e); }
      }
      verifiedCount++;
    }
  }
  res.json({ success: true, verified: verifiedCount });
});

app.get('/api/admin/loyalty', adminAuth, async (req, res) => {
  const { phone } = req.query;
  if (!phone) {
    const allCustomers = await query('SELECT phone, name, loyalty_points, discount_used FROM customers ORDER BY loyalty_points DESC');
    return res.json(allCustomers.map(c => ({ ...c, loyalty_points: Number(c.loyalty_points) || 0, discount_used: Number(c.discount_used) || 0 })));
  }
  const customer = await queryOne('SELECT * FROM customers WHERE phone = $1', [phone]);
  if (!customer) return res.status(404).json({ error: 'No customer found with this phone' });
  const info = await getLoyaltyInfo(phone);
  res.json({ ...customer, ...info, loyalty_points: Number(customer.loyalty_points) || 0, discount_used: Number(customer.discount_used) || 0 });
});

app.put('/api/admin/orders/:id/tracking', adminAuth, async (req, res) => {
  const { tracking_status, tracking_id } = req.body;
  const order = await queryOne('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (tracking_status === 'dispatched' && !tracking_id) return res.status(400).json({ error: 'Tracking ID is required for dispatched status' });
  if (tracking_status === 'dispatched') {
    await execute('UPDATE orders SET tracking_status = $1, tracking_id = $2, dispatched_at = NOW() WHERE id = $3', [tracking_status, tracking_id, req.params.id]);
  } else {
    await execute('UPDATE orders SET tracking_status = $1, tracking_id = $2 WHERE id = $3', [tracking_status, tracking_id || null, req.params.id]);
  }
  res.json({ success: true });
});

app.delete('/api/admin/orders/:id', adminAuth, async (req, res) => {
  await execute('DELETE FROM orders WHERE id = $1', [req.params.id]);
  res.json({ success: true });
});

app.post('/api/admin/orders/batch-delete', adminAuth, async (req, res) => {
  const ids = req.body.ids;
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'No IDs provided' });
  await execute('DELETE FROM orders WHERE id = ANY($1::int[])', [ids]);
  res.json({ success: true, deleted: ids.length });
});

app.get('/api/admin/products', adminAuth, async (req, res) => {
  res.json(await query('SELECT * FROM products ORDER BY created_at DESC'));
});

app.get('/api/admin/products/:id', adminAuth, async (req, res) => {
  const product = await queryOne('SELECT * FROM products WHERE id = $1', [req.params.id]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  res.json(product);
});

app.post('/api/admin/products', adminAuth, upload.fields([{ name: 'image', maxCount: 1 }, { name: 'images', maxCount: 5 }, { name: 'videos', maxCount: 2 }]), async (req, res) => {
  const { name, description, price, offer_price, offer_note, category, stock, scheduled_at } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Product name is required' });
  const parsedPrice = parseFloat(price);
  if (isNaN(parsedPrice) || parsedPrice < 0) return res.status(400).json({ error: 'Valid non-negative price is required' });
  const parsedStock = parseInt(stock);
  if (isNaN(parsedStock) || parsedStock < 0) return res.status(400).json({ error: 'Valid non-negative stock is required' });
  let image = null;
  if (req.files?.image?.[0] && req.files.image[0].mimetype.startsWith('image/')) {
    const result = await cloudinary.uploadBuffer(req.files.image[0].buffer, 'mellowluv', 'image');
    image = result.url;
  }
  let imagesArr = [];
  if (req.files?.images) {
    for (const f of req.files.images) {
      if (!f.mimetype.startsWith('image/')) continue;
      const result = await cloudinary.uploadBuffer(f.buffer, 'mellowluv', 'image');
      imagesArr.push(result.url);
    }
  }
  let videosArr = [];
  if (req.files?.videos) {
    for (const f of req.files.videos) {
      if (!f.mimetype.startsWith('video/')) continue;
      const result = await cloudinary.uploadBuffer(f.buffer, 'mellowluv', 'video');
      videosArr.push(result.url);
    }
  }
  const imagesJson = JSON.stringify(imagesArr);
  const videosJson = JSON.stringify(videosArr);
  const result = await execute(
    'INSERT INTO products (name, description, price, offer_price, offer_note, category, stock, image, images, videos, scheduled_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
    [name.trim(), description || '', parsedPrice, offer_price || null, offer_note || '', category, parsedStock, image, imagesJson, videosJson, scheduled_at || null]
  );
  res.json({ success: true, product: await queryOne('SELECT * FROM products WHERE id = $1', [result.lastInsertRowid]) });
});

app.put('/api/admin/products/:id', adminAuth, upload.fields([{ name: 'image', maxCount: 1 }, { name: 'images', maxCount: 5 }, { name: 'videos', maxCount: 2 }]), async (req, res) => {
  const { name, description, price, offer_price, offer_note, category, stock, scheduled_at, existing_images, existing_videos } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Product name is required' });
  const parsedPrice = parseFloat(price);
  if (isNaN(parsedPrice) || parsedPrice < 0) return res.status(400).json({ error: 'Valid non-negative price is required' });
  const parsedStock = parseInt(stock);
  if (isNaN(parsedStock) || parsedStock < 0) return res.status(400).json({ error: 'Valid non-negative stock is required' });
  const product = await queryOne('SELECT * FROM products WHERE id = $1', [req.params.id]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  let image = product.image;
  if (req.files?.image?.[0] && req.files.image[0].mimetype.startsWith('image/')) {
    const result = await cloudinary.uploadBuffer(req.files.image[0].buffer, 'mellowluv', 'image');
    image = result.url;
  }
  let imagesArr = [];
  if (existing_images) {
    try { imagesArr = JSON.parse(existing_images); } catch (e) { console.error('Parse existing_images error:', e); }
  }
  if (req.files?.images) {
    for (const f of req.files.images) {
      if (!f.mimetype.startsWith('image/')) continue;
      const result = await cloudinary.uploadBuffer(f.buffer, 'mellowluv', 'image');
      imagesArr.push(result.url);
    }
  }
  let videosArr = [];
  if (existing_videos) {
    try { videosArr = JSON.parse(existing_videos); } catch (e) { console.error('Parse existing_videos error:', e); }
  }
  if (req.files?.videos) {
    for (const f of req.files.videos) {
      if (!f.mimetype.startsWith('video/')) continue;
      const result = await cloudinary.uploadBuffer(f.buffer, 'mellowluv', 'video');
      videosArr.push(result.url);
    }
  }
  const imagesJson = JSON.stringify(imagesArr);
  const videosJson = JSON.stringify(videosArr);
  await execute(
    'UPDATE products SET name=$1, description=$2, price=$3, offer_price=$4, offer_note=$5, category=$6, stock=$7, image=$8, images=$9, videos=$10, scheduled_at=$11 WHERE id=$12',
    [name.trim(), description || '', parsedPrice, offer_price || null, offer_note || '', category, parsedStock, image, imagesJson, videosJson, scheduled_at || null, req.params.id]
  );
  res.json({ success: true, product: await queryOne('SELECT * FROM products WHERE id = $1', [req.params.id]) });
});

app.delete('/api/admin/products/:id', adminAuth, async (req, res) => {
  const product = await queryOne('SELECT * FROM products WHERE id = $1', [req.params.id]);
  if (product) {
    const allUrls = [];
    if (product.image) allUrls.push(product.image);
    try { const imgs = JSON.parse(product.images || '[]'); if (Array.isArray(imgs)) allUrls.push(...imgs); } catch (e) { console.error('Parse imgs error:', e); }
    try { const vids = JSON.parse(product.videos || '[]'); if (Array.isArray(vids)) allUrls.push(...vids); } catch (e) { console.error('Parse vids error:', e); }
    for (const url of allUrls) {
      try { const m = url.match(/\/upload\/(?:v\d+\/)?(.+)\.\w+$/); if (m) await cloudinary.deleteImage(m[1]); } catch (e) { console.error('Cloudinary delete url error:', e); }
    }
  }
  await execute('DELETE FROM products WHERE id = $1', [req.params.id]);
  res.json({ success: true });
});

app.get('/api/admin/settings', adminAuth, async (req, res) => {
  const rows = await query('SELECT * FROM settings');
  const settings = {};
  for (const r of rows) settings[r.key] = r.value;
  res.json(settings);
});

app.put('/api/admin/settings', adminAuth, async (req, res) => {
  const allowed = ['upi_id', 'upi_name', 'shipping_charge', 'shipping_charge_thrift', 'shipping_charge_jewelry', 'admin_username', 'admin_password', 'contact_phone', 'contact_instagram', 'ntfy_topic'];
  for (const [key, value] of Object.entries(req.body)) {
    if (allowed.includes(key)) {
      if (value === '' || value === null || value === undefined) {
        await execute('DELETE FROM settings WHERE key = $1', [key]);
      } else {
        await execute('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', [key, value]);
      }
    }
  }
  res.json({ success: true });
});

// --- Products ---
app.get('/api/products', async (req, res) => {
  const { category, sort } = req.query;
  let sql = 'SELECT * FROM products';
  const params = [];
  const conditions = [];
  let pIdx = 1;
  if (category) { conditions.push(`category = $${pIdx++}`); params.push(category); }
  if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
  if (sort === 'price_asc') sql += ' ORDER BY price ASC';
  else if (sort === 'price_desc') sql += ' ORDER BY price DESC';
  else if (sort === 'newest') sql += ' ORDER BY created_at DESC';
  else sql += ' ORDER BY created_at DESC';
  const products = await query(sql, params);
  res.json(products.map(p => ({ ...p, is_live: !(p.scheduled_at && new Date(p.scheduled_at) > new Date()) })));
});

app.get('/api/products/upcoming', async (req, res) => {
  res.json(await query("SELECT * FROM products WHERE scheduled_at IS NOT NULL AND scheduled_at > NOW() ORDER BY scheduled_at ASC LIMIT 10"));
});

app.get('/api/products/:id', async (req, res) => {
  const product = await queryOne('SELECT * FROM products WHERE id = $1', [req.params.id]);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  const isScheduled = product.scheduled_at && new Date(product.scheduled_at) > new Date();
  res.json({ ...product, is_live: !isScheduled });
});

app.get('/api/public/shipping', async (req, res) => {
  const thrift = parseFloat(await getSetting('shipping_charge_thrift')) || 50;
  const jewelry = parseFloat(await getSetting('shipping_charge_jewelry')) || 70;
  res.json({ shipping_charge_thrift: thrift, shipping_charge_jewelry: jewelry });
});

// --- Batches ---
app.get('/api/admin/batches', adminAuth, async (req, res) => {
  try {
    await ensureBatchSchema();
    const batches = await query('SELECT b.*, (SELECT COUNT(*) FROM orders o WHERE o.batch_id = b.id) as order_count FROM batches b ORDER BY b.created_at DESC');
    res.json(batches);
  } catch (e) {
    console.error('Load batches error:', e.message);
    res.status(500).json({ error: 'Could not load batches', detail: e.message });
  }
});

app.post('/api/admin/batches', adminAuth, async (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Batch name is required' });
  const result = await execute('INSERT INTO batches (name) VALUES ($1)', [name.trim()]);
  const batch = await queryOne('SELECT * FROM batches WHERE id = $1', [result.lastInsertRowid]);
  res.json(batch);
});

app.put('/api/admin/batches/:id', adminAuth, async (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Batch name is required' });
  await execute('UPDATE batches SET name = $1 WHERE id = $2', [name.trim(), req.params.id]);
  res.json({ success: true });
});

app.delete('/api/admin/batches/:id', adminAuth, async (req, res) => {
  await execute('UPDATE orders SET batch_id = NULL WHERE batch_id = $1', [req.params.id]);
  await execute('DELETE FROM batches WHERE id = $1', [req.params.id]);
  res.json({ success: true });
});

app.get('/api/admin/batches/:id/orders', adminAuth, async (req, res) => {
  const { page = 1, limit = 20 } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const orders = await query('SELECT * FROM orders WHERE batch_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3', [req.params.id, parseInt(limit), offset]);
  const total = await queryOne('SELECT COUNT(*) as count FROM orders WHERE batch_id = $1', [req.params.id]);
  res.json({ orders, total: parseInt(total.count), page: parseInt(page), pages: Math.ceil(parseInt(total.count) / parseInt(limit)) });
});

app.post('/api/admin/batches/:id/orders', adminAuth, async (req, res) => {
  const { order_ids } = req.body;
  if (!order_ids || !Array.isArray(order_ids) || order_ids.length === 0) return res.status(400).json({ error: 'order_ids array is required' });
  for (const oid of order_ids) {
    await execute('UPDATE orders SET batch_id = $1 WHERE id = $2 AND (batch_id IS NULL OR batch_id != $1)', [req.params.id, oid]);
  }
  res.json({ success: true });
});

app.delete('/api/admin/batches/:id/orders', adminAuth, async (req, res) => {
  const { order_ids } = req.body;
  if (!order_ids || !Array.isArray(order_ids) || order_ids.length === 0) return res.status(400).json({ error: 'order_ids array is required' });
  for (const oid of order_ids) {
    await execute('UPDATE orders SET batch_id = NULL WHERE id = $1 AND batch_id = $2', [oid, req.params.id]);
  }
  res.json({ success: true });
});

// --- Error handler ---
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err?.message || err);
  res.status(500).json({ error: 'Internal server error' });
});

// --- Start ---
// Warm up migrations at boot. On serverless the middleware above awaits the
// same promise on the first API request, so it always finishes before use.
ensureMigrations().catch(e => console.error('Migration failed:', e.message || e));

async function start() {
  app.listen(PORT, () => {
    console.log(`Mellowluv running at http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  start();
}

module.exports = app;
