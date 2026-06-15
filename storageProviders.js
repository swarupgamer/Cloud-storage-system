/**
 * routes/storageProviders.js
 *
 * Mount in server.js with:
 *   const storageProvidersRouter = require('./routes/storageProviders');
 *   app.use('/api/storage', authenticateJWT, storageProvidersRouter);
 *
 * NOTE: /google/callback must be reachable WITHOUT the JWT middleware
 * since Google redirects the browser there directly (no auth header).
 * Mount it separately - see bottom of this file for the exact wiring.
 */

const express = require('express');
const router = express.Router();
const { Pool } = require('pg');
const { encrypt, decrypt } = require('../encryption');
const {
  verifyMegaCredentials,
  getMegaQuota,
} = require('../megaProvider');
const {
  getGoogleAuthUrl,
  exchangeCodeForTokens,
  getGoogleDriveQuota,
} = require('../googleDriveProvider');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ------------------------------------------------------------------
// GET /api/storage/providers
// List connected storage providers with usage (for the Profile screen)
// ------------------------------------------------------------------
router.get('/providers', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `select id, provider_type, label, status,
              total_bytes, used_bytes, last_synced_at,
              mega_email, google_account_email
       from storage_providers
       order by created_at asc`
    );
    // Never return password/token fields to the client
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load storage providers' });
  }
});

// ------------------------------------------------------------------
// POST /api/storage/mega/connect
// Body: { email, password, label }
// Verifies credentials, stores encrypted, returns quota.
// ------------------------------------------------------------------
router.post('/mega/connect', async (req, res) => {
  const { email, password, label } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const result = await verifyMegaCredentials(email, password);
  if (!result.success) {
    return res.status(401).json({ error: result.error });
  }

  try {
    const encryptedPassword = encrypt(password);
    const { rows } = await pool.query(
      `insert into storage_providers
         (provider_type, label, status, mega_email, mega_password_enc,
          total_bytes, used_bytes, last_synced_at, added_by)
       values ('mega', $1, 'connected', $2, $3, $4, $5, now(), $6)
       returning id, provider_type, label, status, total_bytes, used_bytes, mega_email`,
      [
        label || `MEGA (${email})`,
        email,
        encryptedPassword,
        result.totalBytes,
        result.usedBytes,
        req.user?.id || null,
      ]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save MEGA connection.' });
  }
});

// ------------------------------------------------------------------
// POST /api/storage/mega/:id/reconnect
// Re-enter password if status = 'reauth_required' (e.g. MEGA forced
// a re-login or password changed)
// ------------------------------------------------------------------
router.post('/mega/:id/reconnect', async (req, res) => {
  const { password } = req.body;
  const { id } = req.params;
  try {
    const { rows } = await pool.query(
      'select mega_email from storage_providers where id = $1 and provider_type = $2',
      [id, 'mega']
    );
    if (!rows.length) return res.status(404).json({ error: 'Provider not found' });

    const result = await verifyMegaCredentials(rows[0].mega_email, password);
    if (!result.success) return res.status(401).json({ error: result.error });

    await pool.query(
      `update storage_providers
       set mega_password_enc = $1, status = 'connected',
           total_bytes = $2, used_bytes = $3, last_synced_at = now(), updated_at = now()
       where id = $4`,
      [encrypt(password), result.totalBytes, result.usedBytes, id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reconnect MEGA account.' });
  }
});

// ------------------------------------------------------------------
// GET /api/storage/google/connect
// Returns the Google OAuth consent URL for the frontend to open
// (in a browser tab / WebView)
// ------------------------------------------------------------------
router.get('/google/connect', (req, res) => {
  // Encode the logged-in user's id in `state` so the callback knows
  // who to attach this connection to.
  const state = req.user?.id || 'anonymous';
  const url = getGoogleAuthUrl(state);
  res.json({ authUrl: url });
});

// ------------------------------------------------------------------
// DELETE /api/storage/providers/:id
// Disconnect a storage provider (removes credentials, keeps
// existing file records but marks them inaccessible)
// ------------------------------------------------------------------
router.delete('/providers/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'select count(*) from files where storage_account_id = $1 and deleted_at is null',
      [req.params.id]
    );
    const fileCount = parseInt(rows[0].count, 10);
    if (fileCount > 0) {
      return res.status(409).json({
        error: `This account still holds ${fileCount} file(s). Move or delete them before disconnecting.`,
      });
    }
    await pool.query('delete from storage_providers where id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to disconnect provider.' });
  }
});

// ------------------------------------------------------------------
// POST /api/storage/providers/:id/sync
// Manually refresh quota for one provider (also run on a schedule)
// ------------------------------------------------------------------
router.post('/providers/:id/sync', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'select * from storage_providers where id = $1',
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const provider = rows[0];

    let quota;
    if (provider.provider_type === 'mega') {
      quota = await getMegaQuota(provider.mega_email, decrypt(provider.mega_password_enc));
      if (!quota.success) {
        await pool.query(
          "update storage_providers set status = 'reauth_required', updated_at = now() where id = $1",
          [provider.id]
        );
        return res.status(401).json({ error: quota.error, status: 'reauth_required' });
      }
    } else {
      quota = await getGoogleDriveQuota(
        decrypt(provider.google_access_token),
        provider.google_refresh_token ? decrypt(provider.google_refresh_token) : null
      );
      quota.success = true;
    }

    await pool.query(
      `update storage_providers
       set total_bytes = $1, used_bytes = $2, last_synced_at = now(), updated_at = now()
       where id = $3`,
      [quota.totalBytes, quota.usedBytes, provider.id]
    );
    res.json({ totalBytes: quota.totalBytes, usedBytes: quota.usedBytes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Sync failed.' });
  }
});

module.exports = router;

/**
 * ------------------------------------------------------------------
 * SERVER.JS WIRING (copy into your existing server.js)
 * ------------------------------------------------------------------
 *
 * const storageProvidersRouter = require('./routes/storageProviders');
 * const googleCallbackRouter = require('./routes/storageGoogleCallback');
 * const authenticateJWT = require('./middleware/auth');
 *
 * // Google's redirect is a plain browser GET with no JWT - must stay public
 * app.use('/api/storage', googleCallbackRouter);
 *
 * // Everything else (connect MEGA, list providers, sync, disconnect)
 * // requires the user to be logged in
 * app.use('/api/storage', authenticateJWT, storageProvidersRouter);
 */
