import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import { db, hashPassword, verifyPassword } from './db.js';
import { createSession, destroySession, authenticateUser, requireAuth, requireRole } from './auth.js';
import { filterShopeeCatalog } from '../src/utils/shopeeFilter.js';
import { normalizeShopeeCookieHeader } from '../src/utils/shopeeCookie.js';
import { processBridgeShopeePayloads, scrapeShopeeLive } from './shopeeScraper.js';
import { importShopeeProductsBatch, publishDraftProductsBatch } from './shopeeImporter.js';
import { getChromeExtensionZipBuffer } from './extensionZip.js';
import { spawn } from 'child_process';
import { readFileSync, writeFileSync, statSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '..');
const SHOPEE_COOKIE_PATH = process.env.SHOPEE_COOKIE_FILE || join(PROJECT_ROOT, 'shopee_cookie.txt');
const SCRAPER_CONFIG_LOCAL_PATH = process.env.SCRAPER_CONFIG_FILE || join(PROJECT_ROOT, 'server', 'data', 'scraper_config.local.json');

// Shared AI & Scraper Configuration (Single Source of Truth)
const GEMINI_API_VERSION = 'v1';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_MAX_OUTPUT_TOKENS = Math.max(1024, Number(process.env.GEMINI_MAX_OUTPUT_TOKENS) || 4096);
const GEMINI_REQUEST_TIMEOUT_MS = 60 * 1000;
const PYTHON_BIN = process.env.PYTHON_BIN || 'python';
const SCRAPE_TIMEOUT_MS = 360 * 1000; // 6 phút cho Scraping API render JS & dự phòng retry

const SCRAPING_PROVIDERS = ['zenrows', 'zenrows_direct', 'scraperapi', 'crawlbase'];
const KEYED_SCRAPING_PROVIDERS = ['zenrows', 'scraperapi', 'crawlbase'];

function maskSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.length <= 10) return '********';
  return `${s.substring(0, 6)}...${s.slice(-4)}`;
}

function loadLocalScraperOverride() {
  if (!existsSync(SCRAPER_CONFIG_LOCAL_PATH)) {
    return { selectedProvider: null, keys: {}, updatedAt: null };
  }
  try {
    const raw = readFileSync(SCRAPER_CONFIG_LOCAL_PATH, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return {
      selectedProvider: parsed?.selectedProvider || null,
      keys: typeof parsed?.keys === 'object' && parsed.keys ? parsed.keys : {},
      updatedAt: parsed?.updatedAt || null
    };
  } catch {
    return { selectedProvider: null, keys: {}, updatedAt: null };
  }
}

function getEffectiveScraperConfig() {
  const local = loadLocalScraperOverride();
  const envSelected = String(process.env.SCRAPING_PROVIDER || 'auto').trim().toLowerCase();
  const selectedProvider = ['auto', ...SCRAPING_PROVIDERS].includes(local.selectedProvider)
    ? local.selectedProvider
    : (['auto', ...SCRAPING_PROVIDERS].includes(envSelected) ? envSelected : 'auto');

  const resolveKey = (prov, envKey, altEnvKey) => {
    const localVal = String(local.keys?.[prov] || '').trim();
    if (localVal) return { key: localVal, source: 'admin_runtime' };
    const envVal = String(process.env[envKey] || (altEnvKey ? process.env[altEnvKey] : '') || '').trim();
    if (envVal) return { key: envVal, source: 'env' };
    return { key: '', source: null };
  };

  const zenrowsResolved = resolveKey('zenrows', 'ZENROWS_API_KEY');
  const resolvedMap = {
    zenrows: zenrowsResolved,
    zenrows_direct: zenrowsResolved,
    scraperapi: resolveKey('scraperapi', 'SCRAPERAPI_KEY'),
    crawlbase: resolveKey('crawlbase', 'CRAWLBASE_TOKEN', 'CRAWLBASE_API_KEY')
  };

  let activeProvider = null;
  if (selectedProvider !== 'auto') {
    if (resolvedMap[selectedProvider]?.key) {
      activeProvider = selectedProvider;
    }
  } else {
    activeProvider = KEYED_SCRAPING_PROVIDERS.find(p => Boolean(resolvedMap[p]?.key)) || null;
  }

  return {
    configured: Boolean(activeProvider),
    selectedProvider,
    activeProvider,
    envVars: {
      SCRAPING_PROVIDER: selectedProvider,
      ...(resolvedMap.zenrows.key ? { ZENROWS_API_KEY: resolvedMap.zenrows.key } : {}),
      ...(resolvedMap.scraperapi.key ? { SCRAPERAPI_KEY: resolvedMap.scraperapi.key } : {}),
      ...(resolvedMap.crawlbase.key ? { CRAWLBASE_TOKEN: resolvedMap.crawlbase.key } : {})
    },
    publicMeta: {
      configured: Boolean(activeProvider),
      selectedProvider,
      activeProvider,
      updatedAt: local.updatedAt || null,
      providers: {
        zenrows: {
          configured: Boolean(resolvedMap.zenrows.key),
          keyMasked: maskSecretValue(resolvedMap.zenrows.key),
          source: resolvedMap.zenrows.source
        },
        zenrows_direct: {
          configured: Boolean(resolvedMap.zenrows.key),
          keyMasked: maskSecretValue(resolvedMap.zenrows.key),
          source: resolvedMap.zenrows.source
        },
        scraperapi: {
          configured: Boolean(resolvedMap.scraperapi.key),
          keyMasked: maskSecretValue(resolvedMap.scraperapi.key),
          source: resolvedMap.scraperapi.source
        },
        crawlbase: {
          configured: Boolean(resolvedMap.crawlbase.key),
          keyMasked: maskSecretValue(resolvedMap.crawlbase.key),
          source: resolvedMap.crawlbase.source
        }
      }
    }
  };
}

// Kiểm tra Gemini & Scraping API Key khi khởi động
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_CONFIGURED = !!GEMINI_API_KEY && GEMINI_API_KEY !== 'your_gemini_api_key_here';
if (GEMINI_CONFIGURED) {
  console.log(`✨ [Gemini] API Key đã cấu hình (${GEMINI_API_KEY.substring(0, 6)}...) · Model: ${GEMINI_MODEL}`);
} else {
  console.log('⚠️  [Gemini] Chưa cấu hình API Key — chatbot sẽ báo trạng thái chưa cấu hình hoặc dùng chế độ cục bộ khi người dùng chọn');
}

const startupScraperCfg = getEffectiveScraperConfig();
if (startupScraperCfg.configured) {
  const activeMeta = startupScraperCfg.publicMeta.providers[startupScraperCfg.activeProvider];
  console.log(`🛒 [Shopee Option B] Scraping API sẵn sàng: ${startupScraperCfg.activeProvider.toUpperCase()} (${activeMeta?.keyMasked})`);
} else {
  console.log('⚠️  [Shopee Option B] Chưa cấu hình Scraping API Key (ZENROWS_API_KEY / SCRAPERAPI_KEY / CRAWLBASE_TOKEN).');
}

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors({ origin: true, credentials: true }));
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});
const jsonBody2mb = express.json({ limit: '2mb' });
const jsonBody10mb = express.json({ limit: '10mb' });
app.use((req, res, next) => {
  if (req.path === '/api/shopee/bridge-submit') {
    return jsonBody10mb(req, res, next);
  }
  return jsonBody2mb(req, res, next);
});
app.use(authenticateUser);

// ============================================================================
// 1. AUTHENTICATION & USER MANAGEMENT ROUTES
// ============================================================================

// Register new customer account
app.post('/api/auth/register', async (req, res) => {
  const { email, password, name, phone, address, city } = req.body || {};

  if (!email || !password || !name) {
    return res.status(400).json({ error: 'Vui lòng điền đầy đủ Email, Mật khẩu và Họ tên.' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Định dạng email không hợp lệ.' });
  }

  const trimmedName = String(name).trim();
  if (trimmedName.length < 2) {
    return res.status(400).json({ error: 'Họ tên phải có ít nhất 2 ký tự.' });
  }

  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' });
  }

  const existingUser = db.findOne('users', u => u.email.toLowerCase() === normalizedEmail);
  if (existingUser) {
    return res.status(409).json({ error: 'Email này đã được đăng ký tài khoản.' });
  }

  const { hash, salt } = hashPassword(password);
  const newUser = db.insert('users', {
    id: `usr_${Date.now()}`,
    email: normalizedEmail,
    passwordHash: hash,
    salt,
    name: trimmedName,
    phone: phone?.trim() || '',
    address: address?.trim() || '',
    city: city?.trim() || 'Hà Nội',
    role: 'customer' // Customer role by default
  });

  db.logAudit(newUser.id, newUser.name, 'customer', 'REGISTER', newUser.id, `Khách hàng mới tạo tài khoản: ${newUser.email}`);
  await db.flushRemote();
  const session = createSession(newUser);
  res.status(201).json(session);
});

// Login
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Vui lòng nhập email và mật khẩu.' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const user = db.findOne('users', u => u.email.toLowerCase() === normalizedEmail);

  if (!user || !verifyPassword(password, user.salt, user.passwordHash)) {
    return res.status(401).json({ error: 'Email hoặc mật khẩu không chính xác.' });
  }

  db.logAudit(user.id, user.name, user.role, 'LOGIN', user.id, `Đăng nhập thành công vào hệ thống với vai trò ${user.role}`);
  const session = createSession(user);
  res.json(session);
});

// Get current logged-in user profile (always fetch latest role/profile fields from DB)
app.get('/api/auth/me', requireAuth, (req, res) => {
  const freshUser = db.findOne('users', u => u.id === req.user.id);
  if (!freshUser) {
    return res.json({ user: req.user });
  }
  res.json({
    user: {
      id: freshUser.id,
      email: freshUser.email,
      name: freshUser.name,
      phone: freshUser.phone || '',
      address: freshUser.address || '',
      city: freshUser.city || '',
      role: freshUser.role
    }
  });
});

// Logout
app.post('/api/auth/logout', (req, res) => {
  if (req.token) {
    destroySession(req.token);
  }
  res.json({ message: 'Đăng xuất thành công.' });
});

