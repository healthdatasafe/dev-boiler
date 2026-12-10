/**
 * @license
 * [BSD-3-Clause](https://github.com/pryv/pryv-boiler/blob/master/LICENSE)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream');
const hash = require('object-hash');
const winston = require('winston');
require('winston-daily-rotate-file');

/**
 * Daily-rotated log file, safe when several processes (a cluster primary and its
 * workers) write the same file.
 *
 * winston-daily-rotate-file's `zippedArchive` lets every process gzip yesterday's
 * file on its own, after unguarded exists-checks: two processes truncate and write
 * the same `.gz` at once (corrupt archive), and a process whose sibling already
 * removed the file crashes on the read or on the unlink. So the transport is built
 * without `zippedArchive` and the archive is done here:
 *  - after a short delay, so lines still in flight from any process land first;
 *  - under an exclusive lock (`<file>.gz.tmp` created with O_EXCL): one process
 *    compresses, the others skip;
 *  - into the temp file, renamed onto `<file>.gz` only once complete, so a `.gz`
 *    is never seen half-written; the plain file is removed only after that;
 *  - errors are reported through `onError`, never thrown.
 * Lines themselves are safe: each process appends whole lines with O_APPEND.
 */
const DEFAULT_ARCHIVE_DELAY_MS = 5000;

/**
 * @param {Object} options
 * @param {string} options.filename - base path, files are `<filename>.<date>`
 * @param {string} [options.datePattern] - moment pattern, 'YYYY-MM-DD' (daily) by default
 * @param {string} [options.level]
 * @param {string} [options.maxFiles] - retention, e.g. '30d'
 * @param {Object} [options.format] - winston format
 * @param {number} [options.archiveDelayMs]
 * @param {Function} [options.onError] - (err, what) called instead of throwing
 */
function createRotatedFileTransport (options) {
  const archiveDelayMs = options.archiveDelayMs ?? DEFAULT_ARCHIVE_DELAY_MS;
  const onError = options.onError || defaultOnError;
  const transportOptions = {
    filename: options.filename + '.%DATE%',
    datePattern: options.datePattern || 'YYYY-MM-DD',
    zippedArchive: true,
    level: options.level,
    maxFiles: options.maxFiles || null,
    format: options.format
  };
  // Keep the audit (retention) file dev-boiler 1.2.8 used: winston-daily-rotate-file
  // names it after a hash of its options, so dropping `zippedArchive` from them would
  // orphan the existing audit and the files it tracks would never be deleted.
  const auditFile = path.join(path.dirname(transportOptions.filename), '.' + hash(transportOptions) + '-audit.json');
  const transport = new winston.transports.DailyRotateFile({ ...transportOptions, zippedArchive: false, auditFile });

  const schedule = (files) => {
    setTimeout(() => {
      for (const file of files) archiveFile(file, onError);
    }, archiveDelayMs).unref();
  };
  transport.on('rotate', (oldFile) => schedule([oldFile]));
  // At start, also archive past files left plain (a process that exited before its
  // archive delay, or a restart across midnight).
  transport.once('new', (currentFile) => {
    const audit = transport.logStream.auditLog;
    if (!audit || !audit.files) return;
    schedule(audit.files.map((f) => f.name).filter((name) => name !== currentFile));
  });
  // Retention removed the plain file (if any): remove its archive too.
  transport.on('logRemoved', (name) => {
    unlinkQuiet(name + '.gz', onError);
    unlinkQuiet(name + '.gz.tmp', onError);
  });
  // An unhandled 'error' on the rotating stream would crash the process.
  transport.logStream.on('error', (err) => onError(err, 'log file stream'));
  return transport;
}

/**
 * Gzip `file` into `file.gz` and remove it. Idempotent and safe to call from
 * several processes at once: at most one compresses, the others return.
 */
function archiveFile (file, onError, done = () => {}) {
  const gz = file + '.gz';
  const lock = gz + '.tmp';
  if (fs.existsSync(gz) || !fs.existsSync(file)) return done();
  let fd;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (err) {
    if (err.code !== 'EEXIST') onError(err, 'archive ' + file);
    return done();
  }
  if (fs.existsSync(gz)) { // archived by a sibling between the check and the lock
    fs.closeSync(fd);
    unlinkQuiet(lock, onError);
    return done();
  }
  pipeline(fs.createReadStream(file), zlib.createGzip(), fs.createWriteStream(lock, { fd }), (err) => {
    if (err) {
      unlinkQuiet(lock, onError);
      // ENOENT: a sibling archived and removed the file meanwhile
      if (err.code !== 'ENOENT') onError(err, 'archive ' + file);
      return done();
    }
    try {
      fs.renameSync(lock, gz);
    } catch (e) {
      unlinkQuiet(lock, onError);
      onError(e, 'archive ' + file);
      return done();
    }
    unlinkQuiet(file, onError);
    done();
  });
}

function unlinkQuiet (file, onError) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') onError(err, 'remove ' + file);
  }
}

function defaultOnError (err, what) {
  console.error('[dev-boiler] log rotation, ' + what + ':', err.message);
}

module.exports = { createRotatedFileTransport, archiveFile, DEFAULT_ARCHIVE_DELAY_MS };
