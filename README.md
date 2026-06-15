# CloudNest — Storage Provider Connection Module

This adds the piece that was **missing from the Emergent build**: a way to
actually *connect* MEGA and Google Drive accounts (your screenshots showed
usage bars for both, but no "Connect account" UI or backend support for it).

## What's in here

```
backend/
  storage_providers_schema.sql   - DB table for connected accounts (run this in PostgreSQL)
  encryption.js                  - AES-256-GCM helpers to encrypt MEGA passwords / Google tokens
  megaProvider.js                - MEGA login, quota, upload, download (via megajs)
  googleDriveProvider.js         - Google Drive OAuth, quota, upload, download
  storageRouter.js                - Picks MEGA or Google Drive for each upload based on free space
  routes/storageProviders.js     - API: list/connect/disconnect/sync providers (requires login)
  routes/storageGoogleCallback.js - API: public OAuth redirect handler (no login required)
  routes/files.js                 - Example upload/download routes using the router
  .env.example                    - New environment variables needed

frontend/
  storage_providers_screen.dart  - Flutter screen: "Storage providers" with Connect buttons
```

## How it fixes your screenshots

In your Profile screen, "Storage providers" showed:
```
MEGA          1011 KB of 20.0 GB
Google Drive  0 B of 15.0 GB
```
...but there was no way to *connect* a real account — those numbers were
likely hardcoded/placeholder. `storage_providers_screen.dart` replaces that
static card with:

- A list of connected accounts (real usage from MEGA/Google APIs)
- **"Connect MEGA account"** — opens a dialog asking for email + password,
  verifies them against MEGA's servers, and saves them (encrypted)
- **"Connect Google Drive"** — opens Google's OAuth consent screen; after
  the user approves, the backend stores the access/refresh tokens
- A "Reconnect" prompt if MEGA ever invalidates the session
- "Disconnect" (blocked if the account still holds files)

## Setup steps

### 1. Database
Run `backend/storage_providers_schema.sql` against your PostgreSQL database.
If `storage_providers` already exists from the Emergent build, use the
commented `ALTER TABLE` statements instead of `CREATE TABLE`.

### 2. Install dependencies
```bash
cd backend
npm install megajs googleapis
```
(`pg`, `express`, `jsonwebtoken`, `bcrypt` should already be installed from
the Emergent build.)

### 3. Environment variables
Copy `.env.example` values into your existing `backend/.env`:
- Generate `ENCRYPTION_KEY`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- Get `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` from
  [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
  (OAuth 2.0 Client ID, type "Web application", enable the Drive API)
- Set `GOOGLE_REDIRECT_URI` to your backend's public URL +
  `/api/storage/google/callback`

### 4. Wire up routes in `server.js`
```js
const authenticateJWT = require('./middleware/auth'); // your existing JWT middleware

// Public — Google redirects here without auth headers
app.use('/api/storage', require('./routes/storageGoogleCallback'));

// Protected — everything else
app.use('/api/storage', authenticateJWT, require('./routes/storageProviders'));
app.use('/api/files', authenticateJWT, require('./routes/files'));
```

### 5. Flutter app
- Copy `storage_providers_screen.dart` into `lib/screens/`
- Add a "Storage providers" item in your Profile screen that pushes this
  screen, passing your existing `Dio` instance (with JWT auth interceptor)
- Add `url_launcher` to `pubspec.yaml` for opening the Google OAuth URL:
  ```yaml
  dependencies:
    url_launcher: ^6.2.0
  ```
  Then uncomment the `launchUrl(...)` line in `_connectGoogleDrive()`
- Register the `cloudnest://` deep link scheme so the app reopens after
  Google OAuth completes:
  - **Android**: add an `intent-filter` for scheme `cloudnest`, host
    `storage-connect` in `AndroidManifest.xml`
  - **iOS**: add `CFBundleURLSchemes: ["cloudnest"]` to `Info.plist`
  - In your router (GoRouter), handle the incoming link to navigate back
    to the Storage Providers screen and show a success/error SnackBar

## How the Storage Router works

```
Upload request (10MB file)
        │
        ▼
storageRouter.pickProvider(10MB)
        │
        ├─ MEGA connected? free space ≥ 10MB? → use MEGA
        │
        └─ else → Google Drive connected? free space ≥ 10MB? → use Google Drive
        │
        └─ else → throw STORAGE_FULL (prompt user to connect another account)
```

This matches the spec's "IF MEGA has enough space THEN store in MEGA ELSE
Google Drive" logic, but is provider-agnostic — connecting a 3rd, 4th, etc.
account of either type just adds more candidates to the same loop.

## Security notes

- MEGA passwords and Google OAuth tokens are encrypted with AES-256-GCM
  before being stored (`encryption.js`). The `ENCRYPTION_KEY` must be kept
  secret and never committed to git.
- The `storage_providers` table should **never** be exposed directly to the
  Flutter app — only the sanitized fields returned by
  `GET /api/storage/providers` (no passwords/tokens).
- Google Drive scope is `drive.file` (the app can only see/manage files it
  creates — not the user's entire Drive), which is both more secure and
  required for Google's verification if you publish the OAuth consent
  screen publicly.

## Known limitations / next steps

- MEGA's API is unofficial (`megajs`); MEGA can occasionally invalidate
  sessions, which is why the "reauth_required" / "Reconnect" flow exists.
- The upload route in `routes/files.js` buffers files in memory — for
  multi-GB vlogs, switch to `multer.diskStorage` and stream from disk to
  avoid memory pressure.
- A background job (cron / `node-cron`) should periodically call
  `storageRouter.getProviderUsage()` and re-sync each provider's quota via
  `POST /api/storage/providers/:id/sync`, so the dashboard stays accurate
  even for files uploaded outside the app.