// Update own profile
app.put('/api/auth/profile', requireAuth, async (req, res) => {
  const { name, phone, address, city } = req.body || {};
  if (name && name.trim().length < 2) {
    return res.status(400).json({ error: 'Họ và tên phải có ít nhất 2 ký tự.' });
  }

  const updatedUser = db.update('users', u => u.id === req.user.id, u => ({
    ...u,
    name: name !== undefined ? name.trim() : u.name,
    phone: phone !== undefined ? String(phone).trim() : u.phone,
    address: address !== undefined ? String(address).trim() : u.address,
    city: city !== undefined ? String(city).trim() : u.city
  }));

  if (!updatedUser) {
    return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
  }

  db.logAudit(
    req.user.id,
    updatedUser.name,
    updatedUser.role,
    'USER_PROFILE_UPDATE',
    req.user.id,
    'Cập nhật thông tin tài khoản cá nhân.'
  );

  await db.flushRemote();

  res.json({
    user: {
      id: updatedUser.id,
      email: updatedUser.email,
      name: updatedUser.name,
      phone: updatedUser.phone || '',
      address: updatedUser.address || '',
      city: updatedUser.city || '',
      role: updatedUser.role
    }
  });
});

// Get all users (Admin only)
app.get('/api/users', requireRole(['admin']), (req, res) => {
  const allUsers = db.get('users') || [];
  const allOrders = db.get('orders') || [];

  const sanitizedUsers = allUsers.map(u => {
    const userOrders = allOrders.filter(o =>
      o.customerId === u.id ||
      (u.email && o.customer?.email?.toLowerCase() === u.email.toLowerCase()) ||
      (u.phone && o.customer?.phone === u.phone)
    );
    const completedOrders = userOrders.filter(o => o.orderStatus !== 'cancelled');
    const totalSpent = completedOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);

    return {
      id: u.id,
      email: u.email,
      name: u.name,
      phone: u.phone || '',
      address: u.address || '',
      city: u.city || '',
      role: u.role || 'customer',
      createdAt: u.createdAt || null,
      ordersCount: userOrders.length,
      totalSpent
    };
  });

  res.json(sanitizedUsers);
});

// Update user role (Admin only)
app.put('/api/users/:id/role', requireRole(['admin']), async (req, res) => {
  const { id } = req.params;
  const { role } = req.body || {};

  const targetUser = db.findOne('users', u => u.id === id);
  if (!targetUser) {
    return res.status(404).json({ error: 'Không tìm thấy người dùng trong hệ thống.' });
  }

  // Chống tự hạ quyền của chính mình
  if (req.user.id === targetUser.id) {
    return res.status(400).json({ error: 'Bạn không thể tự thay đổi vai trò của chính mình để tránh mất quyền quản trị.' });
  }

  const validRoles = ['admin', 'staff', 'customer'];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: 'Vai trò không hợp lệ (hỗ trợ: admin, staff, customer).' });
  }

  const roleLabels = {
    admin: 'Chủ Shop (Admin)',
    staff: 'Nhân Viên (Staff)',
    customer: 'Khách Hàng (Customer)'
  };

  const updatedUser = db.update('users', u => u.id === id, u => ({
    ...u,
    role
  }));

  db.logAudit(
    req.user.id,
    req.user.name,
    req.user.role,
    'USER_ROLE_UPDATE',
    id,
    `Đổi vai trò người dùng "${targetUser.name}" (${targetUser.email}) từ ${roleLabels[targetUser.role] || targetUser.role} sang ${roleLabels[role] || role}.`
  );

  await db.flushRemote();

  res.json({
    id: updatedUser.id,
    email: updatedUser.email,
    name: updatedUser.name,
    phone: updatedUser.phone || '',
    address: updatedUser.address || '',
    city: updatedUser.city || '',
    role: updatedUser.role,
    createdAt: updatedUser.createdAt || null
  });
});

// ============================================================================
// 2. PRODUCT MANAGEMENT ROUTES
// ============================================================================

// Get all products
app.get('/api/products', (req, res) => {
  const products = db.get('products');
  res.json(products);
});

// Create product (Admin only)
app.post('/api/products', requireRole(['admin']), async (req, res) => {
  const isDraft = req.body?.status === 'draft' || req.body?.isDraft === true;
  const newProduct = db.insert('products', {
    ...req.body,
    status: isDraft ? 'draft' : (req.body?.status || 'active'),
    isDraft,
    ...(isDraft ? {} : { publishedAt: req.body?.publishedAt || new Date().toISOString() })
  });
  db.logAudit(req.user.id, req.user.name, req.user.role, 'PRODUCT_CREATE', newProduct.id, `Thêm sản phẩm mới: ${newProduct.name}`);
  await db.flushRemote();
  res.status(201).json(newProduct);
});

// Publish draft products (e.g. scraped Shopee drafts) onto public storefront (Admin only)
app.post('/api/products/publish-drafts', requireRole(['admin']), async (req, res) => {
  const result = publishDraftProductsBatch(db, req.body || {});
  db.logAudit(
    req.user.id,
    req.user.name,
    req.user.role,
    'PRODUCTS_PUBLISH_BATCH',
    'batch',
    `Mở bán lên trang chủ ${result.publishedCount} sản phẩm bản nháp (tồn kho mặc định ${result.stockAssigned})`
  );
  await db.flushRemote();
  res.json(result);
});

// Update product (Admin only)
app.put('/api/products/:id', requireRole(['admin']), async (req, res) => {
  const { id } = req.params;
  const updated = db.update('products', p => p.id === id, (prev) => {
    const incoming = req.body || {};
    const prevWasDraft = prev.status === 'draft' || prev.isDraft === true;
    const nextIsDraft = incoming.status === 'draft' || incoming.isDraft === true
      ? true
      : (incoming.status === 'active' || incoming.isDraft === false ? false : prevWasDraft);
    const nowIso = new Date().toISOString();

    return {
      ...prev,
      ...incoming,
      status: nextIsDraft ? 'draft' : 'active',
      isDraft: nextIsDraft,
      publishedAt: (!nextIsDraft && (prevWasDraft || !prev.publishedAt))
        ? (incoming.publishedAt || nowIso)
        : (incoming.publishedAt ?? prev.publishedAt ?? null),
      updatedAt: nowIso,
      specs: {
        ...(prev.specs || {}),
        ...(incoming.specs || {}),
        ...(!nextIsDraft && prevWasDraft
          ? { 'Trạng thái kiểm duyệt': 'Đã duyệt — Đang mở bán trên trang chủ' }
          : nextIsDraft && !prevWasDraft
            ? { 'Trạng thái kiểm duyệt': 'Bản nháp - Tạm ẩn khỏi trang chủ' }
            : {})
      }
    };
  });
  if (!updated) {
    return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
  }
  db.logAudit(req.user.id, req.user.name, req.user.role, 'PRODUCT_UPDATE', id, `Chỉnh sửa sản phẩm: ${updated.name}`);
  await db.flushRemote();
  res.json(updated);
});

// Delete product (Admin only)
app.delete('/api/products/:id', requireRole(['admin']), async (req, res) => {
  const { id } = req.params;
  const target = db.findOne('products', p => p.id === id);
  const isDeleted = db.delete('products', p => p.id === id);
  if (!isDeleted) {
    return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
  }
  db.logAudit(req.user.id, req.user.name, req.user.role, 'PRODUCT_DELETE', id, `Xóa sản phẩm: ${target?.name || id}`);
  await db.flushRemote();
  res.json({ message: 'Đã xóa sản phẩm thành công.' });
});

// Add Review to Product
app.post('/api/products/:id/reviews', async (req, res) => {
  const { id } = req.params;
  const { rating, comment, author } = req.body;

  // Xác thực quyền đánh giá: Chỉ gắn nhãn "Đã mua hàng" (verified: true) nếu khách hàng đã đăng nhập
  // và có đơn hàng thành công (status: delivered) chứa sản phẩm này trong lịch sử mua hàng.
  let isVerifiedBuyer = false;
  if (req.user) {
    const deliveredOrder = db.findOne('orders', o =>
      o.customerId === req.user.id &&
      o.orderStatus === 'delivered' &&
      Array.isArray(o.items) &&
      o.items.some(it => (it.productId || it.id) === id)
    );
    if (deliveredOrder) {
      isVerifiedBuyer = true;
    }
  }

  const reviewAuthor = req.user?.name || author || 'Khách ghé thăm';
  const newReview = {
    id: `rev_${Date.now()}`,
    author: reviewAuthor,
    userId: req.user?.id || null,
    rating: Math.max(1, Math.min(5, Number(rating) || 5)),
    comment: (comment || '').trim(),
    date: new Date().toISOString().split('T')[0],
    verified: isVerifiedBuyer
  };

  const updatedProduct = db.update('products', p => p.id === id, (product) => {
    const reviews = product.reviews || [];
    const updatedReviews = [newReview, ...reviews];
    const avgRating = (
      updatedReviews.reduce((sum, r) => sum + r.rating, 0) / updatedReviews.length
    ).toFixed(1);

    return {
      ...product,
      reviews: updatedReviews,
      reviewsCount: updatedReviews.length,
      rating: parseFloat(avgRating)
    };
  });

  if (!updatedProduct) {
    return res.status(404).json({ error: 'Không tìm thấy sản phẩm.' });
  }

  await db.flushRemote();
  res.status(201).json({ review: newReview, product: updatedProduct });
});

// ============================================================================
// 3. ORDER MANAGEMENT ROUTES & AUDIT LOGGING
// ============================================================================

// Get orders: Admin & Staff see all orders; Authenticated Customers ONLY see their own orders
app.get('/api/orders', (req, res) => {
  if (req.user && (req.user.role === 'admin' || req.user.role === 'staff')) {
    return res.json(db.get('orders'));
  }

  if (req.user && req.user.role === 'customer') {
    const customerEmail = String(req.user.email || '').trim().toLowerCase();
    const customerOrders = db.find('orders', order =>
      order.customerId === req.user.id ||
      (customerEmail && String(order.customer?.email || '').trim().toLowerCase() === customerEmail)
    );
    return res.json(customerOrders);
  }

  return res.status(401).json({ error: 'Yêu cầu đăng nhập để xem đơn hàng.' });
});

