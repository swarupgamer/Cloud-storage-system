/**
 * storageRouter.js
 *
 * The core "Storage Router" referenced in the CloudNest spec.
 * Decides which connected provider (MEGA or Google Drive) a new
 * file should go to, and dispatches upload/download/delete to the
 * right provider module.
 *
 * Usage from your upload route:
 *   const router = require('./storageRouter');
 *   const target = await router.pickProvider(fileSizeBytes);
 *   const result = await router.uploadFile(target, fileName, mimeType, stream, sizeBytes);
 *   // result = { objectKey, providerId }
 *   // -> insert into `files` table with storage_account_id = providerId, object_key
 */

const { Pool } = require('pg');
const { decrypt } = require('./encryption');
const mega = require('./megaProvider');
const gdrive = require('./googleDriveProvider');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/**
 * pickProvider(sizeBytes)
 * Returns the connected provider row with the most free space that
 * can fit this file, preferring MEGA first (per the spec's IF/ELSE),
 * but falling back to whichever provider actually has room.
 *
 * Throws if no provider has enough free space (caller should show
 * "storage full - connect another account" in the UI).
 */
async function pickProvider(sizeBytes) {
  const { rows } = await pool.query(
    `select * from storage_providers
     where status = 'connected'
     order by case provider_type when 'mega' then 0 else 1 end, label`
  );

  for (const provider of rows) {
    const free = Number(provider.total_bytes) - Number(provider.used_bytes);
    if (free >= sizeBytes) return provider;
  }

  const err = new Error(
    'No connected storage account has enough free space for this file. ' +
    'Connect another MEGA or Google Drive account to add more storage.'
  );
  err.code = 'STORAGE_FULL';
  throw err;
}

/**
 * uploadFile(provider, fileName, mimeType, readStream, sizeBytes)
 * Dispatches to the correct provider's upload function.
 * Returns { objectKey, providerId }.
 */
async function uploadFile(provider, fileName, mimeType, readStream, sizeBytes) {
  let objectKey;

  if (provider.provider_type === 'mega') {
    const password = decrypt(provider.mega_password_enc);
    const result = await mega.megaUpload(provider.mega_email, password, fileName, readStream, sizeBytes);
    objectKey = result.objectKey;
  } else if (provider.provider_type === 'google_drive') {
    const accessToken = decrypt(provider.google_access_token);
    const refreshToken = provider.google_refresh_token ? decrypt(provider.google_refresh_token) : null;
    const result = await gdrive.googleDriveUpload(accessToken, refreshToken, fileName, mimeType, readStream);
    objectKey = result.objectKey;
  } else {
    throw new Error(`Unknown provider type: ${provider.provider_type}`);
  }

  // Update running usage total so the next pickProvider() call is accurate
  // even before the next scheduled sync.
  await pool.query(
    `update storage_providers
     set used_bytes = used_bytes + $1, updated_at = now()
     where id = $2`,
    [sizeBytes, provider.id]
  );

  return { objectKey, providerId: provider.id };
}

/**
 * downloadFile(providerId, objectKey)
 * Returns a readable stream for the given file.
 */
async function downloadFile(providerId, objectKey) {
  const { rows } = await pool.query('select * from storage_providers where id = $1', [providerId]);
  if (!rows.length) throw new Error('Storage provider not found');
  const provider = rows[0];

  if (provider.provider_type === 'mega') {
    const password = decrypt(provider.mega_password_enc);
    return mega.megaDownload(provider.mega_email, password, objectKey);
  }
  if (provider.provider_type === 'google_drive') {
    const accessToken = decrypt(provider.google_access_token);
    const refreshToken = provider.google_refresh_token ? decrypt(provider.google_refresh_token) : null;
    return gdrive.googleDriveDownload(accessToken, refreshToken, objectKey);
  }
  throw new Error(`Unknown provider type: ${provider.provider_type}`);
}

/**
 * deleteFile(providerId, objectKey, sizeBytes)
 * Removes the file from the underlying provider and decrements usage.
 * NOTE: in CloudNest's trash workflow, this should only be called for
 * PERMANENT deletes (after 30 days in trash), not the initial
 * soft-delete (which just sets files.deleted_at).
 */
async function deleteFile(providerId, objectKey, sizeBytes) {
  const { rows } = await pool.query('select * from storage_providers where id = $1', [providerId]);
  if (!rows.length) throw new Error('Storage provider not found');
  const provider = rows[0];

  if (provider.provider_type === 'mega') {
    const password = decrypt(provider.mega_password_enc);
    const { Storage } = require('megajs');
    await new Promise((resolve, reject) => {
      const storage = new Storage({ email: provider.mega_email, password, autologin: true }, async (err) => {
        if (err) return reject(err);
        try {
          const node = findNode(storage.root, objectKey);
          if (node) await node.delete(true); // true = permanent, skip MEGA trash
          storage.close();
          resolve();
        } catch (e) {
          storage.close();
          reject(e);
        }
      });
    });
  } else if (provider.provider_type === 'google_drive') {
    const accessToken = decrypt(provider.google_access_token);
    const refreshToken = provider.google_refresh_token ? decrypt(provider.google_refresh_token) : null;
    const { google } = require('googleapis');
    const oauth2Client = new google.auth.OAuth2();
    oauth2Client.setCredentials({ access_token: accessToken, refresh_token: refreshToken });
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    await drive.files.delete({ fileId: objectKey });
  }

  await pool.query(
    `update storage_providers
     set used_bytes = greatest(0, used_bytes - $1), updated_at = now()
     where id = $2`,
    [sizeBytes, providerId]
  );
}

function findNode(node, nodeId) {
  if (!node.children) return null;
  for (const child of node.children) {
    if (child.nodeId === nodeId) return child;
    const found = findNode(child, nodeId);
    if (found) return found;
  }
  return null;
}

/**
 * getAvailableStorage()
 * Combined free/used/total across all connected providers, for the
 * dashboard's "Total storage used" card.
 */
async function getAvailableStorage() {
  const { rows } = await pool.query(
    `select
       coalesce(sum(used_bytes), 0) as used,
       coalesce(sum(total_bytes), 0) as total,
       count(*) as provider_count
     from storage_providers
     where status = 'connected'`
  );
  const { used, total, provider_count } = rows[0];
  return {
    usedBytes: Number(used),
    totalBytes: Number(total),
    freeBytes: Number(total) - Number(used),
    providerCount: Number(provider_count),
    nearFull: Number(total) > 0 && Number(used) / Number(total) >= 0.85,
  };
}

/**
 * getProviderUsage()
 * Per-provider breakdown, for the storage providers screen.
 */
async function getProviderUsage() {
  const { rows } = await pool.query(
    `select id, provider_type, label, status, total_bytes, used_bytes,
            mega_email, google_account_email, last_synced_at
     from storage_providers
     order by created_at asc`
  );
  return rows;
}

module.exports = {
  pickProvider,
  uploadFile,
  downloadFile,
  deleteFile,
  getAvailableStorage,
  getProviderUsage,
};
