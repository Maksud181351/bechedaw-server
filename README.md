# Bechedaw.com — Community Buy & Sell Marketplace

Two repos in one folder: `client/` (Next.js + BetterAuth) and `server/` (Express + MongoDB).

- **Live site:** https://bechedaw-client-alpha.vercel.app
- **Live API:**  https://bechedaw-server-sable.vercel.app/
- **Client repo / Server repo:** https://github.com/Maksud181351/bechedaw-client , https://github.com/Maksud181351/bechedaw-server
## Test credentials (created by `npm run seed`)
| Role | Email | Password |
|---|---|---|
| Admin | admin@bechedaw.com | Admin123 |
| Seller (approved) | seller@bechedaw.com | Seller123 |
| User | user@bechedaw.com | User1234 |

## Architecture
- **Auth:** BetterAuth runs inside the Next.js app (email/password, optional Google), stores data in MongoDB (`users` collection). The JWT plugin issues tokens; Express verifies them against `/api/auth/jwks` and re-loads the user so role/ban changes apply instantly.
- **Roles:** `user`, `seller` (pending/approved/rejected), `admin`. Role is forced server-side at sign-up (never trusted from the client). Admin is seeded.
- **Collections:** users, categories, listings, orders, payments, reviews, notifications, sellerApplications.
- **Payments:** Stripe Checkout. Amount is read from the DB; `/api/payments/callback` retrieves the session from Stripe, checks status and amount, claims the listing atomically (no double-sell, auto-refund on a race), and is idempotent (unique `transactionId`).
- **Challenge 1 – AI assistant:** `POST /api/ai/chat`. Backend retrieves real approved listings from MongoDB, passes only those to Gemini, and returns cards only for listings the model actually named. Key stays server-side.
- **Challenge 2 – Search:** `GET /api/listings` does search, category, price range, condition, location, sort and pagination in MongoDB.
- **Challenge 3 – JWT + RBAC:** `verifyJWT`, `requireRole`, `requireApprovedSeller` middleware; pending sellers get 403 on seller APIs.
- **Challenge 4 – Analytics:** `$group/$lookup/$dateToString` pipelines in `/api/seller/stats`, `/api/admin/stats`, `/api/me/stats`, rendered with Recharts.

## Local setup
```bash
# 1. server
cd server && cp .env.example .env   # fill values
npm install && npm run dev
# 2. client
cd ../client && cp .env.example .env.local
npm install && npm run dev
# 3. seed (client must be running; creates admin/seller/user, categories, 12 listings)
cd ../server && npm run seed
```

## Deploy (Vercel)
1. Push `client/` and `server/` as two GitHub repos (commit often: 20+ client, 12+ server).
2. **Server project** (root = server): set env vars from `.env.example`. `AUTH_URL` and `CLIENT_URL` = client URL; `SERVER_URL` = this server's URL.
3. **Client project** (root = client): set `BETTER_AUTH_SECRET` (random 32+ chars), `BETTER_AUTH_URL` and `NEXT_PUBLIC_APP_URL` = client URL, `NEXT_PUBLIC_API_URL` = server URL, `MONGODB_URI`, `DB_NAME`.
4. MongoDB Atlas: allow network access from anywhere (0.0.0.0/0) for Vercel.
5. Stripe: use test keys; test card `4242 4242 4242 4242`. If your account cannot charge in BDT, set `STRIPE_CURRENCY=usd`.
6. Run `npm run seed` locally with the production `MONGODB_URI` and `AUTH_URL` pointing at the live client.
7. Check the checklist: refresh on `/dashboard/*`, login on the live URL, a full test payment, Google login (add the Vercel domain to Firebase/Google authorised origins).

## Known notes
- Images are uploaded through the server to ImgBB (`IMGBB_API_KEY`).
- `GEMINI_MODEL` is configurable in case Google retires a model name.
