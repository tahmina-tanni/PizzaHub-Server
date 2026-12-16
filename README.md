# PizzaHub Server

PizzaHub is a multi-vendor pizza ordering platform. Vendors publish menu items, an administrator approves them, and customers browse the public menu and place direct orders that vendors accept or reject. Vendors can upgrade to a paid **Premium** plan through Stripe.

This repository contains the **backend REST API**, built with Express and TypeScript on MongoDB. The [PizzaHub Client](https://github.com/tahmina-tanni/PizzaHub-Client) (Next.js) consumes it.

| | Link |
|---|---|
| Production API | https://pizzahub-server-flax.vercel.app |
| Health check | https://pizzahub-server-flax.vercel.app/health |
| Production website (client) | https://pizzahub-client-jade.vercel.app |
| Server repository | https://github.com/tahmina-tanni/PizzaHub-Server |
| Client repository | https://github.com/tahmina-tanni/PizzaHub-Client |

---

## Technology stack

| Area | Technology |
|---|---|
| Runtime / language | Node.js, TypeScript (ES modules) |
| Web framework | Express 5 |
| Database | MongoDB with Mongoose 9 (official `mongodb` driver for Better Auth) |
| Authentication | Better Auth (email/password, optional Google OAuth, JWT plugin) with `@better-auth/mongo-adapter` |
| Token verification | `jose` (remote JWKS) |
| Validation | Zod |
| Security | `helmet`, `cors`, `express-rate-limit` |
| Payments | Stripe (Vendor Premium subscriptions only) |
| Image hosting | ImgBB |
| Testing | Vitest, Supertest, `mongodb-memory-server` |
| Hosting | Vercel serverless function |

---

## Getting started

### Prerequisites

- Node.js 20 or newer and npm
- A MongoDB deployment that supports **transactions** (a replica set, e.g. MongoDB Atlas). Order creation, item deletion and the Free-plan limit all use multi-document transactions.

### Installation

```bash
npm install

# Windows
copy .env.example .env
# macOS / Linux
cp .env.example .env
```

Fill in the values locally, then start the server:

```bash
npm run dev        # http://localhost:5000
```

Create (or promote) the administrator account:

```bash
npm run seed       # uses ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_NAME
```

### Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start with auto-reload (`tsx watch src/index.ts`) |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server (`node dist/index.js`) |
| `npm run typecheck` | Type-check the source and the test project without emitting |
| `npm test` | Run the Vitest suite once |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run seed` | Create the admin user through Better Auth, or update an existing user's role to admin |

The test suite (15 files in `tests/`) runs against an in-memory MongoDB (`mongodb-memory-server`). It covers auth, menu, orders, profile, vendor, admin, media upload, vendor limits, subscriptions, subscription expiry, Stripe configuration, webhooks and schema rules. Stripe calls are replaced by a test double, so no network calls are made.

---

## Environment variables

Only variable **names** are listed. Never commit real values. They are validated at startup in `src/config/env.ts`.

| Variable | Required | Purpose |
|---|---|---|
| `NODE_ENV` | No (`development`) | `development`, `test` or `production` |
| `PORT` | No (`5000`) | HTTP port for local runs |
| `CLIENT_URL` | No (`http://localhost:3000`) | Public client origin; added to CORS/Better Auth trusted origins; used for Stripe redirect URLs |
| `BETTER_AUTH_URL` | No (`http://localhost:3000`) | Better Auth base URL; also the JWT **issuer** and **audience** |
| `BETTER_AUTH_TRUSTED_ORIGINS` | No | Comma-separated extra trusted origins |
| `MONGODB_URI` | **Yes** | MongoDB connection string |
| `BETTER_AUTH_SECRET` | **Yes** | Better Auth secret, at least 32 characters |
| `AUTH_JWKS_URL` | No | JWKS URL override; defaults to `${BETTER_AUTH_URL}/api/auth/jwks` |
| `AUTH_COOKIE_DOMAIN` | No | Shared cookie domain for split API/app hosts; leave empty for the same-origin setup |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | No | Google OAuth is enabled **only when both** are set |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` | Seed only | Admin account for `npm run seed` (password 8+ characters) |
| `IMGBB_API_KEY` | For uploads | ImgBB API key; without it uploads return `503 UPLOAD_NOT_CONFIGURED` |
| `STRIPE_SECRET_KEY` | For payments | Stripe secret key |
| `STRIPE_PREMIUM_PRICE_ID` | For payments | Stripe Price used for Premium checkout |
| `STRIPE_WEBHOOK_SECRET` | For payments | Webhook signing secret |

Stripe, ImgBB and Google OAuth are optional at startup. When their variables are missing the server still runs, and only the related endpoints respond with `503 …_NOT_CONFIGURED` (Google sign-in is simply not offered). This README does not confirm whether Google OAuth or Stripe is configured in the production environment; check the deployment's environment settings.

---

## Project structure

```
api/index.mjs              # Vercel serverless entry: connects to MongoDB, then serves dist/app.js
src/
├── index.ts               # Local entry: connect DB, listen on PORT, graceful shutdown
├── app.ts                 # Express app: middleware order and route mounting
├── config/                # env.ts (Zod-validated env), constants.ts (roles, statuses, limits)
├── lib/                   # auth.ts (Better Auth), jwt.ts (JWKS verify), db.ts, stripe.ts, cookies.ts, errors.ts
├── middleware/            # require-auth.ts, require-role.ts, error-handler.ts
├── models/                # user, menu-item, order, transaction (Mongoose)
├── routes/                # menu, orders, profile, vendor, admin, webhook routers
├── services/              # Business logic (menu, orders, moderation, limits, media, subscriptions, webhooks)
└── scripts/seed.ts        # Admin seed
tests/                     # Vitest + Supertest integration tests
```

---

## Data model

### The four business collections

| Collection | Model | Key fields |
|---|---|---|
| `users` | `UserModel` | `name`, `email`, `role` (`customer` / `vendor` / `admin`), `isBlocked`, `businessName`, `location`, `subscriptionPlan` (`free` / `premium`), `subscriptionExpiresAt`, `stripeCustomerId`, `stripeSubscriptionId` |
| `menuItems` | `MenuItemModel` | `vendorId`, `name`, `description`, `price`, `category`, `location`, `imageUrl`, `approvalStatus` (`pending` / `approved` / `rejected`), `isAvailable`, `rejectionReason`, `approvedAt` |
| `orders` | `OrderModel` | `customerId`, `vendorId`, `itemId`, `deliveryDate`, `deliveryAddress`, `message`, `status` (`pending` / `accepted` / `rejected` / `cancelled`), `acceptedAt`, `rejectedAt`, `cancelledAt` |
| `transactions` | `TransactionModel` | `vendorId`, `type` (`subscription`), `plan`, `amount`, `currency` (default `BDT`), `status` (`pending` / `succeeded` / `failed` / `refunded`), `stripeSessionId`, `stripePaymentIntentId`, `stripeSubscriptionId`, `stripeEventId`, `paidAt` |

- **`users` is owned by Better Auth.** `UserModel` is a business view of the same collection. It doesn't create the collection or manage its indexes, so there is only ever one identity store. Better Auth also keeps its own session, account and key data.
- **Menu status** shown in the UI comes from two stored fields:
  `pending` / `rejected` = `approvalStatus`; `approved` = approved **and** available; `inactive` = approved **and not** available.
- **Important indexes:**
  - `orders` has a partial unique index (`customerId`, `itemId`, `deliveryDate`) for `pending`/`accepted` orders, so a customer can't hold two active orders for the same item on the same day.
  - `transactions` has unique `stripeSessionId` and `stripeEventId`, which make webhook processing idempotent.
- **Menu categories:** `classic-pizza`, `vegetarian-pizzas`, `meat-lovers`, `gourmet-pizza`, `sides`, `beverages-desserts`.

---

## Request pipeline (middleware flow)

Defined in `src/app.ts`, in this order:

1. **`trust proxy`** enabled; `x-powered-by` disabled.
2. **Helmet** sets secure HTTP headers.
3. **CORS** allows only the trusted origins (`CLIENT_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`), with credentials.
4. **Rate limiting** on `/api`: 300 requests per 15 minutes per client (turned off in tests).
5. **Better Auth handler** on `/api/auth/*` and the **Stripe webhook router** on `/api/webhooks`. Both are mounted *before* the JSON parser because they need the raw request body.
6. **`express.json({ limit: "1mb" })`**.
7. **Routes**: `/health`, `/api/me`, `/api/menu`, `/api/orders`, `/api/profile`, `/api/vendor`, `/api/admin`.
8. **Per-router authentication and authorization**: `requireAuth`, then `requireRole(...)`.
9. **Validation**: request bodies and query strings are parsed with Zod schemas inside each route.
10. **`notFoundHandler`**, then **`errorHandler`**. The error handler turns errors into a consistent JSON shape:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "…", "details": [ … ] } }
```

| Error source | Response |
|---|---|
| Zod validation failure | `400 VALIDATION_ERROR` with field paths |
| `AppError` (business rule) | Its own status and code, e.g. `409 FREE_ITEM_LIMIT_REACHED` |
| Body too large | `413 IMAGE_TOO_LARGE` |
| Mongoose validation / invalid ObjectId | `400 VALIDATION_ERROR` / `400 INVALID_ID` |
| Duplicate key | `409 DUPLICATE_RECORD` |
| Anything else | `500 INTERNAL_ERROR` (details logged on the server only) |

---

## Authentication and JWT verification

1. **Better Auth** (`src/lib/auth.ts`) provides email/password sign-up and sign-in (8–128 character passwords) and 7-day sessions. Google sign-in is added only when Google credentials are configured.
2. **Sign-up** lets users choose only `customer` or `vendor`. `isBlocked`, `subscriptionPlan` and `subscriptionExpiresAt` can't be set by the client. Admins are created with `npm run seed`.
3. Session cookies use the prefix `pizzahub`. They are `HttpOnly`, `SameSite=Lax`, and `Secure` in production. In the primary deployment the client proxies `/api/*`, so the cookie stays host-only on the client domain.
4. The **Better Auth JWT plugin** issues 1-hour access tokens (issuer and audience = `BETTER_AUTH_URL`) that carry `email`, `name`, `role` and `isBlocked`. The keys are published at `/api/auth/jwks`.
5. The client sends the token as `Authorization: Bearer <token>`.
6. **`requireAuth`** verifies the token's signature, issuer and audience against the remote JWKS with `jose`. It then **re-reads the user from MongoDB on every request**, so role changes and blocks apply immediately:
   - Missing or invalid token → `401 UNAUTHENTICATED` / `401 INVALID_TOKEN`
   - Deleted user → `401 USER_NOT_FOUND`
   - Blocked user → `403 USER_BLOCKED`
   - An expired Premium vendor is downgraded to Free during this check.
7. **`requireRole(...roles)`** returns `403 FORBIDDEN` when the user's role is not allowed.

---

## API reference

Access levels: **Public** (no token), **Auth** (any signed-in, non-blocked user), **Customer**, **Vendor**, **Admin**, **Stripe** (signature-verified webhook).

Common list parameters: `page` (default `1`), `limit` (maximum shown per route), `sort` = `newest` | `price_asc` | `price_desc`, and `search` (up to 120 characters).

### System and authentication

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/health` | Public | Service status and database connection state |
| ALL | `/api/auth/*` | Public | Better Auth endpoints (sign-up, sign-in, sign-out, session, token, JWKS, social sign-in) |
| GET | `/api/me` | Auth | The authenticated user as resolved from the database |

### Menu

| Method | Path | Access | Query / body |
|---|---|---|---|
| GET | `/api/menu` | Public | Query: `search`, `category`, `location`, `sort`, `page`, `limit` (default 12, max 48) |
| GET | `/api/menu/:id` | Auth | One public menu item |

The public list returns **only** items that are approved, available, and from vendors who aren't blocked. `search` matches the item name. `location` matches the item location, or the vendor location when the item has none.

### Customer orders and profile

| Method | Path | Access | Query / body |
|---|---|---|---|
| POST | `/api/orders` | Customer | Body: `itemId`, `deliveryDate`, `deliveryAddress` (5–500 chars), `message?` (≤ 1000 chars) |
| GET | `/api/orders` | Customer | Query: `page`, `limit` (default 20, max 50) |
| GET | `/api/orders/:id` | Customer | Own order with status timeline |
| PATCH | `/api/orders/:id/cancel` | Customer | Cancels an own **pending** order |
| GET | `/api/profile` | Customer | Customer profile |
| PATCH | `/api/profile` | Customer | Body: `name` (2–80 chars) |

### Vendor

| Method | Path | Access | Query / body |
|---|---|---|---|
| GET | `/api/vendor/overview` | Vendor | Dashboard statistics |
| GET | `/api/vendor/profile` | Vendor | Vendor profile |
| PATCH | `/api/vendor/profile` | Vendor | Body (optional fields): `name`, `businessName`, `location`, `image` (ImgBB URL) |
| POST | `/api/vendor/uploads` | Vendor | Raw image body; `Content-Type` `image/jpeg`, `image/png` or `image/webp`; max 4 MB |
| GET | `/api/vendor/menu` | Vendor | Query: `status` (`all`/`pending`/`approved`/`inactive`/`rejected`), `search`, `sort`, `page`, `limit` (default 12, max 48) |
| POST | `/api/vendor/menu` | Vendor | Body: `name` (2–120), `description` (10–2000), `price` (≥ 1), `category`, `location` (2–120), `imageUrl` (ImgBB URL) |
| GET | `/api/vendor/menu/:id` | Vendor | Own menu item |
| PATCH | `/api/vendor/menu/:id` | Vendor | Any subset of the create fields; sends the item back to `pending` |
| PATCH | `/api/vendor/menu/:id/availability` | Vendor | Body: `isAvailable` (boolean); approved items only |
| DELETE | `/api/vendor/menu/:id` | Vendor | Deletes an own item with no order history (`204`) |
| GET | `/api/vendor/orders` | Vendor | Query: `status` (`all`/`pending`/`accepted`/`rejected`/`cancelled`), `page`, `limit` (default 20, max 50) |
| GET | `/api/vendor/orders/:id` | Vendor | One order received by this vendor |
| PATCH | `/api/vendor/orders/:id/status` | Vendor | Body: `status` = `accepted` \| `rejected` |
| GET | `/api/vendor/subscription` | Vendor | Plan, expiry, active item count, Premium price and recent transactions |
| POST | `/api/vendor/subscription/checkout` | Vendor | Creates a Stripe Checkout Session; returns `checkoutUrl` and `sessionId` |
| POST | `/api/vendor/subscription/checkout/cancel` | Vendor | Body: `sessionId`; releases an own pending checkout |

### Admin

| Method | Path | Access | Query / body |
|---|---|---|---|
| GET | `/api/admin/overview` | Admin | Platform statistics |
| GET | `/api/admin/users` | Admin | Query: `search`, `role` (`all`/`customer`/`vendor`/`admin`), `status` (`all`/`active`/`blocked`), `page`, `limit` (default 12, max 50) |
| PATCH | `/api/admin/users/:id/block` | Admin | Body: `isBlocked` (boolean); an admin can't block their own account |
| GET | `/api/admin/menu` | Admin | Query: `status`, `category`, `search`, `sort`, `page`, `limit` (default 12, max 50) |
| PATCH | `/api/admin/menu/:id/approve` | Admin | Approves an item |
| PATCH | `/api/admin/menu/:id/reject` | Admin | Body: `reason` (3–500 chars); pending items only |
| PATCH | `/api/admin/menu/:id/status` | Admin | Body: `status` = `approved` \| `inactive` \| `rejected` \| `pending`, `reason` (required for `rejected`) |
| DELETE | `/api/admin/menu/:id` | Admin | Deletes an item with no order history (`204`) |
| GET | `/api/admin/transactions` | Admin | Query: `status` (`all`/`pending`/`succeeded`/`failed`/`refunded`), `search`, `page`, `limit` (default 12, max 50) |

### Webhooks

| Method | Path | Access | Description |
|---|---|---|---|
| POST | `/api/webhooks/stripe` | Stripe | Raw JSON body verified with the `stripe-signature` header |

---

## Business rules

### Menu approval workflow

```
vendor creates/edits ──► pending ──(admin approve)──► approved (+ available) ──► public menu
                            │                              │  ▲
                            └──(admin reject + reason)──► rejected   (vendor/admin toggle)
                                                           ▼  │
                                                        inactive
```

- New items start as **pending**. **Any edit** by the vendor returns the item to pending and clears the approval.
- Only pending items can be rejected, and a reason is required. Rejected items are always made unavailable.
- Only **approved** items can be activated or deactivated by the vendor.
- Items that any order refers to can't be deleted (`409 ITEM_HAS_ORDER_HISTORY`); mark them inactive or rejected instead. Deletion and order creation lock the same item document inside a transaction, so they can't race.

### Vendor item limits (Free vs Premium)

- **Free** vendors may have at most **3 active** (approved + available) items. **Premium** vendors have no limit.
- If an admin approves a 4th item for a Free vendor, the approval succeeds but the item is stored as **approved + inactive**.
- Activating a 4th item, or an admin setting status `approved` beyond the limit, returns `409 FREE_ITEM_LIMIT_REACHED`.
- Limit checks run in a MongoDB transaction that also writes to the vendor document, so concurrent requests can't go over the limit.
- When Premium **expires or is cancelled**, the vendor is downgraded to Free. The 3 most recently approved active items stay active and older ones become inactive. This runs on the next authenticated request, public menu listing, checkout or relevant webhook.

### Order lifecycle

```
placed ──► pending ──► accepted   (vendor)
              ├──────► rejected   (vendor)
              └──────► cancelled  (customer, only while pending)
```

- Only customers can order, and only approved, available items from vendors who aren't blocked. Vendors can't order their own items.
- The delivery date can't be in the past.
- A customer can hold only one pending/accepted order for the same item on the same delivery date (`409 DUPLICATE_ORDER`).
- A pending order can be decided once. Concurrent accept/reject requests can't both succeed (`409 ORDER_ALREADY_DECIDED`).
- Each status change records a timestamp (`acceptedAt`, `rejectedAt`, `cancelledAt`), which the order timeline uses.
- Orders are not paid online; Stripe is used for vendor subscriptions only.

---

## ImgBB image upload

1. The client sends the raw image bytes to `POST /api/vendor/uploads` with the image MIME type as `Content-Type`.
2. The server checks the type (`image/jpeg`, `image/png` or `image/webp` → otherwise `415`), that the body isn't empty (`400`) and the 4 MB limit (`413`).
3. The server uploads the file to `https://api.imgbb.com/1/upload` with `IMGBB_API_KEY` (15-second timeout). **The key never reaches the browser.**
4. The hosted HTTPS URL is returned (`201 { image: { url } }`). Provider failures become a generic `502 IMAGE_UPLOAD_FAILED`.
5. Menu item `imageUrl` and vendor profile `image` fields accept **only HTTPS URLs on `i.ibb.co`**, so images must be uploaded through this endpoint.

---

## Stripe Vendor Premium subscription

### Checkout

1. The vendor calls `POST /api/vendor/subscription/checkout`.
2. The server checks that the vendor exists, isn't blocked and isn't already Premium. It refuses to start a second checkout while one from the last 30 minutes is still open (`409 PENDING_CHECKOUT_EXISTS`).
3. It loads `STRIPE_PREMIUM_PRICE_ID` from Stripe. A **recurring** price creates a `subscription` mode session; a one-time price creates a `payment` mode session that grants **30 days** of Premium.
4. A Checkout Session is created with success and cancel URLs under `${CLIENT_URL}/dashboard/vendor/subscription/…`, and a **pending** transaction is recorded.
5. The client redirects the vendor to the Stripe-hosted Checkout page. The server never handles card details.

### Webhook (`POST /api/webhooks/stripe`)

The route reads the raw body (mounted before `express.json()`) and verifies the `stripe-signature` header with `STRIPE_WEBHOOK_SECRET`. A missing or invalid signature returns `400`.

| Stripe event | Effect |
|---|---|
| `checkout.session.completed`, `checkout.session.async_payment_succeeded` | Transaction → `succeeded`; vendor → `premium` with expiry (subscription period end, or 30 days for one-time payments) |
| `checkout.session.async_payment_failed`, `checkout.session.expired` | Pending transaction → `failed` |
| `invoice.paid`, `invoice.payment_succeeded` | Renewal recorded; Premium expiry extended |
| `invoice.payment_failed` | Failed renewal transaction recorded |
| `customer.subscription.updated`, `customer.subscription.deleted` | Expiry updated, or vendor downgraded to Free with item limit enforced |
| `charge.refunded` | Transaction → `refunded`; vendor downgraded to Free |
| any other event | Acknowledged with `handled: false` |

Each Stripe event ID is stored on its transaction under a unique index, so **re-delivered events are processed only once**.

---

## Deployment

- The server is deployed to **Vercel** as one serverless function (`api/index.mjs`, maximum duration 30 s).
- `vercel.json` runs `npm run build` and rewrites every path to that function. The function connects to MongoDB (the connection is reused between calls) and serves the compiled Express app from `dist/`.
- Production environment variables are set in the Vercel project settings, not in the repository.
- The Stripe webhook endpoint for a deployment is `https://<server-host>/api/webhooks/stripe`.
- The client reaches the API through its own `/api/*` rewrite (`API_ORIGIN`), so browsers talk to the client origin only.
- Health check: `GET /health` returns:

```json
{ "status": "ok", "service": "pizzahub-server", "database": "connected" }
```
