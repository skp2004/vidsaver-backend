const fs = require('fs');
const path = require('path');

/**
 * Delete a specific file safely without throwing if it no longer exists.
 * @param {string} filePath
 */
async function deleteFile(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
    console.log(`[Cleanup] Deleted file: ${path.basename(filePath)}`);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[Cleanup] Failed to delete ${filePath}:`, err.message);
    }
  }
}

/**
 * Delete all files in `tempDir` whose modification time is older than `maxAgeMinutes`.
 * @param {string} tempDir
 * @param {number} maxAgeMinutes
 */
async function cleanupOldFiles(tempDir, maxAgeMinutes = 30) {
  if (!tempDir || !fs.existsSync(tempDir)) return;

  const cutoffMs = Date.now() - maxAgeMinutes * 60 * 1000;

  try {
    const entries = await fs.promises.readdir(tempDir, { withFileTypes: true });
    let deletedCount = 0;

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(tempDir, entry.name);
      try {
        const stats = await fs.promises.stat(fullPath);
        if (stats.mtimeMs < cutoffMs) {
          await fs.promises.unlink(fullPath);
          deletedCount++;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.error(`[Cleanup] Error inspecting/deleting ${fullPath}:`, err.message);
        }
      }
    }

    if (deletedCount > 0) {
      console.log(`[Cleanup] Removed ${deletedCount} expired temporary file(s) from ${tempDir}`);
    }
  } catch (err) {
    console.error('[Cleanup] Failed to scan temp directory:', err.message);
  }
}

/**
 * Schedule periodic cleanup of the temporary downloads directory.
 * @param {string} tempDir
 * @param {number} intervalMinutes
 * @returns {NodeJS.Timeout} Interval handle for graceful shutdown
 */
function startCleanupScheduler(tempDir, intervalMinutes = 30) {
  const intervalMs = Math.max(1, intervalMinutes) * 60 * 1000;

  // Run an initial sweep on startup
  cleanupOldFiles(tempDir, intervalMinutes);

  const timer = setInterval(() => {
    cleanupOldFiles(tempDir, intervalMinutes);
  }, intervalMs);

  // Do not keep Node.js event loop alive solely for this timer
  if (timer.unref) {
    timer.unref();
  }

  console.log(`[Cleanup] Scheduler active (every ${intervalMinutes} min) for ${tempDir}`);
  return timer;
}

module.exports = {
  deleteFile,
  cleanupOldFiles,
  startCleanupScheduler,
};