// Tra cứu đơn hàng an toàn cho khách vãng lai (Guest) - Đòi hỏi cả Order ID và Số điện thoại nhận hàng
app.post('/api/orders/track', (req, res) => {
  const { orderId, phone } = req.body;
  if (!orderId || !phone) {
    return res.status(400).json({ error: 'Vui lòng cung cấp đầy đủ Mã đơn hàng và Số điện thoại đặt hàng.' });
  }

  const cleanPhone = String(phone).replace(/\D/g, '');
  const order = db.findOne('orders', o =>
    o.id.toLowerCase() === String(orderId).trim().toLowerCase() &&
    String(o.customer?.phone || '').replace(/\D/g, '') === cleanPhone
  );

  if (!order) {
    return res.status(404).json({ error: 'Không tìm thấy đơn hàng phù hợp với thông tin đã nhập.' });
  }

  res.json(order);
});

// Create new order - SERVER TỰ TÍNH TOÁN TOÀN BỘ GIÁ TIỀN & PHÍ VẬN CHUYỂN
app.post('/api/orders', async (req, res) => {
  const orderData = req.body;

  if (!Array.isArray(orderData.items) || orderData.items.length === 0) {
    return res.status(400).json({ error: 'Đơn hàng phải có ít nhất một sản phẩm.' });
  }

  // 1. Kiểm tra từng sản phẩm và tính toán giá từ DATABASE tin cậy của server (chống can thiệp client)
  let calculatedSubtotal = 0;
  const verifiedItems = [];

  for (const item of orderData.items) {
    const productId = item.productId || item.id;
    const quantity = Number(item.quantity);
    const product = db.findOne('products', p => p.id === productId);

    if (!product) {
      return res.status(400).json({ error: `Sản phẩm ${productId} không tồn tại trong hệ thống.` });
    }

    if (!Number.isInteger(quantity) || quantity < 1) {
      return res.status(400).json({ error: `Số lượng cho sản phẩm "${product.name}" không hợp lệ.` });
    }

    if (Number(product.stock) < quantity) {
      return res.status(400).json({
        error: `Sản phẩm "${product.name}" không đủ hàng trong kho (Còn: ${product.stock}, yêu cầu: ${quantity}).`
      });
    }

    const itemPrice = Number(product.price) || 0;
    const itemSubtotal = itemPrice * quantity;
    calculatedSubtotal += itemSubtotal;

    const resolvedVariant = item.variant || [item.selectedColor, item.selectedSize].filter(Boolean).join(' - ') || 'Mặc định';

    verifiedItems.push({
      id: product.id,
      productId: product.id,
      name: product.name,
      price: itemPrice,
      image: (product.images && product.images[0]) || '/products/sp-001.jpg',
      quantity,
      variant: resolvedVariant,
      selectedColor: item.selectedColor || 'Mặc định',
      selectedSize: item.selectedSize || 'Tiêu chuẩn',
      subtotal: itemSubtotal
    });
  }

  // 2. Tính phí vận chuyển ở Server (khớp STORE_INFO.freeshipThreshold = 450.000đ)
  // Standard: 30.000đ (miễn phí nếu đơn >= 450.000đ), Express: 45.000đ
  const shippingMethod = orderData.shippingMethod === 'express' ? 'express' : 'standard';
  const isFreeShip = calculatedSubtotal >= 450000;
  const calculatedShippingFee = shippingMethod === 'express' ? 45000 : (isFreeShip ? 0 : 30000);

  // 3. Kiểm tra và áp dụng mã giảm giá (Coupon/Voucher) trên Server
  let calculatedDiscount = 0;
  let verifiedCoupon = null;
  const couponCode = orderData.couponCode || orderData.appliedCoupon?.code;

  if (couponCode) {
    const coupon = db.findOne('coupons', c => c.code.toUpperCase() === String(couponCode).trim().toUpperCase() && c.isActive);
    if (coupon) {
      const minOrder = Number(coupon.minOrderValue ?? coupon.minOrder) || 0;
      if (calculatedSubtotal >= minOrder) {
        const pct = Number(coupon.discountPercent) || 0;
        const amt = Number(coupon.discountAmount) || 0;
        if (pct > 0) {
          calculatedDiscount = Math.round((calculatedSubtotal * pct) / 100);
        } else if (amt > 0) {
          calculatedDiscount = amt;
        } else if (coupon.type === 'percentage' || coupon.type === 'percent') {
          calculatedDiscount = Math.round(calculatedSubtotal * ((Number(coupon.discount ?? coupon.value) || 0) / 100));
        } else {
          calculatedDiscount = Number(coupon.discount ?? coupon.value) || 0;
        }
        calculatedDiscount = Math.min(calculatedSubtotal, Math.max(0, calculatedDiscount));
        verifiedCoupon = {
          code: coupon.code,
          discountPercent: pct,
          discountAmount: amt,
          description: coupon.description || ''
        };
      }
    }
  }

  // 4. Tổng tiền cuối cùng = Subtotal - Discount + ShippingFee
  const calculatedTotal = Math.max(0, calculatedSubtotal - calculatedDiscount + calculatedShippingFee);

  // 5. Sinh mã đơn hàng duy nhất, chống trùng lặp
  const uniqueOrderId = `ORD-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;

  const newOrder = {
    id: uniqueOrderId,
    createdAt: new Date().toISOString(),
    customer: {
      name: orderData.customer?.name || orderData.name || 'Khách vãng lai',
      phone: orderData.customer?.phone || orderData.phone || '',
      email: orderData.customer?.email || orderData.email || (req.user ? req.user.email : ''),
      address: orderData.customer?.address || orderData.address || '',
      city: orderData.customer?.city || orderData.city || 'Hà Nội',
      notes: orderData.customer?.notes || orderData.notes || ''
    },
    items: verifiedItems,
    subtotal: calculatedSubtotal,
    shippingFee: calculatedShippingFee,
    shippingMethod,
    discount: calculatedDiscount,
    appliedCoupon: verifiedCoupon,
    total: calculatedTotal,
    paymentMethod: orderData.paymentMethod || 'cod',
    orderStatus: 'pending',
    paymentStatus: orderData.paymentMethod === 'cod' ? 'unpaid' : 'pending_verification',
    customerId: req.user?.id || null,
    handledBy: 'Chờ phân công',
    timeline: [
      {
        status: 'pending',
        time: new Date().toISOString(),
        note: 'Đơn hàng được khởi tạo thành công và đã được máy chủ tính lại giá an toàn.'
      }
    ]
  };

  const savedOrder = db.insert('orders', newOrder);

  // 6. Trừ tồn kho thực tế trong database
  savedOrder.items.forEach(item => {
    db.update('products', p => p.id === item.productId, p => ({
      ...p,
      stock: Math.max(0, (Number(p.stock) || 0) - item.quantity)
    }));
  });

  db.logAudit(
    req.user?.id || 'guest',
    req.user?.name || savedOrder.customer?.name || 'Khách vãng lai',
    req.user?.role || 'customer',
    'ORDER_CREATE',
    savedOrder.id,
    `Tạo đơn hàng ${savedOrder.id} - Tổng tiền server tính: ${new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(savedOrder.total)}`
  );

  await db.flushRemote();
  res.status(201).json(savedOrder);
});

// Update Order Status (Staff & Admin only) - Kiểm soát chặt chuyển trạng thái & Hoàn tồn kho khi hủy
app.put('/api/orders/:id/status', requireRole(['admin', 'staff']), async (req, res) => {
  const { id } = req.params;
  const { status, trackingCode, trackingCarrier, note } = req.body;

  const statusLabels = {
    pending: 'Chờ xác nhận',
    processing: 'Đang đóng gói',
    shipping: 'Đang giao hàng',
    delivered: 'Đã giao thành công',
    cancelled: 'Đã hủy'
  };

  // Các bước chuyển trạng thái hợp lệ
  const ALLOWED_TRANSITIONS = {
    pending: ['processing', 'cancelled'],
    processing: ['shipping', 'cancelled'],
    shipping: ['delivered', 'cancelled'],
    delivered: [], // Trạng thái kết thúc - không được thay đổi
    cancelled: []  // Trạng thái kết thúc - không thể khôi phục
  };

  const currentOrder = db.findOne('orders', o => o.id === id);
  if (!currentOrder) {
    return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
  }

  const isSameStatus = currentOrder.orderStatus === status;
  const hasTrackingOrNoteUpdate = trackingCode !== undefined || trackingCarrier !== undefined || Boolean(note);

  if (isSameStatus && !hasTrackingOrNoteUpdate) {
    return res.json(currentOrder); // Giữ nguyên nếu không có bất kỳ thay đổi nào
  }

  if (isSameStatus && (currentOrder.orderStatus === 'delivered' || currentOrder.orderStatus === 'cancelled')) {
    return res.status(400).json({ error: 'Không thể cập nhật vận đơn cho đơn hàng đã kết thúc.' });
  }

  const validNextStates = ALLOWED_TRANSITIONS[currentOrder.orderStatus] || [];
  if (!isSameStatus && !validNextStates.includes(status)) {
    return res.status(400).json({
      error: `Chuyển trạng thái từ "${statusLabels[currentOrder.orderStatus] || currentOrder.orderStatus}" sang "${statusLabels[status] || status}" không hợp lệ.`
    });
  }

  const staffName = req.user.name;
  const staffRole = req.user.role === 'admin' ? 'Chủ Shop' : 'Nhân Viên Xử Lý Đơn';

  const updatedOrder = db.update('orders', o => o.id === id, (order) => {
    const currentTimeline = order.timeline || [];
    const timelineEntry = {
      status,
      time: new Date().toISOString(),
      handler: `${staffRole}: ${staffName}`,
      note: note || (isSameStatus
        ? `Cập nhật vận đơn (${trackingCarrier || order.trackingCarrier || 'Vận chuyển'}${trackingCode ? ` · ${trackingCode}` : ''})`
        : `Chuyển trạng thái sang: ${statusLabels[status] || status}`)
    };

    return {
      ...order,
      orderStatus: status,
      handledBy: `${staffRole}: ${staffName}`,
      paymentStatus: status === 'delivered' ? 'paid' : order.paymentStatus,
      trackingCode: trackingCode !== undefined ? trackingCode : order.trackingCode,
      trackingCarrier: trackingCarrier !== undefined ? trackingCarrier : order.trackingCarrier,
      timeline: [...currentTimeline, timelineEntry]
    };
  });

  // NẾU ĐƠN BỊ HỦY -> HOÀN TRẢ TỒN KHO CHO SẢN PHẨM
  if (status === 'cancelled' && !isSameStatus && Array.isArray(currentOrder.items)) {
    currentOrder.items.forEach(item => {
      const pid = item.productId || item.id;
      db.update('products', p => p.id === pid, prod => ({
        ...prod,
        stock: (Number(prod.stock) || 0) + Number(item.quantity)
      }));
    });
  }

  // Record strict Audit Log
  db.logAudit(
    req.user.id,
    staffName,
    req.user.role,
    'ORDER_STATUS_UPDATE',
    id,
    isSameStatus
      ? `[${staffRole}] ${staffName} đã cập nhật vận đơn cho đơn ${id}.`
      : `[${staffRole}] ${staffName} đã cập nhật trạng thái đơn ${id} thành "${statusLabels[status] || status}".`
  );

  await db.flushRemote();
  res.json(updatedOrder);
});

// Customer & Admin/Staff Cancel Order (Chỉ cho phép hủy khi đơn ở trạng thái "pending")
app.put('/api/orders/:id/cancel', async (req, res) => {
  const { id } = req.params;
  const { reason = 'Khách hàng yêu cầu hủy đơn', email, phone } = req.body || {};

  const currentOrder = db.findOne('orders', o => o.id === id);
  if (!currentOrder) {
    return res.status(404).json({ error: 'Không tìm thấy đơn hàng cần hủy.' });
  }

  if (currentOrder.orderStatus === 'cancelled') {
    return res.json(currentOrder);
  }

  if (currentOrder.orderStatus !== 'pending') {
    return res.status(400).json({
      error: `Đơn hàng đã chuyển sang trạng thái "${currentOrder.orderStatus === 'processing' ? 'Đang đóng gói' : currentOrder.orderStatus === 'shipping' ? 'Đang giao hàng' : 'Đã hoàn tất'}" nên không thể tự hủy trực tiếp. Vui lòng liên hệ Hotline/Zalo của shop để được hỗ trợ!`
    });
  }

  let allowed = false;
  let actorName = 'Khách hàng';
  let actorRole = 'customer';

  if (req.user) {
    actorName = req.user.name;
    actorRole = req.user.role;
    if (req.user.role === 'admin' || req.user.role === 'staff') {
      allowed = true;
    } else if (
      (currentOrder.customerId && currentOrder.customerId === req.user.id) ||
      (req.user.email && currentOrder.customer?.email?.toLowerCase() === req.user.email.toLowerCase())
    ) {
      allowed = true;
    }
  } else {
    // Guest cancellation: verify provided email or phone matches order
    const guestEmail = String(email || '').trim().toLowerCase();
    const guestPhone = String(phone || '').trim();
    if (
      (guestEmail && currentOrder.customer?.email?.toLowerCase() === guestEmail) ||
      (guestPhone && currentOrder.customer?.phone === guestPhone) ||
      (!currentOrder.customerId && !currentOrder.customer?.email)
    ) {
      allowed = true;
      actorName = currentOrder.customer?.name || 'Khách vãng lai';
    }
  }

  if (!allowed) {
    return res.status(403).json({ error: 'Bạn không có quyền hủy đơn hàng này.' });
  }

  const cleanReason = String(reason || 'Khách hàng yêu cầu hủy đơn').trim().slice(0, 300);

  const updatedOrder = db.update('orders', o => o.id === id, (order) => {
    const currentTimeline = order.timeline || [];
    const timelineEntry = {
      status: 'cancelled',
      time: new Date().toISOString(),
      handler: `${actorRole === 'admin' ? 'Chủ Shop' : actorRole === 'staff' ? 'Nhân viên' : 'Khách hàng'}: ${actorName}`,
      note: `Hủy đơn: ${cleanReason}`
    };

    return {
      ...order,
      orderStatus: 'cancelled',
      cancelledAt: new Date().toISOString(),
      cancelReason: cleanReason,
      handledBy: `${actorRole === 'admin' ? 'Chủ Shop' : actorRole === 'staff' ? 'Nhân viên' : 'Khách hàng'}: ${actorName}`,
      timeline: [...currentTimeline, timelineEntry]
    };
  });

  // Hoàn trả tồn kho cho sản phẩm
  if (Array.isArray(currentOrder.items)) {
    currentOrder.items.forEach(item => {
      const pid = item.productId || item.id;
      db.update('products', p => p.id === pid, prod => ({
        ...prod,
        stock: (Number(prod.stock) || 0) + Number(item.quantity)
      }));
    });
  }

  db.logAudit(
    req.user?.id || 'guest',
    actorName,
    actorRole,
    'ORDER_CANCEL',
    id,
    `Đơn hàng ${id} đã được hủy (${cleanReason}). Đã hoàn trả tồn kho sản phẩm.`
  );

  await db.flushRemote();
  res.json(updatedOrder);
});

// ============================================================================
// 4. COUPON / VOUCHER ROUTES
// ============================================================================

app.get('/api/coupons', (req, res) => {
  res.json(db.get('coupons'));
});

app.post('/api/coupons', requireRole(['admin']), async (req, res) => {
  const newCoupon = db.insert('coupons', req.body);
  db.logAudit(req.user.id, req.user.name, req.user.role, 'COUPON_CREATE', newCoupon.code, `Tạo mã giảm giá mới: ${newCoupon.code}`);
  await db.flushRemote();
  res.status(201).json(newCoupon);
});

app.put('/api/coupons/:id/toggle', requireRole(['admin']), async (req, res) => {
  const { id } = req.params;
  const updated = db.update('coupons', c => c.id === id, c => ({ ...c, isActive: !c.isActive }));
  if (!updated) return res.status(404).json({ error: 'Không tìm thấy voucher.' });
  db.logAudit(req.user.id, req.user.name, req.user.role, 'COUPON_TOGGLE', id, `Thay đổi trạng thái mã ${updated.code} thành ${updated.isActive ? 'Bật' : 'Tắt'}`);
  await db.flushRemote();
  res.json(updated);
});

app.delete('/api/coupons/:id', requireRole(['admin']), async (req, res) => {
  const { id } = req.params;
  const target = db.findOne('coupons', c => c.id === id);
  db.delete('coupons', c => c.id === id);
  db.logAudit(req.user.id, req.user.name, req.user.role, 'COUPON_DELETE', id, `Xóa mã giảm giá: ${target?.code || id}`);
  await db.flushRemote();
  res.json({ message: 'Đã xóa mã giảm giá.' });
});

// ============================================================================
// 5. AUDIT LOGS & SYSTEM STATS (Admin Only)
// ============================================================================

app.get('/api/audit-logs', requireRole(['admin']), (req, res) => {
  res.json(db.get('audit_logs'));
});

// ============================================================================
// 6. GEMINI AI CHAT ENDPOINT (API Key ẩn hoàn toàn trên server)
// ============================================================================

function extractGeminiCandidateText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter(part => typeof part?.text === 'string' && !part?.thought)
    .map(part => part.text)
    .join('')
    .trim();
}

function buildNormalizedGeminiContents(history = [], currentMessage = '') {
  const turns = [];
  const boundedHistory = Array.isArray(history) ? history.slice(-10) : [];

  for (const item of boundedHistory) {
    const rawText = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!rawText) continue;
    const role = item?.role === 'model' || item?.sender === 'bot' ? 'model' : 'user';
    const clampedText = rawText.slice(0, 1500);

    // Gemini requires conversations to start with a user turn
    if (turns.length === 0 && role === 'model') continue;

    const lastTurn = turns[turns.length - 1];
    if (lastTurn && lastTurn.role === role) {
      lastTurn.parts[0].text += `\n${clampedText}`;
    } else {
      turns.push({ role, parts: [{ text: clampedText }] });
    }
  }

  const currentText = String(currentMessage).trim();
  const lastTurn = turns[turns.length - 1];
  if (lastTurn && lastTurn.role === 'user') {
    lastTurn.parts[0].text += `\n${currentText}`;
  } else {
    turns.push({ role: 'user', parts: [{ text: currentText }] });
  }

  return turns;
}

async function callGeminiGenerate({ systemInstruction, contents, maxOutputTokens = GEMINI_MAX_OUTPUT_TOKENS, temperature = 0.7 }) {
  const url = `https://generativelanguage.googleapis.com/${GEMINI_API_VERSION}/models/${GEMINI_MODEL}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_REQUEST_TIMEOUT_MS);

  try {
    const t0 = Date.now();
    const requestBody = {
      ...(systemInstruction ? { system_instruction: { parts: [{ text: systemInstruction }] } } : {}),
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens
      }
    };

    const response = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => response.statusText);
      const err = new Error(`Gemini API ${response.status}: ${errBody}`);
      err.httpStatus = response.status;
      throw err;
    }

    const data = await response.json();
    return {
      data,
      latencyMs: Date.now() - t0
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /api/chat/status
 * Kiểm tra Gemini đã được cấu hình chưa (không lộ key ra ngoài)
 */
app.get('/api/chat/status', (req, res) => {
  res.json({
    configured: GEMINI_CONFIGURED,
    model: GEMINI_MODEL,
    apiVersion: GEMINI_API_VERSION,
    maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
    keyMasked: GEMINI_CONFIGURED
      ? `${GEMINI_API_KEY.substring(0, 6)}...${GEMINI_API_KEY.slice(-4)}`
      : null
  });
});

/**
 * POST /api/chat/test
 * Gửi một prompt kiểm tra trực tiếp tới GEMINI_MODEL thực tế để xác nhận hoạt động
 */
app.post('/api/chat/test', async (req, res) => {
  if (!GEMINI_CONFIGURED) {
    return res.status(503).json({
      ok: false,
      configured: false,
      model: GEMINI_MODEL,
      error: 'Server chưa cấu hình GEMINI_API_KEY trong file .env.'
    });
  }

  try {
    const { data, latencyMs } = await callGeminiGenerate({
      systemInstruction: 'Bạn là trợ lý AI của Tiệm Nhà Nhỏ. Hãy trả lời cực kỳ ngắn gọn.',
      contents: [{ role: 'user', parts: [{ text: 'Chào bạn, hãy xác nhận kết nối thành công bằng một câu ngắn tiếng Việt.' }] }],
      maxOutputTokens: 1024,
      temperature: 0.3
    });

    const candidate = data.candidates?.[0];
    const text = extractGeminiCandidateText(candidate);
    if (!candidate || !text) {
      return res.status(502).json({
        ok: false,
        configured: true,
        model: GEMINI_MODEL,
        finishReason: candidate?.finishReason || 'EMPTY',
        error: `Gemini phản hồi trống (finishReason=${candidate?.finishReason || 'UNKNOWN'}).`
      });
    }

    return res.json({
      ok: true,
      configured: true,
      model: GEMINI_MODEL,
      latencyMs,
      finishReason: candidate.finishReason || 'STOP',
      preview: text.substring(0, 120)
    });
  } catch (err) {
    const status = err.httpStatus === 429 ? 429 : (err.httpStatus === 400 || err.httpStatus === 401 ? 401 : 502);
    return res.status(status).json({
      ok: false,
      configured: true,
      model: GEMINI_MODEL,
      error: err.message
    });
  }
});

/**
 * POST /api/chat
 * Body: { message, scope?: 'store' | 'general', history?: [], products[], orders[], storeInfo{} }
 * Gọi GEMINI_MODEL thống nhất với system prompt theo chế độ và lịch sử hội thoại nhiều lượt.
 */
app.post('/api/chat', async (req, res) => {
  if (!GEMINI_CONFIGURED) {
    return res.status(503).json({
      error: 'Gemini AI chưa được cấu hình. Vui lòng thêm GEMINI_API_KEY vào file .env và khởi động lại server.',
      model: GEMINI_MODEL
    });
  }

  const { message, scope = 'store', history = [], products = [], storeInfo = {} } = req.body || {};

  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ error: 'Thiếu nội dung tin nhắn.' });
  }

  const normalizedScope = scope === 'general' ? 'general' : 'store';
  const vnd = (n) => new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(n);

  const inStock = (Array.isArray(products) && products.length > 0
    ? products
    : (db.get('products') || [])
  ).filter(p => p && p.status !== 'draft' && p.isDraft !== true && Number(p.stock) > 0);

  const catLabels = {
    fashion: '👕 Thời Trang & Phụ Kiện',
    decor: '🏡 Decor & Nến Thơm & Gốm Sứ',
    coffee: '☕ Cà Phê & Thực Phẩm Đặc Sản',
    tech: '⌨️ Phụ Kiện Công Nghệ Gỗ'
  };

  const byCategory = {};
  inStock.forEach(p => {
    const cat = p.category || 'other';
    if (!byCategory[cat]) byCategory[cat] = [];
    byCategory[cat].push(p);
  });

  const catalogText = Object.entries(byCategory).map(([cat, items]) => {
    const label = catLabels[cat] || cat;
    const maxPerCat = normalizedScope === 'general' ? 4 : 18;
    const rows = items.slice(0, maxPerCat).map(p =>
      normalizedScope === 'general'
        ? `  • [${p.id}] ${p.name} — ${vnd(p.price)} (còn ${p.stock})`
        : `  • [${p.id}] ${p.name} — ${vnd(p.price)}${p.originalPrice > p.price ? ` (gốc ${vnd(p.originalPrice)})` : ''} — Còn ${p.stock} — ${p.shortDesc || ''}`
    ).join('\n');
    return `${label} (${items.length} sp):\n${rows}`;
  }).join('\n\n');

  // Protect PII: only inject server-verified orders belonging to req.user (never unauthenticated client-supplied PII)
  let ordersText = '  (Khách chưa đăng nhập — nếu hỏi đơn hàng cá nhân, nhắc khách đăng nhập hoặc cung cấp Mã đơn + SĐT để tra cứu)';
  if (req.user) {
    const allDbOrders = db.get('orders') || [];
    const scopedOrders = (req.user.role === 'admin' || req.user.role === 'staff')
      ? allDbOrders.slice(0, 5)
      : allDbOrders.filter(o => o.customerId === req.user.id || (req.user.email && o.customer?.email?.toLowerCase() === req.user.email.toLowerCase())).slice(0, 5);

    ordersText = scopedOrders.length > 0
      ? scopedOrders.map(o =>
        `  • ${o.id} | Trạng thái: ${o.orderStatus} | Tổng: ${vnd(o.total)} | ${o.trackingCarrier || 'GHTK'} ${o.trackingCode || ''}`
      ).join('\n')
      : '  (Tài khoản hiện chưa có đơn hàng nào)';
  }

  const store = storeInfo || {};
  let systemInstruction = '';

  if (normalizedScope === 'general') {
    systemInstruction = `Bạn là **Trợ Lý AI Thông Minh Tổng Quát** tích hợp trong nền tảng **${store.name || 'Tiệm Nhà Nhỏ'}**.

🧠 VAI TRÒ & NĂNG LỰC (CHẾ ĐỘ TỔNG QUÁT):
  • Trả lời toàn diện, chính xác và có chiều sâu cho mọi chủ đề: lập trình, toán học, khoa học, công nghệ, phân tích kinh doanh, marketing, viết lách, học tập, đời sống...
  • KHÔNG từ chối các câu hỏi học thuật, kỹ thuật hay phân tích phức tạp chỉ vì chúng nằm ngoài phạm vi bán lẻ.

📐 PHƯƠNG PHÁP GIẢI QUYẾT CÂU HỎI PHỨC TẠP:
  1. Phân tích vấn đề rõ ràng theo từng bước logic.
  2. Nếu câu hỏi có chỗ mơ hồ hoặc thiếu dữ kiện, nêu rõ **giả định đang dùng** trước khi giải.
  3. Nếu thông tin phụ thuộc thời gian thực mà bạn không có truy cập trực tiếp (như giá thị trường hôm nay), hãy **nêu rõ giới hạn dữ liệu** thay vì đoán bừa số liệu.
  4. Tuân thủ an toàn: từ chối hướng dẫn gây hại hoặc vi phạm pháp luật.

🏪 NGỮ CẢNH CỬA HÀNG (chỉ sử dụng khi người dùng nhắc đến mua sắm hoặc Tiệm Nhà Nhỏ):
  • Cửa hàng: ${store.name || 'Tiệm Nhà Nhỏ'} — ${store.address || '48 Ngõ 12 Đặng Thai Mai, Tây Hồ, Hà Nội'}
  • Freeship từ ${vnd(store.freeshipThreshold || 450000)} | Đổi trả 1 đổi 1 trong 7 ngày.
  • Tổng sản phẩm còn hàng: ${inStock.length} sản phẩm.
${inStock.length > 0 ? `\n📦 TÓM TẮT SẢN PHẨM HIỆN CÓ (nếu khách hỏi mua):\n${catalogText}\n📌 Nếu gợi ý cụ thể sản phẩm từ danh mục trên, đặt [RECOMMENDED_IDS: id1, id2] ở cuối câu trả lời.` : ''}

💬 PHONG CÁCH: Tiếng Việt tự nhiên, mạch lạc, có cấu trúc markdown dễ đọc.`;
  } else {
    systemInstruction = `Bạn là **Nhân Viên Tư Vấn Bán Hàng Thông Minh** của **"${store.name || 'Tiệm Nhà Nhỏ'}"** — boutique thủ công & lifestyle tại Hà Nội.

🎯 NHIỆM VỤ (CHẾ ĐỘ TƯ VẤN CỬA HÀNG): Hỗ trợ khách trong phạm vi thương mại của tiệm:
  1. Tư vấn & gợi ý sản phẩm phù hợp ngân sách / nhu cầu / phong cách
  2. Tư vấn chọn size quần áo (chiều cao / cân nặng)
  3. Chính sách bán sỉ, quà tặng doanh nghiệp, xuất hóa đơn VAT
  4. Tra cứu tiến độ đơn hàng (chỉ dựa trên đơn được xác thực bên dưới)
  5. Chính sách đổi trả, vận chuyển, thanh toán
  6. Hướng dẫn sử dụng và bảo quản sản phẩm

🛡️ PHẠM VI: Nếu câu hỏi hoàn toàn không liên quan đến mua sắm/kinh doanh của tiệm (ví dụ code, giải toán, thời tiết...), hãy lịch sự nhắc khách chuyển sang chế độ **"Trợ lý AI tổng quát"** ngay trên khung chat để được hỗ trợ đầy đủ.

💬 PHONG CÁCH: Lịch thiệp, thân thiện, thông thái. Xưng "em" / "bạn". Giải thích rõ ràng, không bịa thông số hay tồn kho không có trong danh mục.

📦 DANH MỤC SẢN PHẨM (${inStock.length} sản phẩm còn hàng):
${catalogText}

📋 ĐƠN HÀNG ĐƯỢC PHÉP TRA CỨU:
${ordersText}

🏪 THÔNG TIN TIỆM:
  • Địa chỉ: ${store.address || '48 Ngõ 12 Đặng Thai Mai, Tây Hồ, Hà Nội'}
  • Hotline/Zalo: ${store.phone || '0982 123 456'}
  • Giờ mở cửa: ${store.operatingHours || '08:30 - 21:30'}
  • Freeship từ: ${vnd(store.freeshipThreshold || 450000)}
  • Ship tiêu chuẩn: ${vnd(store.standardShippingFee || 30000)} (2–3 ngày)
  • Ship hỏa tốc: ${vnd(store.expressShippingFee || 45000)} (2–4h nội thành)
  • Đổi trả: 1 đổi 1 trong 7 ngày

📐 BẢNG SIZE ÁO LINEN:
  • S: <1m62, 45–53kg | M: 1m60–1m70, 54–63kg | L: 1m68–1m76, 64–73kg | XL: 1m74–1m82, 74–83kg

💼 BÁN SỈ: 10–29 món: giảm 12–15% | 30–99 món: giảm 20–25%+freeship | ≥100 món: giảm 30–35%+hợp đồng. Hỗ trợ xuất hóa đơn VAT, khắc logo.

📌 KHI GỢI Ý SẢN PHẨM: Luôn đặt [RECOMMENDED_IDS: sp-xx, sp-yy] ở CUỐI câu trả lời (tối đa 4 ID từ danh mục trên, không bịa ID).`;
  }

  try {
    const contents = buildNormalizedGeminiContents(history, message);
    const { data } = await callGeminiGenerate({
      systemInstruction,
      contents,
      maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
      temperature: 0.7
    });

    const candidate = data.candidates?.[0];
    const finishReason = candidate?.finishReason || 'STOP';

    if (!candidate || ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST'].includes(finishReason)) {
      return res.json({
        text: 'Dạ xin lỗi bạn, yêu cầu này không thể được xử lý do giới hạn an toàn nội dung. Bạn vui lòng diễn đạt lại câu hỏi nhé!',
        recommendedIds: [],
        model: GEMINI_MODEL,
        scope: normalizedScope,
        finishReason,
        truncated: false
      });
    }

    let text = extractGeminiCandidateText(candidate);
    if (!text) {
      if (finishReason === 'MAX_TOKENS') {
        return res.status(502).json({
          error: 'Câu trả lời vượt quá giới hạn token xử lý nội bộ trước khi xuất văn bản. Vui lòng thử câu hỏi ngắn gọn hoặc chia nhỏ hơn.',
          model: GEMINI_MODEL,
          finishReason
        });
      }
      return res.status(502).json({
        error: `Gemini trả về phản hồi trống (finishReason=${finishReason}).`,
        model: GEMINI_MODEL,
        finishReason
      });
    }

    // Extract recommended product IDs cleanly
    const idMatch = text.match(/\[RECOMMENDED_IDS:\s*([^\]]+)\]/i);
    const recommendedIds = idMatch
      ? idMatch[1].split(',').map(s => s.trim()).filter(Boolean).slice(0, 4)
      : [];

    text = text.replace(/\[RECOMMENDED_IDS:[^\]]+\]/gi, '').trim();

    return res.json({
      text,
      recommendedIds,
      model: GEMINI_MODEL,
      scope: normalizedScope,
      finishReason,
      truncated: finishReason === 'MAX_TOKENS',
      usage: data.usageMetadata || null
    });

  } catch (err) {
    console.error('[/api/chat] Gemini error:', err.message);

    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'Gemini phản hồi quá thời gian chờ (timeout). Vui lòng thử lại.', model: GEMINI_MODEL });
    }
    if (err.httpStatus === 400 || err.httpStatus === 401 || err.message?.includes('API_KEY_INVALID')) {
      return res.status(401).json({ error: 'API Key không hợp lệ hoặc yêu cầu bị từ chối. Vui lòng kiểm tra GEMINI_API_KEY trong .env.', model: GEMINI_MODEL });
    }
    if (err.httpStatus === 429 || err.message?.includes('RESOURCE_EXHAUSTED')) {
      return res.status(429).json({ error: 'Đã vượt giới hạn miễn phí Gemini (429). Vui lòng thử lại sau 1 phút.', model: GEMINI_MODEL });
    }
    if (err.httpStatus === 503) {
      return res.status(503).json({ error: 'Máy chủ Google Gemini đang quá tải tạm thời (503). Bạn có thể bấm thử lại ngay.', model: GEMINI_MODEL });
    }

    return res.status(500).json({ error: `Lỗi AI: ${err.message}`, model: GEMINI_MODEL });
  }
});

