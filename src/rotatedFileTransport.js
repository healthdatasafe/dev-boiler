/**
 * @license
 * [BSD-3-Clause](https://github.com/pryv/pryv-boiler/blob/master/LICENSE)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream');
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
 *
 * Retention does not rely on the audit file of file-stream-rotator: every process
 * rewrites it in place, so a torn write leaves a process with no retention for its
 * lifetime, and its former name (a hash of the options, level included) changed with
 * the configuration and orphaned every file it tracked. At start and at each new
 * period, the log folder is swept: dated files older than the retention are deleted
 * whatever any audit file says (see `sweepLogFolder`).
 */
const DEFAULT_ARCHIVE_DELAY_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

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
  const datePattern = options.datePattern || 'YYYY-MM-DD';
  const transport = new winston.transports.DailyRotateFile({
    filename: options.filename + '.%DATE%',
    datePattern,
    zippedArchive: false,
    level: options.level,
    maxFiles: options.maxFiles || null,
    format: options.format,
    auditFile: auditFilePath(options.filename)
  });
  const days = retentionDays(options.maxFiles);

  // Sweep, then archive the past files still plain (yesterday's at a rotation, or
  // any left by a process that exited before its archive delay).
  transport.on('new', (currentFile) => {
    setTimeout(() => {
      const past = sweepLogFolder({ filename: options.filename, datePattern, days, currentFile, onError });
      for (const file of past) archiveFile(file, onError);
    }, archiveDelayMs).unref();
  });
  transport.once('new', () => removeLegacyAudits(options.filename, datePattern, onError));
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
 * The audit file is named after the log file only, so a change of level or of any
 * other option keeps it: `<dir>/.<base>-audit.json`.
 */
function auditFilePath (filename) {
  return path.join(path.dirname(filename), '.' + path.basename(filename) + '-audit.json');
}

/** '30d' → 30; a count of files or nothing → null (no sweep). */
function retentionDays (maxFiles) {
  const match = /^(\d+)d$/.exec(String(maxFiles || ''));
  const days = match ? Number(match[1]) : 0;
  return days > 0 ? days : null;
}

const DATE_TOKENS = ['YYYY', 'MM', 'DD', 'HH', 'mm', 'ss'];

/**
 * Matcher for `<base>.<date>`, `<base>.<date>.gz` and `<base>.<date>.gz.tmp`, for a
 * moment date pattern made of YYYY MM DD HH mm ss and separators. Returns null for
 * any other pattern: such a folder is not swept.
 * The matcher returns `{ time, suffix }` (start of the period, local time) or null.
 */
function datedFileMatcher (base, datePattern) {
  const parts = datePattern.match(/YYYY|MM|DD|HH|mm|ss|[^A-Za-z[\]]/g);
  if (!parts || parts.join('') !== datePattern) return null;
  const fields = parts.filter((part) => DATE_TOKENS.includes(part));
  const source = parts.map((part) => DATE_TOKENS.includes(part) ? `(\\d{${part.length}})` : escapeRegExp(part)).join('');
  const regexp = new RegExp('^' + escapeRegExp(base) + '\\.' + source + '(\\.gz|\\.gz\\.tmp)?$');
  return (name) => {
    const match = regexp.exec(name);
    if (!match) return null;
    const v = { YYYY: 1970, MM: 1, DD: 1, HH: 0, mm: 0, ss: 0 };
    fields.forEach((field, i) => { v[field] = Number(match[i + 1]); });
    return {
      time: new Date(v.YYYY, v.MM - 1, v.DD, v.HH, v.mm, v.ss).getTime(),
      suffix: match[fields.length + 1] || ''
    };
  };
}

/**
 * In the folder of `filename`, delete the dated files (`<base>.<date>`, `.gz`,
 * `.gz.tmp`) whose period started more than `days` days ago, whatever any audit file
 * says, and the archive locks (`.gz.tmp`) untouched for a day. Never touches
 * `currentFile` nor any name that is not a dated file of `filename`.
 * Safe from several processes at once (a file a sibling removed first is skipped);
 * never throws.
 * @returns {string[]} past plain files kept, older than `currentFile` (to archive)
 */
function sweepLogFolder ({ filename, datePattern = 'YYYY-MM-DD', days, currentFile, now = Date.now(), onError = defaultOnError }) {
  try {
    const match = datedFileMatcher(path.basename(filename), datePattern);
    if (!match) return [];
    const dir = path.dirname(filename);
    const current = currentFile ? path.basename(currentFile) : null;
    const currentTime = current ? match(current)?.time : null;
    const expiredBefore = days ? now - days * DAY_MS : -Infinity;
    const past = [];
    for (const name of readdirQuiet(dir, onError)) {
      if (name === current) continue;
      const dated = match(name);
      if (!dated) continue;
      const file = path.join(dir, name);
      if (dated.time < expiredBefore) {
        unlinkQuiet(file, onError);
      } else if (dated.suffix === '.gz.tmp') {
        if (modifiedBefore(file, now - DAY_MS)) unlinkQuiet(file, onError);
      } else if (dated.suffix === '' && currentTime != null && dated.time < currentTime) {
        past.push(file);
      }
    }
    return past;
  } catch (err) {
    onError(err, 'sweep ' + filename);
    return [];
  }
}

/**
 * Remove the audit files dev-boiler <= 1.2.10 named after a hash of the transport
 * options (`.<sha1>-audit.json`), when every file they track is a dated file of
 * `filename`. One that cannot be read is left alone: it may not be ours.
 */
function removeLegacyAudits (filename, datePattern, onError) {
  try {
    const match = datedFileMatcher(path.basename(filename), datePattern);
    if (!match) return;
    const dir = path.dirname(filename);
    for (const name of readdirQuiet(dir, onError)) {
      if (!/^\.[0-9a-f]{40}-audit\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      let audit;
      try {
        audit = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        continue;
      }
      const files = Array.isArray(audit?.files) ? audit.files : [];
      if (files.length > 0 && files.every((f) => typeof f?.name === 'string' && match(path.basename(f.name)))) {
        unlinkQuiet(file, onError);
      }
    }
  } catch (err) {
    onError(err, 'remove legacy audit files of ' + filename);
  }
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

function readdirQuiet (dir, onError) {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') onError(err, 'list ' + dir);
    return [];
  }
}

function modifiedBefore (file, time) {
  try {
    return fs.statSync(file).mtimeMs < time;
  } catch (err) {
    return false;
  }
}

function unlinkQuiet (file, onError) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') onError(err, 'remove ' + file);
  }
}

function escapeRegExp (s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function defaultOnError (err, what) {
  console.error('[dev-boiler] log rotation, ' + what + ':', err.message);
}

module.exports = { createRotatedFileTransport, archiveFile, sweepLogFolder, auditFilePath, DEFAULT_ARCHIVE_DELAY_MS };
