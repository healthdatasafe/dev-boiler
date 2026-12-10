// Child process for rotation.test.js: one of several processes writing the same
// rotated log file, like a cluster primary and its workers.
// argv: <dir> <id> <mode: fixed|legacy> <startAt ms> <durationMs> <archiveDelayMs>
const path = require('path');
const winston = require('winston');
const { createRotatedFileTransport } = require('../../src/rotatedFileTransport');

const [dir, id, mode, startAt, durationMs, archiveDelayMs] = process.argv.slice(2);
const filename = path.join(dir, 'app.log');
const format = winston.format.combine(winston.format.timestamp(), winston.format.json());
const datePattern = 'YYYY-MM-DD-HH-mm-ss'; // one file per second: a "day change" every second

let transport;
if (mode === 'legacy') { // dev-boiler <= 1.2.9
  require('winston-daily-rotate-file');
  transport = new winston.transports.DailyRotateFile({ filename: filename + '.%DATE%', datePattern, zippedArchive: true, maxFiles: '30d', format });
} else {
  transport = createRotatedFileTransport({
    filename,
    datePattern,
    maxFiles: '30d',
    format,
    archiveDelayMs: Number(archiveDelayMs),
    onError: (err, what) => console.error('ROTATION ERROR', what, err.message)
  });
}
const logger = winston.createLogger({ transports: [transport] });

let seq = 0;
const end = Number(startAt) + Number(durationMs);
function tick () {
  if (Date.now() >= end) return finish();
  logger.info('line', { child: id, seq: seq++ });
  setTimeout(tick, 1);
}
function finish () {
  process.send({ written: seq }, () => {
    setTimeout(() => process.exit(0), Number(archiveDelayMs) + 1000);
  });
}
setTimeout(tick, Math.max(0, Number(startAt) - Date.now()));
