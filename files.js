/**
 * routes/files.js (relevant excerpt)
 *
 * Upload endpoint wired to the Storage Router. This shows how the
 * pieces fit together: Multer receives the file, storageRouter picks
 * MEGA or Google Drive based on free space, the provider module
 * uploads it, and a row is written to the `files` metadata table.
 *
 * Mount in server.js:
 *   app.use('/api/files', authenticateJWT, require('./routes/files'));
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { Readable } = require('stream');
const { Pool } = require('pg');
const storageRouter = require('../storageRouter');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Store upload in memory briefly, then stream to provider.
// For very large vlogs, switch to multer.diskStorage + stream from disk
// to avoid holding multi-GB files in RAM.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 * 1024 }, // 10GB ceiling per file
});

// ------------------------------------------------------------------
// POST /api/files/upload
// multipart/form-data: file=<binary>, folder_id=<uuid|null>
// ------------------------------------------------------------------
router.post('/upload', upload.single('file'), async (req, res) => {
  const file = req.file;
  const folderId = req.body.folder_id || null;

  if (!file) return res.status(400).json({ error: 'No file provided.' });

  try {
    // 1. Storage router picks MEGA or Google Drive based on free space
    const provider = await storageRouter.pickProvider(file.size);

    // 2. Upload to that provider
    const stream = Readable.from(file.buffer);
    const { objectKey, providerId } = await storageRouter.uploadFile(
      provider,
      file.originalname,
      file.mimetype,
      stream,
      file.size
    );

    // 3. Write metadata row
    const { rows } = await pool.query(
      `insert into files
         (name, folder_id, storage_account_id, object_key, size_bytes,
          mime_type, uploaded_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       returning *`,
      [file.originalname, folderId, providerId, objectKey, file.size, file.mimetype, req.user.id]
    );

    // 4. Log upload + notify (Socket.io)
    await pool.query(
      `insert into upload_logs (file_id, user_id, status, created_at)
       values ($1, $2, 'completed', now())`,
      [rows[0].id, req.user.id]
    );
    req.app.get('io')?.emit('file:uploaded', rows[0]);

    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Upload failed:', err);
    if (err.code === 'STORAGE_FULL') {
      return res.status(507).json({ error: err.message, code: 'STORAGE_FULL' });
    }
    res.status(500).json({ error: 'Upload failed. Please try again.' });
  }
});

// ------------------------------------------------------------------
// GET /api/files/:id/download
// Streams the file from whichever provider holds it.
// ------------------------------------------------------------------
router.get('/:id/download', async (req, res) => {
  try {
    const { rows } = await pool.query('select * from files where id = $1 and deleted_at is null', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'File not found' });
    const file = rows[0];

    const stream = await storageRouter.downloadFile(file.storage_account_id, file.object_key);
    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
    stream.pipe(res);
  } catch (err) {
    console.error('Download failed:', err);
    res.status(500).json({ error: 'Download failed.' });
  }
});

module.exports = router;
