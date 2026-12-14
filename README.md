# MaterialLoop

MaterialLoop is a circular-material marketplace that helps people pass useful leftovers to nearby makers and businesses. It includes a React/Vite client and an Express + SQLite API with JWT authentication, role-aware routes, image uploads, matching recommendations, stock-aware requests and confirmed exchange history.

## Requirements

- Node.js 18.18+ (Node 20 LTS recommended)
- npm 9+

## Setup

From the project root:

1. Install all workspace dependencies: `npm install`
2. Copy `server/.env.example` to `server/.env` and set a private `JWT_SECRET` for anything beyond local development.
3. Create the demo accounts and sample listings: `npm run seed --workspace server`
4. Start both the API and Vite frontend: `npm run dev`
5. Open http://localhost:5173. The API runs at http://localhost:4000.

For local development, SQLite is created at `server/data/materialloop.sqlite`; uploaded images are saved in `server/uploads/`. The first run of the API creates the database schema automatically. The seed command is safe to run more than once; it creates the eight sample materials only when the materials table is empty. Production uses Turso/libSQL so database records persist independently of the API host's filesystem.

## Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Seller | asha@materialloop.demo | seller123 |
| Seller | ravi@materialloop.demo | seller123 |
| Buyer | meera@materialloop.demo | buyer123 |
| Buyer | arjun@materialloop.demo | buyer123 |
| Admin | admin@materialloop.demo | admin12345 |

Seeded listings include **20 kg leftover teak wood**, in Good condition, in Chennai. Demo passwords are for local testing only.

## Try the complete exchange flow

1. Sign in as `asha@materialloop.demo` and open **My materials**. The Chennai wood listing starts with 20 kg; you can also create a fresh listing using the seller form.
2. Sign in as `meera@materialloop.demo`, open the wood listing and request 5 kg.
3. Sign back in as the seller, open **Incoming requests** and accept the request. The listing stock becomes 15 kg and buyer/seller contact information is unlocked for both parties.
4. Each party opens the accepted request and confirms the handover. Once both confirmations are recorded, the request becomes Completed and appears in **Exchange history** for both users.

A seller can instead counter-offer a quantity. The buyer can accept or decline that offer. Requests exceeding stock are rejected by the API, not just the UI.

## Intelligence and administration

- Material search/recommendations return a compatibility score based on category, quantity, condition, and location; category match has the strongest weight. Urgent listings receive a tie-break boost and are labelled in cards.
- Sellers can add a storage date and optional use-by date. Category-specific storage rules drive Fresh, Moderate, Urgent, and Expired priority. Admins can tune maximum storage and priority thresholds; categories with no maximum are never expired on age alone.
- Every material has a stable passport ID (`ML-000001` style), a public quality passport page, and an append-only material event history. Seller phone/email remains hidden until request acceptance.
- Seller **Demand insights** summarizes buyer searches and non-rejected requests by category. Buyer searches are recorded in the existing search-history table.
- Admin **Admin dashboard** supports filters, review queues, archive/deactivate/restore, permanent deletion for records without requests, and quality review. Archive/removal requires a reason and notifies the seller. Listings with request history can only be archived to preserve those records.
- Expired and quality-review-pending listings are excluded from buyer discovery and new requests. Multiple buyers may request the same listing; each accepted request atomically decrements current stock, so competing approvals cannot allocate more than remains.

The schema changes are additive and run automatically on startup; existing users, materials, and exchanges are retained. The demo admin membership is stored separately so the original buyer/seller role constraint does not need to be rebuilt. When switching an existing deployment to Turso, its existing SQLite records are not copied automatically; take a verified backup and plan an explicit migration before directing production traffic to a new empty database.

## Account settings and password recovery

- The signed-in sidebar switches between Buyer-only and Seller-only navigation. Profile and sign-out remain in the sidebar footer; Account Settings is shared.
- Account Settings supports editable profile fields, password-verified email/password changes, public display-name privacy, notification preferences, and account deletion. Account deletion anonymizes the user and pauses active listings while preserving request and exchange records. Accepted exchanges must be resolved first.
- Password reset uses one-time SHA-256-hashed tokens that expire after 60 minutes. Passwords are bcrypt-hashed, and changing/resetting a password invalidates existing JWT sessions.
- Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, and `FRONTEND_URL` on the API host to enable reset and notification email. Without SMTP, password-reset requests return an explicit unavailable error; no email is reported as sent.
- Email notification preferences are saved in SQLite and applied to in-app and email notifications. Email delivery itself remains disabled until SMTP is configured. MFA and a device-session listing are not implemented; password changes do revoke existing sessions.

## Useful commands

- `npm run dev` — run API and client together
- `npm run build` — build the production client
- `npm start` — run the API only
- `npm run seed --workspace server` — add demo data

To run the client and API separately, use `npm run dev --workspace client` and `npm run dev --workspace server` in separate terminals.

## Production deployment

Deploy the Vite frontend to Vercel and the Express API to Render Free with a Turso database. Do not deploy the API as a Vercel serverless function. Render Free has an ephemeral filesystem, so production startup refuses to use local SQLite and requires a remote Turso database.

1. Import this Git repository into Vercel and set the project root directory to `client`.
2. Use `client/vercel.json`: install `npm install`, build `npm run build`, output directory `dist`. It also rewrites client-side routes to the SPA entry point.
3. The production API URL is set in `client/.env.production`. In Vercel, set `VITE_API_URL` to the same API URL (`https://<api-host>/api`) for Production and Preview builds if you want to configure it in the dashboard.
4. Create a Turso database and generate an auth token. In Render's environment settings, set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`; also set a private `JWT_SECRET` of at least 32 characters. Do not commit or share these secrets. The included `render.yaml` declares these values as manually configured and keeps the service on the Free plan without a paid disk.
5. Before switching an existing deployment, back up its SQLite database and migrate it into Turso using a reviewed, one-time import process. No production or local records are automatically uploaded by this application, and this repository does not include credentials or perform a data import.
6. Set the API's `CLIENT_URL` to the exact deployed Vercel origin, for example `https://<project>.vercel.app`, then redeploy the API. Production will fail fast if the remote database URL is missing or points to a local `file:` database, preventing writes to ephemeral SQLite.
7. Redeploy the Vercel frontend after setting `VITE_API_URL`. Verify the deployed site, login, and API connectivity using the deployed URLs.
8. Uploaded images remain on Render's ephemeral filesystem. Use object storage or another persistent upload service if images must survive restarts; this is separate from the Turso database migration.

## API overview

- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- `GET /api/materials`, `GET /api/materials/:id`, `POST /api/materials`, `PUT /api/materials/:id`, `DELETE /api/materials/:id`
- `POST /api/search-history`, `GET /api/recommendations`
- `POST /api/requests`, `GET /api/requests`, `PATCH /api/requests/:id`
- `GET /api/dashboard`, `GET /api/exchanges`, `GET /api/health`
- `GET /api/materials/:id/passport`, `GET /api/notifications`, `PATCH /api/notifications/:id/read`
- `GET /api/seller/demand`
- `GET /api/admin/dashboard`, `GET /api/admin/materials`, `PATCH /api/admin/materials/:id`, `GET/PUT /api/admin/storage-rules`, `GET /api/admin/history`

Role checks and contact privacy are enforced server-side. Matching prioritizes category, then quantity sufficiency, condition and location. Image uploads are limited to 5 MB and common web image formats.