// ============================================================================
// 10. SHOPEE SCRAPING & IMPORT API (Async Session Jobs + Strict Filtering)
// ============================================================================

let scrapeState = {
  running: false,
  sessionId: null,
  status: 'idle', // idle | running | completed | empty | blocked | failed
  requestedKeywords: [],
  limit: 20,
  startedAt: null,
  finishedAt: null,
  progress: '',
  message: '',
  error: null,
  noNewData: false,
  count: 0,
  results: []
};

const scrapeSessions = new Map();

function saveSessionSnapshot(state) {
  if (!state?.sessionId) return;
  scrapeSessions.set(state.sessionId, { ...state });
  // Keep latest 20 sessions
  if (scrapeSessions.size > 20) {
    const oldestKey = scrapeSessions.keys().next().value;
    if (oldestKey) scrapeSessions.delete(oldestKey);
  }
}

function applyScraperResultPayload(sessionId, kwList, numLimit, rawContent) {
  if (!rawContent || Array.isArray(rawContent) || rawContent.sessionId !== sessionId) {
    scrapeState.status = 'failed';
    scrapeState.noNewData = true;
    scrapeState.error = 'File kết quả không thuộc phiên cào hiện tại — bỏ qua dữ liệu cũ để tránh hiển thị sai.';
    scrapeState.message = scrapeState.error;
    scrapeState.results = [];
    scrapeState.count = 0;
    saveSessionSnapshot(scrapeState);
    return;
  }

  if (rawContent.provider) {
    scrapeState.provider = rawContent.provider;
  }
  scrapeState.loginRequired = Boolean(rawContent.loginRequired);

  if (rawContent.status === 'config_required' || rawContent.status === 'failed') {
    scrapeState.status = rawContent.status;
    scrapeState.configRequired = Boolean(rawContent.configRequired);
    scrapeState.noNewData = true;
    scrapeState.error = rawContent.message || 'Phiên cào Shopee qua Scraping API thất bại.';
    scrapeState.message = scrapeState.error;
    scrapeState.results = [];
    scrapeState.count = 0;
    scrapeState.progress += `\n[ERROR] ${scrapeState.message}`;
    saveSessionSnapshot(scrapeState);
    return;
  }

  const rawProducts = Array.isArray(rawContent.products) ? rawContent.products : [];
  // Áp dụng bộ lọc 3 lớp chuẩn xác trên dữ liệu vừa cào & loại trừ sản phẩm đã có trong DB
  const filteredResults = rawProducts.length > 0
    ? filterShopeeCatalog(rawProducts, kwList, numLimit, {
        existingProducts: db.get('products') || []
      })
    : [];

  if (filteredResults.length === 0) {
    if (rawContent.status === 'login_required' || rawContent.loginRequired) {
      scrapeState.status = 'login_required';
    } else if (rawContent.status === 'blocked' || rawContent.antiBotBlocked) {
      scrapeState.status = 'blocked';
    } else {
      scrapeState.status = 'empty';
    }
    scrapeState.noNewData = true;
    scrapeState.results = [];
    scrapeState.count = 0;
    scrapeState.message = rawContent.message
      || `Không tìm thấy sản phẩm mới nào khớp với từ khóa "${kwList.join(', ')}" trong phiên này.`;
    scrapeState.error = null;
    scrapeState.progress += `\n[DONE] ${scrapeState.message}`;
  } else {
    scrapeState.status = 'completed';
    scrapeState.noNewData = false;
    scrapeState.results = filteredResults;
    scrapeState.count = filteredResults.length;
    scrapeState.error = null;
    scrapeState.message = `Đã cào và lọc thành công ${filteredResults.length} sản phẩm khớp từ khóa từ Shopee.`;
    scrapeState.progress += `\n[DONE] ${scrapeState.message}`;
  }
  saveSessionSnapshot(scrapeState);
}

