const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const winston = require('winston');
require('winston-daily-rotate-file');
const { createRotatedFileTransport, archiveFile } = require('../src/rotatedFileTransport');

// A lib-bridge-js app runs a cluster primary and workers, each with its own
// transport on the same daily file. With winston-daily-rotate-file's zippedArchive
// each process gzipped yesterday's file on its own: corrupt archives and crashes
// on the unlink (B-2026-12-10).

const WRITER = path.join(__dirname, 'fixtures', 'rotationWriter.js');

function runWriters (dir, { count, mode, startAt, durationMs, archiveDelayMs }) {
  return Promise.all(Array.from({ length: count }, (_, i) => new Promise((resolve) => {
    const child = fork(WRITER, [dir, 'c' + i, mode, startAt, durationMs, archiveDelayMs], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const result = { id: 'c' + i, written: null, stderr: '' };
    child.stderr.on('data', (d) => { result.stderr += d; });
    child.on('message', (m) => { result.written = m.written; });
    child.on('exit', (code) => resolve({ ...result, code }));
  })));
}

function readLines (content) {
  return content.split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l));
}

test('several processes on one rotated file: one valid archive per period, no line lost, no crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-rotate-'));
  // start at .700 of a second and write 2.6 s: three period changes, none near the end
  const now = Date.now();
  const startAt = now - (now % 1000) + 1700;
  const results = await runWriters(dir, { count: 4, mode: 'fixed', startAt, durationMs: 2600, archiveDelayMs: 300 });

  for (const r of results) {
    assert.equal(r.code, 0, `${r.id} exited with ${r.code}: ${r.stderr}`);
    assert.equal(r.stderr, '', `${r.id} reported: ${r.stderr}`);
    assert.ok(r.written > 100, `${r.id} wrote ${r.written} lines`);
  }

  const files = fs.readdirSync(dir).filter((f) => f.startsWith('app.log.'));
  const archives = files.filter((f) => f.endsWith('.gz'));
  const plain = files.filter((f) => !f.endsWith('.gz'));
  assert.deepEqual(files.filter((f) => f.endsWith('.tmp')), [], 'no archive lock left');
  assert.ok(archives.length >= 2, `expected rotations, got ${files.join(', ')}`);
  assert.equal(plain.length, 1, `only the current period stays plain, got ${plain.join(', ')}`);
  assert.ok(!archives.includes(plain[0] + '.gz'));

  const lines = [];
  for (const gz of archives) {
    // gunzipSync throws on a corrupt or truncated archive (gzip -t)
    lines.push(...readLines(zlib.gunzipSync(fs.readFileSync(path.join(dir, gz))).toString()));
  }
  lines.push(...readLines(fs.readFileSync(path.join(dir, plain[0]), 'utf8')));

  for (const r of results) {
    const seqs = lines.filter((l) => l.child === r.id).map((l) => l.seq);
    assert.equal(new Set(seqs).size, seqs.length, `${r.id}: duplicated lines`);
    assert.equal(seqs.length, r.written, `${r.id}: ${r.written} written, ${seqs.length} found`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('concurrent archiveFile() calls on one file: one valid archive, nothing left', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-archive-'));
  const file = path.join(dir, 'app.log.2026-12-09');
  const content = 'x'.repeat(200) + '\n';
  fs.writeFileSync(file, content.repeat(20000));
  const errors = [];
  await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => archiveFile(file, (err) => errors.push(err), resolve))));
  assert.deepEqual(errors, []);
  assert.deepEqual(fs.readdirSync(dir), ['app.log.2026-12-09.gz']);
  assert.equal(zlib.gunzipSync(fs.readFileSync(file + '.gz')).toString(), content.repeat(20000));
  // already archived: a later call is a no-op
  await new Promise((resolve) => archiveFile(file, (err) => errors.push(err), resolve));
  assert.deepEqual(errors, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('keeps the audit (retention) file of dev-boiler 1.2.8', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-audit-'));
  const filename = path.join(dir, 'application.log');
  const format = winston.format.combine(winston.format.timestamp(), winston.format.json());
  const legacy = new winston.transports.DailyRotateFile({
    filename: filename + '.%DATE%', datePattern: 'YYYY-MM-DD', zippedArchive: true, level: undefined, maxFiles: '30d', format
  });
  const current = createRotatedFileTransport({ filename, maxFiles: '30d', format });
  assert.equal(current.logStream.auditLog.auditLog, legacy.logStream.auditLog.auditLog);
  legacy.close();
  current.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('at start, past files of the audit left plain are archived', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-sweep-'));
  const filename = path.join(dir, 'app.log');
  const first = createRotatedFileTransport({ filename, maxFiles: '30d', archiveDelayMs: 50 });
  await new Promise((resolve) => first.once('new', resolve));
  const auditPath = first.logStream.auditLog.auditLog;
  first.close();
  await new Promise((resolve) => setTimeout(resolve, 100));

  const past = filename + '.2000-01-01';
  fs.writeFileSync(past, 'old line\n');
  const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
  audit.files.unshift({ date: Date.now(), name: past, hash: 'x' });
  fs.writeFileSync(auditPath, JSON.stringify(audit));

  const errors = [];
  const second = createRotatedFileTransport({ filename, maxFiles: '30d', archiveDelayMs: 50, onError: (err) => errors.push(err) });
  await new Promise((resolve) => setTimeout(resolve, 400));
  second.close();
  assert.deepEqual(errors, []);
  assert.ok(!fs.existsSync(past), 'past plain file removed');
  assert.equal(zlib.gunzipSync(fs.readFileSync(past + '.gz')).toString(), 'old line\n');
  fs.rmSync(dir, { recursive: true, force: true });
});
