const express = require("express");
const session = require("express-session");
const Database = require("better-sqlite3");
const QRCode = require("qrcode");
const crypto = require("crypto");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const EXPLICIT_BASE_URL = (process.env.BASE_URL || "").replace(/\/$/, "");
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "owner";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const COOLDOWN_MS = 150 * 60 * 1000; // 2.5 hours in milliseconds

if (!ADMIN_PASSWORD) {
  console.error("ERROR: Set ADMIN_PASSWORD in your environment before starting.");
  process.exit(1);
}
if (!process.env.SESSION_SECRET) {
  console.error("ERROR: Set SESSION_SECRET in your environment before starting.");
  process.exit(1);
}

// Trust reverse proxy (Render, Railway, Fly.io, Nginx) so secure cookies & req.protocol work over HTTPS
app.set("trust proxy", 1);

const db = new Database(process.env.DB_FILE || path.join(__dirname, "hungry-nest.sqlite"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stamps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  admin_name TEXT NOT NULL,
  FOREIGN KEY(customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id TEXT NOT NULL,
  milestone INTEGER NOT NULL,
  claimed_at TEXT NOT NULL,
  admin_name TEXT NOT NULL,
  FOREIGN KEY(customer_id) REFERENCES customers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_stamps_customer ON stamps(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rewards_customer ON rewards(customer_id, claimed_at);
`);

// Security headers
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

app.use(express.json({ limit: "32kb" }));
app.use(express.urlencoded({ extended: false, limit: "32kb" }));
app.use(session({
  name: "thn_admin_sid",
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 8 * 60 * 60 * 1000
  }
}));

app.use(express.static(path.join(__dirname, "public")));

// Simple in-memory login rate limiter (max 10 failed attempts per 15 min per IP)
const loginAttempts = new Map();
function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) return true;
  return entry.count < 10;
}
function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}
function clearLoginFailures(ip) {
  loginAttempts.delete(ip);
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  // Normalize 10-digit local numbers or 12-digit +91 numbers consistently to prevent duplicates
  if (digits.length === 12 && digits.startsWith("91")) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith("0")) {
    return digits.slice(1);
  }
  return digits.slice(0, 15);
}

function maskPhone(phone) {
  if (!phone || phone.length < 4) return "****";
  return "*".repeat(Math.max(4, phone.length - 4)) + phone.slice(-4);
}

function getBaseUrl(req) {
  if (EXPLICIT_BASE_URL) return EXPLICIT_BASE_URL;
  return `${req.protocol}://${req.get("host")}`;
}

function adminOnly(req, res, next) {
  if (!req.session || !req.session.admin) {
    return res.status(401).json({ error: "Admin login required." });
  }
  next();
}

function customerSummary(id, includePrivate = false) {
  const c = db.prepare("SELECT id, name, phone, created_at FROM customers WHERE id = ?").get(id);
  if (!c) return null;

  const stampRow = db.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM stamps WHERE customer_id = ?").get(id);
  const claimedCount = db.prepare("SELECT COUNT(*) AS n FROM rewards WHERE customer_id = ?").get(id).n;

  const stampCount = stampRow.n;
  const lastStamp = stampRow.last;
  const rewardsEarned = Math.floor(stampCount / 5);
  const rewardsAvailable = Math.max(0, rewardsEarned - claimedCount);

  // 10-slot card cycle: 0..10 (when 10, 20, etc., show 10/10 until next stamp starts new card)
  const cardSlotCount = stampCount === 0 ? 0 : (stampCount % 10 === 0 ? 10 : stampCount % 10);
  const cardNumber = stampCount === 0 ? 1 : Math.floor((stampCount - 1) / 10) + 1;

  let cooldownRemainingMs = 0;
  if (lastStamp) {
    const elapsed = Date.now() - new Date(lastStamp).getTime();
    cooldownRemainingMs = Math.max(0, COOLDOWN_MS - elapsed);
  }

  const base = {
    id: c.id,
    name: c.name,
    maskedPhone: maskPhone(c.phone),
    createdAt: c.created_at,
    stampCount,
    cardSlotCount,
    cardNumber,
    lastStamp,
    cooldownRemainingMs,
    rewardsEarned,
    rewardsClaimed: claimedCount,
    rewardsAvailable
  };

  if (includePrivate) {
    base.phone = c.phone;
    base.visitHistory = db.prepare(
      "SELECT id, created_at, admin_name FROM stamps WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50"
    ).all(id);
    base.rewardHistory = db.prepare(
      "SELECT id, milestone, claimed_at, admin_name FROM rewards WHERE customer_id = ? ORDER BY claimed_at DESC LIMIT 50"
    ).all(id);
  }

  return base;
}

app.get("/api/status", (req, res) => {
  res.json({ ready: true, brand: "THE HUNGRY NEST" });
});

// Customer registration / lookup (prevents duplicate accounts via normalized phone)
app.post("/api/customer/register", (req, res) => {
  const name = String(req.body.name || "").trim().replace(/\s+/g, " ").slice(0, 80);
  const phone = normalizePhone(req.body.phone);

  if (!name || name.length < 2) {
    return res.status(400).json({ error: "Please enter your name (at least 2 characters)." });
  }
  if (!phone || phone.length < 8 || phone.length > 15) {
    return res.status(400).json({ error: "Please enter a valid mobile number (8 to 15 digits)." });
  }

  let existing = db.prepare("SELECT id FROM customers WHERE phone = ?").get(phone);
  let isNew = false;

  if (!existing) {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO customers (id, name, phone, created_at) VALUES (?, ?, ?, ?)")
      .run(id, name, phone, new Date().toISOString());
    existing = { id };
    isNew = true;
  } else {
    db.prepare("UPDATE customers SET name = ? WHERE id = ?").run(name, existing.id);
  }

  const baseUrl = getBaseUrl(req);
  res.json({
    isNew,
    customer: customerSummary(existing.id, false),
    cardUrl: `${baseUrl}/card.html?id=${encodeURIComponent(existing.id)}`
  });
});

// Public customer card endpoint (requires unguessable UUID; does not expose full phone or admin details)
app.get("/api/customer/:id", (req, res) => {
  const c = customerSummary(req.params.id, false);
  if (!c) return res.status(404).json({ error: "Customer loyalty card not found." });
  res.json(c);
});

// Admin authentication
app.post("/api/admin/login", (req, res) => {
  const ip = req.ip || "unknown";
  if (!checkLoginRateLimit(ip)) {
    return res.status(429).json({ error: "Too many failed login attempts. Please wait 15 minutes." });
  }

  const user = String(req.body.username || "").trim();
  const pass = String(req.body.password || "");

  if (!safeEqual(user, ADMIN_USERNAME) || !safeEqual(pass, ADMIN_PASSWORD)) {
    recordLoginFailure(ip);
    return res.status(401).json({ error: "Incorrect username or password." });
  }

  clearLoginFailures(ip);
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: "Could not start session." });
    req.session.admin = { username: user };
    res.json({ ok: true, username: user });
  });
});