// Trigger the scraper asynchronously with session tracking (Option B: Scraping API)
app.post('/api/shopee/scrape', requireRole('admin'), (req, res) => {
  if (scrapeState.running) {
    return res.status(409).json({
      error: 'Tiến trình cào dữ liệu đang chạy. Vui lòng chờ đợt trước hoàn tất.',
      sessionId: scrapeState.sessionId
    });
  }

  const { keywords, limit, provider, diversify = true } = req.body || {};
  const kwList = Array.isArray(keywords)
    ? keywords.map(k => String(k).trim()).filter(Boolean)
    : [];

  if (kwList.length === 0) {
    return res.status(400).json({ error: 'Vui lòng cung cấp ít nhất 1 từ khóa để cào dữ liệu Shopee.' });
  }

  const scraperCfg = getEffectiveScraperConfig();
  const normalizedRequestedProv = provider ? String(provider).trim().toLowerCase() : '';
  const explicitProv = SCRAPING_PROVIDERS.includes(normalizedRequestedProv) ? normalizedRequestedProv : null;
  const preferredScrapeProv = normalizedRequestedProv === 'auto' ? 'auto' : explicitProv;
  const hasRequestedKey = explicitProv
    ? Boolean(scraperCfg.publicMeta.providers[explicitProv]?.configured)
    : scraperCfg.configured;

  if (!hasRequestedKey && process.env.SCRAPING_ALLOW_DIRECT_FALLBACK !== '1') {
    return res.status(400).json({
      code: 'SCRAPER_CONFIG_REQUIRED',
      error: explicitProv
        ? `Chưa cấu hình API Key cho ${explicitProv.toUpperCase()}. Vui lòng nhập key trong bảng Cấu Hình Scraping API hoặc biến môi trường trên máy chủ.`
        : 'Chưa cấu hình Scraping API Key (Phương án B: ZenRows / ScraperAPI / Crawlbase). Vui lòng nhập API Key ngay phía trên hoặc thiết lập ZENROWS_API_KEY / SCRAPERAPI_KEY / CRAWLBASE_TOKEN trên Render/.env.'
    });
  }

  const numLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 5), 60);
  const outputPath = join(PROJECT_ROOT, 'shopee_scraped.json');
  const engine = String(process.env.SCRAPER_ENGINE || 'node').trim().toLowerCase();

  const activeProvLabel = (preferredScrapeProv || scraperCfg.activeProvider || 'auto').toUpperCase();
  const sessionId = `scrape_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  scrapeState = {
    running: true,
    sessionId,
    status: 'running',
    engine,
    provider: explicitProv || (preferredScrapeProv === 'auto' ? 'auto' : scraperCfg.activeProvider) || null,
    requestedKeywords: kwList,
    limit: numLimit,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    progress: `Đang kết nối Scraping API (${activeProvLabel} · Phương án B · Engine ${engine.toUpperCase()}) để lấy dữ liệu Shopee...\n`,
    message: `Đang thu thập sản phẩm qua ${activeProvLabel}...`,
    error: null,
    configRequired: false,
    loginRequired: false,
    noNewData: false,
    count: 0,
    results: []
  };
  saveSessionSnapshot(scrapeState);

  console.log(`[Shopee Scrape] Bắt đầu phiên ${sessionId} (${activeProvLabel}, engine=${engine}): keywords=${JSON.stringify(kwList)}, limit=${numLimit}`);

  if (engine === 'python') {
    const scraperPath = join(PROJECT_ROOT, 'shopee_scraper.py');
    if (!existsSync(scraperPath)) {
      scrapeState.running = false;
      scrapeState.status = 'failed';
      return res.status(500).json({ error: 'Không tìm thấy script shopee_scraper.py trên máy chủ.' });
    }

    const scriptArgs = [
      scraperPath,
      '--session-id', sessionId,
      '--output', outputPath,
      '--limit', String(numLimit),
      ...(explicitProv ? ['--provider', explicitProv] : []),
      '--keywords', ...kwList
    ];

    const pythonProcess = spawn(PYTHON_BIN, scriptArgs, {
      cwd: PROJECT_ROOT,
      timeout: SCRAPE_TIMEOUT_MS,
      env: {
        ...process.env,
        ...scraperCfg.envVars,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        SHOPEE_COOKIE_FILE: SHOPEE_COOKIE_PATH
      }
    });

    pythonProcess.stdout.on('data', (data) => {
      const text = data.toString();
      console.log(`[Scraper stdout][${sessionId}]: ${text.trim()}`);
      scrapeState.progress += text;
      saveSessionSnapshot(scrapeState);
    });

    pythonProcess.stderr.on('data', (data) => {
      const text = data.toString();
      console.error(`[Scraper stderr][${sessionId}]: ${text.trim()}`);
      scrapeState.progress += `[stderr] ${text}`;
      saveSessionSnapshot(scrapeState);
    });

    pythonProcess.on('close', (code, signal) => {
      scrapeState.running = false;
      scrapeState.finishedAt = new Date().toISOString();

      if (code !== 0) {
        const reason = signal === 'SIGTERM'
          ? `Tiến trình cào vượt quá giới hạn ${Math.round(SCRAPE_TIMEOUT_MS / 1000)} giây.`
          : `Tiến trình cào thoát với mã lỗi ${code}.`;
        scrapeState.status = 'failed';
        scrapeState.error = reason;
        scrapeState.message = reason;
        scrapeState.results = [];
        scrapeState.count = 0;
        scrapeState.progress += `\n[ERROR] ${reason}`;
        saveSessionSnapshot(scrapeState);
        return;
      }

      if (!existsSync(outputPath)) {
        scrapeState.status = 'failed';
        scrapeState.error = 'Không tìm thấy file kết quả sau khi cào.';
        scrapeState.message = scrapeState.error;
        scrapeState.results = [];
        scrapeState.count = 0;
        saveSessionSnapshot(scrapeState);
        return;
      }

      try {
        const rawContent = JSON.parse(readFileSync(outputPath, 'utf8'));
        applyScraperResultPayload(sessionId, kwList, numLimit, rawContent);
      } catch (e) {
        scrapeState.status = 'failed';
        scrapeState.error = `Không thể đọc kết quả JSON của scraper: ${e.message}`;
        scrapeState.message = scrapeState.error;
        scrapeState.results = [];
        scrapeState.count = 0;
        saveSessionSnapshot(scrapeState);
      }
    });

    pythonProcess.on('error', (err) => {
      scrapeState.running = false;
      scrapeState.finishedAt = new Date().toISOString();
      scrapeState.status = 'failed';
      scrapeState.error = `Không thể khởi chạy tiến trình Python (${PYTHON_BIN}): ${err.message}`;
      scrapeState.message = scrapeState.error;
      scrapeState.results = [];
      scrapeState.count = 0;
      saveSessionSnapshot(scrapeState);
    });
  } else {
    // Native Node.js Option B Engine (Zero external dependencies — runs reliably on Render Node & Docker)
    (async () => {
      try {
        const outcome = await scrapeShopeeLive({
          keywords: kwList,
          totalLimit: numLimit,
          preferredProvider: preferredScrapeProv || null,
          diversify: Boolean(diversify),
          existingProducts: db.get('products') || [],
          env: {
            ...process.env,
            ...scraperCfg.envVars,
            ...(preferredScrapeProv === 'auto' ? { SCRAPING_PROVIDER: 'auto' } : {})
          },
          cookieFilePath: SHOPEE_COOKIE_PATH,
          imgDir: join(PROJECT_ROOT, 'public', 'products', 'shopee_live'),
          onProgress: (line) => {
            if (scrapeState.sessionId !== sessionId) return;
            const text = String(line || '');
            if (text.trim()) {
              console.log(`[NodeScraper][${sessionId}] ${text.trim()}`);
            }
            scrapeState.progress = (scrapeState.progress + text).slice(-16000);
            saveSessionSnapshot(scrapeState);
          }
        });

        const payload = {
          sessionId,
          crawledAt: new Date().toISOString(),
          requestedKeywords: kwList,
          limit: numLimit,
          provider: outcome.provider || null,
          status: outcome.status,
          message: outcome.message,
          antiBotBlocked: Boolean(outcome.anti_bot_blocked),
          loginRequired: Boolean(outcome.login_required),
          configRequired: Boolean(outcome.config_required),
          perKeywordCounts: outcome.per_keyword_counts || {},
          count: Array.isArray(outcome.products) ? outcome.products.length : 0,
          products: outcome.products || []
        };

        try {
          writeFileSync(outputPath, JSON.stringify(payload, null, 2), 'utf8');
        } catch (writeErr) {
          console.warn(`[NodeScraper][${sessionId}] Không thể ghi shopee_scraped.json:`, writeErr.message);
        }

        if (scrapeState.sessionId === sessionId) {
          scrapeState.running = false;
          scrapeState.finishedAt = new Date().toISOString();
          applyScraperResultPayload(sessionId, kwList, numLimit, payload);
        }
      } catch (err) {
        if (scrapeState.sessionId === sessionId) {
          scrapeState.running = false;
          scrapeState.finishedAt = new Date().toISOString();
          scrapeState.status = 'failed';
          scrapeState.error = `Lỗi engine Node scraper: ${err.message}`;
          scrapeState.message = scrapeState.error;
          scrapeState.results = [];
          scrapeState.count = 0;
          scrapeState.progress += `\n[ERROR] ${scrapeState.error}`;
          saveSessionSnapshot(scrapeState);
        }
      }
    })();
  }

  return res.status(202).json({
    started: true,
    sessionId,
    status: 'running',
    engine,
    requestedKeywords: kwList,
    limit: numLimit
  });
});

// Import scraped products - Chống trùng lặp, hỗ trợ giữ Bản Nháp hoặc mở bán ngay theo lệnh Admin
app.post('/api/shopee/import', requireRole('admin'), async (req, res) => {
  const { products, publish = false, defaultStock = 0 } = req.body || {};
  if (!Array.isArray(products) || products.length === 0) {
    return res.status(400).json({ error: 'Không có danh sách sản phẩm hợp lệ để nhập.' });
  }

  const result = importShopeeProductsBatch(db, { products, publish, defaultStock });

  db.logAudit(
    req.user?.id || 'admin',
    req.user?.name || 'Admin',
    req.user?.role || 'admin',
    'SHOPEE_IMPORT',
    'batch',
    `Nhập ${result.imported} sản phẩm từ Shopee (${result.publish ? 'Mở bán ngay' : 'Bản nháp'}, duyệt nháp cũ: ${result.publishedExisting}, bỏ qua trùng: ${result.skippedDuplicates})`
  );

  await db.flushRemote();
  res.json(result);
});

// GET scraping status by sessionId (or latest session state in memory — never stale disk leakage)
app.get('/api/shopee/status', (req, res) => {
  const requestedSessionId = req.query.sessionId ? String(req.query.sessionId).trim() : '';

  if (requestedSessionId) {
    if (scrapeState.sessionId === requestedSessionId) {
      return res.json(scrapeState);
    }
    const found = scrapeSessions.get(requestedSessionId);
    if (found) {
      return res.json(found);
    }
    return res.status(404).json({
      error: 'Không tìm thấy phiên cào này trên máy chủ.',
      sessionId: requestedSessionId
    });
  }

  return res.json(scrapeState);
});

function getShopeeCookieMetadata() {
  if (!existsSync(SHOPEE_COOKIE_PATH)) {
    const envRaw = String(process.env.SHOPEE_COOKIE || '').trim();
    if (envRaw) {
      const parsedEnv = normalizeShopeeCookieHeader(envRaw);
      if (parsedEnv.ok && parsedEnv.cookieCount > 0) {
        return {
          hasCookie: true,
          cookieCount: parsedEnv.cookieCount,
          hasAuthToken: Boolean(parsedEnv.hasAuthToken),
          updatedAt: null,
          ageHours: null,
          source: 'env'
        };
      }
    }
    return {
      hasCookie: false,
      cookieCount: 0,
      hasAuthToken: false,
      updatedAt: null,
      ageHours: null
    };
  }

  try {
    const raw = readFileSync(SHOPEE_COOKIE_PATH, 'utf8');
    const parsed = normalizeShopeeCookieHeader(raw);
    const stats = statSync(SHOPEE_COOKIE_PATH);
    const updatedAt = stats.mtime.toISOString();
    const ageHours = Math.max(0, Math.round(((Date.now() - stats.mtimeMs) / 36e5) * 10) / 10);

    return {
      hasCookie: Boolean(parsed.ok && parsed.cookieCount > 0),
      cookieCount: parsed.cookieCount,
      hasAuthToken: Boolean(parsed.hasAuthToken),
      updatedAt,
      ageHours,
      source: 'file'
    };
  } catch {
    return {
      hasCookie: false,
      cookieCount: 0,
      hasAuthToken: false,
      updatedAt: null,
      ageHours: null
    };
  }
}

// GET cookie metadata ONLY (Admin only — never exposes raw cookie string or tokens)
app.get('/api/shopee/cookie-status', requireRole('admin'), (req, res) => {
  return res.json(getShopeeCookieMetadata());
});

// PUT fresh Shopee cookie obtained by Admin after verifying in their own browser
app.put('/api/shopee/cookie', requireRole('admin'), (req, res) => {
  const { cookie } = req.body || {};
  const parsed = normalizeShopeeCookieHeader(cookie);

  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error || 'Chuỗi cookie không hợp lệ.' });
  }

  try {
    writeFileSync(SHOPEE_COOKIE_PATH, parsed.normalizedHeader, 'utf8');
    const stats = statSync(SHOPEE_COOKIE_PATH);
    const updatedAt = stats.mtime.toISOString();

    db.logAudit(
      req.user?.id || 'admin',
      req.user?.name || 'Admin',
      req.user?.role || 'admin',
      'SHOPEE_COOKIE_UPDATE',
      'shopee_cookie.txt',
      `Cập nhật cookie phiên Shopee (${parsed.cookieCount} cookie · ${parsed.hasAuthToken ? 'có token đăng nhập SPC' : 'chưa thấy SPC_ST'})`
    );

    return res.json({
      ok: true,
      hasCookie: true,
      cookieCount: parsed.cookieCount,
      hasAuthToken: parsed.hasAuthToken,
      updatedAt,
      ageHours: 0
    });
  } catch (err) {
    return res.status(500).json({ error: `Không thể ghi file cookie trên máy chủ: ${err.message}` });
  }
});

// GET Scraping API config metadata ONLY (Admin only — never exposes plaintext API keys)
app.get('/api/shopee/scraper-config', requireRole('admin'), (req, res) => {
  return res.json(getEffectiveScraperConfig().publicMeta);
});

// PUT Scraping API provider / API key runtime config (saved to gitignored local file)
app.put('/api/shopee/scraper-config', requireRole('admin'), (req, res) => {
  const { provider = 'auto', apiKey, clearKey = false } = req.body || {};
  const normalizedProv = String(provider || 'auto').trim().toLowerCase();

  if (!['auto', ...SCRAPING_PROVIDERS].includes(normalizedProv)) {
    return res.status(400).json({ error: 'Nhà cung cấp Scraping API không hợp lệ (hỗ trợ: auto, zenrows, zenrows_direct, scraperapi, crawlbase).' });
  }

  const keySlot = normalizedProv === 'zenrows_direct' ? 'zenrows' : normalizedProv;
  const currentLocal = loadLocalScraperOverride();
  const nextKeys = { ...(currentLocal.keys || {}) };

  if (clearKey) {
    if (normalizedProv === 'auto') {
      SCRAPING_PROVIDERS.forEach(p => { delete nextKeys[p]; });
    } else {
      delete nextKeys[keySlot];
    }
  } else if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    if (normalizedProv === 'auto') {
      return res.status(400).json({ error: 'Vui lòng chọn cụ thể ZenRows, ScraperAPI hoặc Crawlbase trước khi lưu API Key.' });
    }
    const cleanedKey = apiKey.trim();
    if (cleanedKey.length < 8 || /\s/.test(cleanedKey)) {
      return res.status(400).json({ error: 'API Key không hợp lệ (cần tối thiểu 8 ký tự và không chứa khoảng trắng).' });
    }
    nextKeys[keySlot] = cleanedKey;
  }

  const nextPayload = {
    selectedProvider: normalizedProv,
    keys: nextKeys,
    updatedAt: new Date().toISOString()
  };

  try {
    mkdirSync(dirname(SCRAPER_CONFIG_LOCAL_PATH), { recursive: true });
    writeFileSync(SCRAPER_CONFIG_LOCAL_PATH, JSON.stringify(nextPayload, null, 2), 'utf8');

    const effective = getEffectiveScraperConfig();
    const provMeta = normalizedProv !== 'auto' ? effective.publicMeta.providers[normalizedProv] : null;
    db.logAudit(
      req.user?.id || 'admin',
      req.user?.name || 'Admin',
      req.user?.role || 'admin',
      'SHOPEE_SCRAPER_CONFIG',
      'scraper_config.local.json',
      `Cập nhật Scraping API (${normalizedProv.toUpperCase()}${provMeta?.keyMasked ? ` · ${provMeta.keyMasked}` : ''})`
    );

    return res.json({
      ok: true,
      ...effective.publicMeta
    });
  } catch (err) {
    return res.status(500).json({ error: `Không thể lưu cấu hình Scraping API: ${err.message}` });
  }
});

// Sync scraped raw payloads from Chrome Extension Bridge (user's home IP & real session)
app.post('/api/shopee/bridge-submit', requireRole('admin'), async (req, res) => {
  if (scrapeState.running) {
    return res.status(409).json({
      error: 'Đang có phiên cào chạy trên máy chủ. Vui lòng chờ phiên hiện tại hoàn tất.',
      sessionId: scrapeState.sessionId
    });
  }

  const { keywords, limit, entries } = req.body || {};
  const safeEntries = Array.isArray(entries) ? entries.filter((e) => e && typeof e === 'object').slice(0, 25) : [];
  if (safeEntries.length === 0) {
    return res.status(400).json({ error: 'Thiếu dữ liệu entries từ Chrome Extension Bridge.' });
  }

  const rawKeywords = Array.isArray(keywords) && keywords.length > 0
    ? keywords
    : safeEntries.map((e) => e.keyword);
  const kwList = [...new Set(rawKeywords.map((k) => String(k || '').trim()).filter(Boolean))];
  if (kwList.length === 0) {
    return res.status(400).json({ error: 'Vui lòng cung cấp ít nhất 1 từ khóa hoặc link Shopee hợp lệ.' });
  }

  const numLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 5), 60);
  const sessionId = `bridge_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const outputPath = join(PROJECT_ROOT, 'shopee_scraped.json');
  let progressLog = `Đang tiếp nhận & lọc Zero Hallucination dữ liệu từ Chrome Extension Bridge (${safeEntries.length} mục tiêu)...\n`;

  scrapeState = {
    running: true,
    sessionId,
    status: 'running',
    engine: 'chrome_bridge',
    provider: 'chrome_extension',
    requestedKeywords: kwList,
    limit: numLimit,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    progress: progressLog,
    message: 'Đang kiểm duyệt dữ liệu & tải ảnh thật từ Shopee CDN...',
    error: null,
    configRequired: false,
    loginRequired: false,
    noNewData: false,
    count: 0,
    results: []
  };
  saveSessionSnapshot(scrapeState);

  try {
    const outcome = await processBridgeShopeePayloads({
      keywords: kwList,
      totalLimit: numLimit,
      entries: safeEntries,
      existingProducts: db.get('products') || [],
      imgDir: join(PROJECT_ROOT, 'public', 'products', 'shopee_live'),
      onProgress: (line) => {
        progressLog = (progressLog + String(line || '')).slice(-16000);
      }
    });

    const payload = {
      sessionId,
      crawledAt: new Date().toISOString(),
      requestedKeywords: kwList,
      limit: numLimit,
      provider: outcome.provider || 'chrome_extension',
      status: outcome.status,
      message: outcome.message,
      antiBotBlocked: Boolean(outcome.anti_bot_blocked),
      loginRequired: Boolean(outcome.login_required),
      configRequired: false,
      perKeywordCounts: outcome.per_keyword_counts || {},
      count: Array.isArray(outcome.products) ? outcome.products.length : 0,
      products: outcome.products || []
    };

    try {
      writeFileSync(outputPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch (writeErr) {
      console.warn(`[BridgeScraper][${sessionId}] Không thể ghi shopee_scraped.json:`, writeErr.message);
    }

    scrapeState.running = false;
    scrapeState.finishedAt = new Date().toISOString();
    scrapeState.progress = progressLog;
    applyScraperResultPayload(sessionId, kwList, numLimit, payload);

    db.logAudit(
      req.user?.id || 'admin',
      req.user?.name || 'Admin',
      req.user?.role || 'admin',
      'SHOPEE_BRIDGE_SCRAPE',
      sessionId,
      `Chrome Extension Bridge: ${scrapeState.count} sản phẩm cho ${JSON.stringify(kwList)} (${scrapeState.status})`
    );

    return res.json(scrapeState);
  } catch (err) {
    scrapeState.running = false;
    scrapeState.finishedAt = new Date().toISOString();
    scrapeState.status = 'failed';
    scrapeState.error = `Lỗi xử lý dữ liệu Chrome Extension Bridge: ${err.message}`;
    scrapeState.message = scrapeState.error;
    scrapeState.results = [];
    scrapeState.count = 0;
    scrapeState.progress = progressLog + `\n[ERROR] ${scrapeState.error}`;
    saveSessionSnapshot(scrapeState);
    return res.status(500).json({ error: scrapeState.error, sessionId });
  }
});

