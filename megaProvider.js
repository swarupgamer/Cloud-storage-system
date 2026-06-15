/**
 * megaProvider.js
 * Handles connecting a MEGA account (email + password) and
 * reporting its storage quota for the Storage Router.
 *
 * Uses the `megajs` library (unofficial but actively maintained
 * Node.js client for the MEGA API).
 */

const { Storage } = require('megajs');

/**
 * Attempt to log in to MEGA with the given credentials.
 * Returns { success, quota, error }.
 * Does NOT keep the session open - this is just a verification step
 * before saving credentials. Real uploads create a fresh session
 * per-operation (see megaUpload/megaDownload below).
 */
async function verifyMegaCredentials(email, password) {
  return new Promise((resolve) => {
    const storage = new Storage({ email, password, autologin: true }, (err) => {
      if (err) {
        resolve({ success: false, error: mapMegaError(err) });
        return;
      }
      const { total, used } = storage.spaceUsage || { total: 0, used: 0 };
      storage.close();
      resolve({ success: true, totalBytes: total, usedBytes: used });
    });
  });
}

/**
 * Get current quota for an already-connected MEGA account.
 * Called periodically by the background usage-sync job.
 */
async function getMegaQuota(email, password) {
  return verifyMegaCredentials(email, password); // login also returns quota
}

/**
 * Upload a file (stream) to MEGA, inside a folder named after the app
 * (e.g. "CloudNest") so it doesn't clutter the user's existing MEGA files.
 * Returns the MEGA node handle (used as object_key in the files table).
 */
async function megaUpload(email, password, fileName, readStream, sizeBytes) {
  return new Promise((resolve, reject) => {
    const storage = new Storage({ email, password, autologin: true }, async (err) => {
      if (err) return reject(err);
      try {
        // Ensure a CloudNest folder exists
        let folder = storage.root.children?.find(
          (n) => n.name === 'CloudNest' && n.directory
        );
        if (!folder) {
          folder = await storage.mkdir('CloudNest');
        }
        const uploadStream = folder.upload({ name: fileName, size: sizeBytes });
        readStream.pipe(uploadStream);
        uploadStream.on('complete', (node) => {
          storage.close();
          resolve({ objectKey: node.nodeId, name: node.name });
        });
        uploadStream.on('error', (uploadErr) => {
          storage.close();
          reject(uploadErr);
        });
      } catch (e) {
        storage.close();
        reject(e);
      }
    });
  });
}

/**
 * Download a file from MEGA by node handle, returns a readable stream.
 */
async function megaDownload(email, password, objectKey) {
  return new Promise((resolve, reject) => {
    const storage = new Storage({ email, password, autologin: true }, (err) => {
      if (err) return reject(err);
      const file = storage.root.children?.find((n) => n.nodeId === objectKey)
        || findInTree(storage.root, objectKey);
      if (!file) {
        storage.close();
        return reject(new Error('File not found in MEGA account'));
      }
      const stream = file.download();
      stream.on('end', () => storage.close());
      resolve(stream);
    });
  });
}

function findInTree(node, nodeId) {
  if (!node.children) return null;
  for (const child of node.children) {
    if (child.nodeId === nodeId) return child;
    const found = findInTree(child, nodeId);
    if (found) return found;
  }
  return null;
}

/**
 * Translate megajs error codes into friendly messages for the UI.
 */
function mapMegaError(err) {
  const msg = String(err.message || err);
  if (msg.includes('EFAILED') || msg.includes('-9') || msg.includes('Invalid')) {
    return 'Incorrect email or password.';
  }
  if (msg.includes('ETOOMANY') || msg.includes('-18')) {
    return 'Too many login attempts. Wait a while and try again.';
  }
  if (msg.includes('ENOENT')) {
    return 'MEGA account not found.';
  }
  return 'Could not connect to MEGA. ' + msg;
}

module.exports = {
  verifyMegaCredentials,
  getMegaQuota,
  megaUpload,
  megaDownload,
};