app.post("/api/admin/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("thn_admin_sid");
    res.json({ ok: true });
  });
});

app.get("/api/admin/me", (req, res) => {
  res.json({ admin: (req.session && req.session.admin) || null });
});

app.get("/api/admin/summary", adminOnly, (req, res) => {
  const customers = db.prepare("SELECT COUNT(*) AS n FROM customers").get().n;
  const stamps = db.prepare("SELECT COUNT(*) AS n FROM stamps").get().n;
  const redeemed = db.prepare("SELECT COUNT(*) AS n FROM rewards").get().n;
  const pendingRewards = db.prepare(`
    SELECT COALESCE(SUM(MAX(0, (s_cnt / 5) - r_cnt)), 0) AS n FROM (
      SELECT c.id,
        (SELECT COUNT(*) FROM stamps s WHERE s.customer_id = c.id) AS s_cnt,
        (SELECT COUNT(*) FROM rewards r WHERE r.customer_id = c.id) AS r_cnt
      FROM customers c
    )
  `).get().n;

  res.json({ customers, stamps, redeemed, pendingRewards });
});

app.get("/api/admin/customers", adminOnly, (req, res) => {
  const rows = db.prepare("SELECT id FROM customers ORDER BY created_at DESC").all();
  res.json(rows.map((x) => customerSummary(x.id, true)));
});

app.get("/api/admin/customer/:id", adminOnly, (req, res) => {
  const c = customerSummary(req.params.id, true);
  if (!c) return res.status(404).json({ error: "Customer not found." });
  res.json(c);
});

// Admin-only stamp addition with strict server-side 2.5-hour (150-minute) cooldown
app.post("/api/admin/stamp", adminOnly, (req, res) => {
  const id = String(req.body.customerId || "").trim();
  const c = customerSummary(id, true);
  if (!c) return res.status(404).json({ error: "Customer QR is not recognized." });

  if (c.cooldownRemainingMs > 0) {
    const waitMinutes = Math.ceil(c.cooldownRemainingMs / 60000);
    return res.status(429).json({
      error: `This customer already received a stamp recently. Next stamp allowed in ${waitMinutes} minute(s).`,
      waitMinutes
    });
  }

  db.prepare("INSERT INTO stamps (customer_id, created_at, admin_name) VALUES (?, ?, ?)")
    .run(id, new Date().toISOString(), req.session.admin.username);

  res.json({ ok: true, customer: customerSummary(id, true) });
});

// Admin-only reward redemption
app.post("/api/admin/reward/claim", adminOnly, (req, res) => {
  const id = String(req.body.customerId || "").trim();
  const c = customerSummary(id, true);
  if (!c) return res.status(404).json({ error: "Customer not found." });
  if (c.rewardsAvailable < 1) {
    return res.status(400).json({ error: "No reward is currently available to redeem." });
  }

  const milestone = (c.rewardsClaimed + 1) * 5;
  db.prepare("INSERT INTO rewards (customer_id, milestone, claimed_at, admin_name) VALUES (?, ?, ?, ?)")
    .run(id, milestone, new Date().toISOString(), req.session.admin.username);

  res.json({ ok: true, customer: customerSummary(id, true) });
});

// Printable shop QR code pointing to homepage
app.get("/api/shop-qr.png", async (req, res) => {
  try {
    const url = `${getBaseUrl(req)}/`;
    const data = await QRCode.toBuffer(url, {
      width: 600,
      margin: 2,
      color: { dark: "#173d2d", light: "#ffffff" }
    });
    res.type("png").send(data);
  } catch (e) {
    res.status(500).send("Could not generate shop QR code.");
  }
});

// Personal customer QR code encoding customer UUID
app.get("/api/customer-qr/:id.png", async (req, res) => {
  const c = db.prepare("SELECT id FROM customers WHERE id = ?").get(req.params.id);
  if (!c) return res.status(404).send("Customer not found.");
  try {
    const data = await QRCode.toBuffer(c.id, {
      width: 500,
      margin: 2,
      color: { dark: "#173d2d", light: "#ffffff" }
    });
    res.type("png").send(data);
  } catch (e) {
    res.status(500).send("Could not generate customer QR code.");
  }
});

app.listen(PORT, () => {
  console.log(`THE HUNGRY NEST running on port ${PORT} (${EXPLICIT_BASE_URL || `http://localhost:${PORT}`})`);
});