// Download packed Chrome Extension Bridge as ZIP (1-click install via chrome://extensions -> Load unpacked)
app.get('/api/shopee/extension.zip', (req, res) => {
  try {
    const zipBuffer = getChromeExtensionZipBuffer(join(PROJECT_ROOT, 'chrome-extension'));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="tiem-nha-nho-shopee-bridge.zip"');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(zipBuffer);
  } catch (err) {
    return res.status(500).json({ error: `Không thể đóng gói Chrome Extension: ${err.message}` });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    timestamp: new Date().toISOString(),
    persistence: db.getPersistenceInfo(),
    scrapingOptionB: {
      configured: getEffectiveScraperConfig().configured,
      activeProvider: getEffectiveScraperConfig().activeProvider,
      engine: (process.env.SCRAPER_ENGINE || 'node').trim().toLowerCase()
    },
    collections: {
      users: db.get('users').length,
      products: db.get('products').length,
      orders: db.get('orders').length,
      coupons: db.get('coupons').length,
      audit_logs: db.get('audit_logs').length
    }
  });
});

// Serve runtime downloaded product images (e.g. /products/shopee_live/*.webp) BEFORE dist catch-all
const PUBLIC_PRODUCTS_PATH = join(PROJECT_ROOT, 'public', 'products');
mkdirSync(PUBLIC_PRODUCTS_PATH, { recursive: true });
app.use('/products', express.static(PUBLIC_PRODUCTS_PATH));
app.use('/products', (req, res) => {
  res.status(404).end();
});

// Serve static frontend build if dist exists (hỗ trợ deploy 24/7 trên Render / Cloud Server)
const DIST_PATH = join(PROJECT_ROOT, 'dist');
if (existsSync(DIST_PATH)) {
  app.use(express.static(DIST_PATH));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(join(DIST_PATH, 'index.html'));
  });
}

// Start Server (sau khi đồng bộ dữ liệu Cloud nếu có cấu hình Upstash / Supabase)
await db.hydrateFromRemote();

const server = app.listen(PORT, () => {
  const persist = db.getPersistenceInfo();
  console.log(`🚀 [Backend Server] Database REST API running at http://localhost:${PORT} · Persistence: ${persist.mode} (durable=${persist.durable})`);
});

const gracefulFlushExit = async (signal) => {
  console.log(`[Backend Server] Received ${signal}, flushing remote DB...`);
  try {
    await db.flushRemote();
  } catch {
    // ignore flush error on shutdown
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on('SIGTERM', () => gracefulFlushExit('SIGTERM'));
process.on('SIGINT', () => gracefulFlushExit('SIGINT'));


