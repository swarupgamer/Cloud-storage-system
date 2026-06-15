/**
 * googleDriveProvider.js
 * Handles connecting a Google Drive account via OAuth 2.0.
 *
 * Setup required (one-time, by you the developer):
 *  1. Go to https://console.cloud.google.com/apis/credentials
 *  2. Create an OAuth 2.0 Client ID (type: Web application)
 *  3. Add authorized redirect URI:
 *       https://your-backend.com/api/storage/google/callback
 *  4. Enable the "Google Drive API" in APIs & Services > Library
 *  5. Put GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in .env
 *
 * Each group member who wants to contribute their Google Drive's 15GB
 * goes through this OAuth flow once; tokens are stored encrypted.
 */

const { google } = require('googleapis');

const REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI ||
  'http://localhost:5000/api/storage/google/callback';

function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    REDIRECT_URI
  );
}

/**
 * Step 1: Generate the URL the user opens to grant access.
 */
function getGoogleAuthUrl(stateToken) {
  const oauth2Client = getOAuthClient();
  return oauth2Client.generateAuthUrl({
    access_type: 'offline', // required to get a refresh_token
    prompt: 'consent',      // forces refresh_token on repeat connections
    scope: [
      'https://www.googleapis.com/auth/drive.file', // app-created files only
      'https://www.googleapis.com/auth/userinfo.email',
    ],
    state: stateToken, // pass the logged-in user's id to identify them on callback
  });
}

/**
 * Step 2: Exchange the ?code= from the redirect for tokens.
 */
async function exchangeCodeForTokens(code) {
  const oauth2Client = getOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);

  const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
  const { data: profile } = await oauth2.userinfo.get();

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token, // only present on first consent
    expiryDate: tokens.expiry_date,
    email: profile.email,
  };
}

/**
 * Get an authenticated Drive client from stored tokens, refreshing
 * the access token automatically if expired.
 */
function getDriveClient(accessToken, refreshToken) {
  const oauth2Client = getOAuthClient();
  oauth2Client.setCredentials({
    access_token: accessToken,
    refresh_token: refreshToken,
  });
  return google.drive({ version: 'v3', auth: oauth2Client });
}

/**
 * Get current storage quota for a connected Google Drive account.
 */
async function getGoogleDriveQuota(accessToken, refreshToken) {
  const drive = getDriveClient(accessToken, refreshToken);
  const { data } = await drive.about.get({ fields: 'storageQuota' });
  return {
    totalBytes: Number(data.storageQuota.limit || 16106127360), // 15GB fallback
    usedBytes: Number(data.storageQuota.usage || 0),
  };
}

/**
 * Upload a file to a "CloudNest" folder in the user's Drive.
 * Returns the Drive file ID (used as object_key).
 */
async function googleDriveUpload(accessToken, refreshToken, fileName, mimeType, readStream) {
  const drive = getDriveClient(accessToken, refreshToken);

  // Ensure CloudNest folder exists
  const folderId = await ensureAppFolder(drive);

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [folderId] },
    media: { mimeType, body: readStream },
    fields: 'id, name, size',
  });
  return { objectKey: res.data.id, name: res.data.name };
}

async function ensureAppFolder(drive) {
  const list = await drive.files.list({
    q: "name='CloudNest' and mimeType='application/vnd.google-apps.folder' and trashed=false",
    fields: 'files(id, name)',
  });
  if (list.data.files.length > 0) return list.data.files[0].id;

  const folder = await drive.files.create({
    requestBody: { name: 'CloudNest', mimeType: 'application/vnd.google-apps.folder' },
    fields: 'id',
  });
  return folder.data.id;
}

/**
 * Download a file from Google Drive by file ID, returns a readable stream.
 */
async function googleDriveDownload(accessToken, refreshToken, objectKey) {
  const drive = getDriveClient(accessToken, refreshToken);
  const res = await drive.files.get(
    { fileId: objectKey, alt: 'media' },
    { responseType: 'stream' }
  );
  return res.data; // readable stream
}

module.exports = {
  getGoogleAuthUrl,
  exchangeCodeForTokens,
  getGoogleDriveQuota,
  googleDriveUpload,
  googleDriveDownload,
};
