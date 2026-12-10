# THE HUNGRY NEST — Digital Loyalty Website

A complete, production-ready Node.js + Express + SQLite loyalty web application for **THE HUNGRY NEST**.

## Features Included
- **Exact Brand Identity**: Uses your original `public/logo.png` and exact business name **THE HUNGRY NEST**.
- **Customer Loyalty Card (`/`)**:
  - Customers scan the shop QR code (`/api/shop-qr.png`) with their normal phone camera.
  - Registers or reopens a customer card by name and normalized mobile number (prevents duplicate accounts).
  - Displays **10 golden spoon stamp slots** with animated golden spoon pop effects and Web Audio API chimes when a new stamp is added.
  - **Reward Rules**: 5 stamps = 1 FREE treat; 10 stamps = 2 FREE treats total.
  - Customers cannot add stamps themselves—only an authenticated admin can award stamps.
  - Includes a **FOLLOW US ON INSTAGRAM** button linking to `https://www.instagram.com/thehungarynest/`.
- **Owner Admin Dashboard (`/admin.html`)**:
  - Timing-safe session-authenticated login with rate limiting.
  - Live HTTPS phone camera QR scanner (`html5-qrcode`) + manual QR ID fallback.
  - Strict server-side **2.5-hour (150-minute) cooldown** between stamps per customer.
  - Customer profile modal showing full **visit history**, **total stamps**, **rewards earned**, **rewards redeemed**, and one-click **reward redemption**.
  - Printable Shop Counter QR code download.

## Quick Local Setup
Requires **Node.js 18+**.

1. Copy `.env.example` to `.env` and set strong values:
   - `SESSION_SECRET`: a long random string (32+ characters)
   - `ADMIN_USERNAME`: e.g. `owner`
   - `ADMIN_PASSWORD`: a strong private password
   - `NODE_ENV=development` (for local HTTP testing; use `production` on HTTPS)
2. Install dependencies:
   ```bash
   npm install
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open:
   - Customer site: `http://localhost:3000`
   - Owner dashboard: `http://localhost:3000/admin.html`

## Deploying to Production (HTTPS)
Camera QR scanning and secure session cookies require **HTTPS** in production.

1. Upload this project to a Node.js host with **persistent disk storage** (such as Render, Railway, Fly.io, or a VPS with PM2 + Nginx).
2. Set environment variables on your host:
   - `NODE_ENV=production`
   - `BASE_URL=https://your-live-domain.com`
   - `SESSION_SECRET=<long-random-secret>`
   - `ADMIN_USERNAME=owner`
   - `ADMIN_PASSWORD=<your-strong-password>`
   - `DB_FILE=/path/to/persistent-disk/hungry-nest.sqlite`
3. Run `npm install` and `npm start`.
4. Open `https://your-live-domain.com/admin.html`, sign in, and download the **Shop Counter QR Code** to print for your counter.
