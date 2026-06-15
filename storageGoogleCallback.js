/**
 * routes/storageGoogleCallback.js
 *
 * This route is PUBLIC (no JWT middleware) because Google redirects
 * the user's browser here directly after consent - it cannot attach
 * an Authorization header.
 *
 * Mount in server.js BEFORE the protected storage routes:
 *   app.use('/api/storage', require('./routes/storageGoogleCallback'));
 *   app.use('/api/storage', authenticateJWT, require('./routes/storageProviders'));
 */

const express = require('express');
const router = express.Router();
const { Pool } = require('pg');
const { encrypt } = require('../encryption');
const { exchangeCodeForTokens, getGoogleDriveQuota } = require('../googleDriveProvider');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ------------------------------------------------------------------
// GET /api/storage/google/callback?code=...&state=<userId>
// ------------------------------------------------------------------
router.get('/google/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.redirect(`cloudnest://storage-connect?status=error&reason=${error}`);
  }
  if (!code) {
    return res.redirect('cloudnest://storage-connect?status=error&reason=missing_code');
  }

  try {
    const tokens = await exchangeCodeForTokens(code);
    const quota = await getGoogleDriveQuota(tokens.accessToken, tokens.refreshToken);

    await pool.query(
      `insert into storage_providers
         (provider_type, label, status, google_access_token, google_refresh_token,
          google_token_expiry, google_account_email, total_bytes, used_bytes,
          last_synced_at, added_by)
       values ('google_drive', $1, 'connected', $2, $3, $4, $5, $6, $7, now(), $8)
       on conflict (google_account_email) do update
         set google_access_token = excluded.google_access_token,
             google_refresh_token = coalesce(excluded.google_refresh_token, storage_providers.google_refresh_token),
             status = 'connected',
             total_bytes = excluded.total_bytes,
             used_bytes = excluded.used_bytes,
             last_synced_at = now(),
             updated_at = now()`,
      [
        `Google Drive (${tokens.email})`,
        encrypt(tokens.accessToken),
        tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
        new Date(tokens.expiryDate),
        tokens.email,
        quota.totalBytes,
        quota.usedBytes,
        state !== 'anonymous' ? state : null,
      ]
    );

    // Deep-link back into the Flutter app with a success flag.
    // The app's GoRouter should register `cloudnest://storage-connect`
    // and navigate to the Storage Providers screen, showing a toast.
    res.redirect('cloudnest://storage-connect?status=success&provider=google_drive');
  } catch (err) {
    console.error('Google OAuth callback error:', err);
    res.redirect('cloudnest://storage-connect?status=error&reason=token_exchange_failed');
  }
});

module.exports = router;
