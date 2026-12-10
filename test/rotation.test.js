const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createRotatedFileTransport, archiveFile, sweepLogFolder, auditFilePath } = require('../src/rotatedFileTransport');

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

// Retention used to rest on file-stream-rotator's audit file only: named after a hash
// of the options (a level change orphaned every tracked file), and rewritten in place
// by every process (a torn write left a process without retention). The folder sweep
// enforces it whatever the audit says.

const ymd = (d) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');

function touch (file, mtime) {
  fs.writeFileSync(file, 'x\n');
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
}

test('sweep deletes only the expired dated files, never the current one nor other names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-sweep-'));
  const filename = path.join(dir, 'application.log');
  const now = new Date(2026, 11, 10, 12).getTime();
  const hour = 60 * 60 * 1000;
  const kept = [
    'application.log.2026-12-10', // current
    'application.log.2026-12-09', // yesterday, plain: returned to archive
    'application.log.2026-12-08.gz',
    'application.log.2026-11-11.gz', // 29.5 days
    'application.log.2026-12-06.gz.tmp', // archive lock in use
    'application.log', 'application1.log', 'application2.log', 'application.log.1', // undated (size-rotated)
    'other.log.2000-01-01', 'application.log.2000-01-01.bak', 'application.logx.2000-01-01',
    '.application.log-audit.json', '.2f5ff3169d8290098f87050ef0b21dc737d2244d-audit.json'
  ];
  const deleted = [
    'application.log.2026-11-10.gz', // 30.5 days
    'application.log.2026-10-01',
    'application.log.2026-10-02.gz.tmp',
    'application.log.2026-12-07.gz.tmp' // lock untouched for 2 days
  ];
  for (const name of [...kept, ...deleted]) touch(path.join(dir, name), now - 2 * hour);
  fs.utimesSync(path.join(dir, 'application.log.2026-12-07.gz.tmp'), (now - 48 * hour) / 1000, (now - 48 * hour) / 1000);
  fs.utimesSync(path.join(dir, 'application.log'), new Date(2000, 0, 1) / 1000, new Date(2000, 0, 1) / 1000);

  const errors = [];
  const past = sweepLogFolder({ filename, days: 30, currentFile: filename + '.2026-12-10', now, onError: (err) => errors.push(err) });
  assert.deepEqual(errors, []);
  assert.deepEqual(past, [path.join(dir, 'application.log.2026-12-09')]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...kept].sort());
  // no retention configured: nothing expires, stale locks still go
  touch(path.join(dir, 'application.log.2000-01-01'));
  sweepLogFolder({ filename, days: null, currentFile: filename + '.2026-12-10', now });
  assert.ok(fs.existsSync(path.join(dir, 'application.log.2000-01-01')));
  // a missing folder is not an error
  assert.deepEqual(sweepLogFolder({ filename: path.join(dir, 'gone', 'a.log'), days: 30, now, onError: (err) => errors.push(err) }), []);
  assert.deepEqual(errors, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a level change keeps the audit file; the hash-named audits of dev-boiler <= 1.2.10 are removed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-audit-'));
  const filename = path.join(dir, 'application.log');
  const legacy = path.join(dir, '.2f5ff3169d8290098f87050ef0b21dc737d2244d-audit.json');
  const foreign = path.join(dir, '.' + 'a'.repeat(40) + '-audit.json');
  const torn = path.join(dir, '.' + 'b'.repeat(40) + '-audit.json');
  const entry = (name) => ({ date: 1, name, hash: 'x' });
  fs.writeFileSync(legacy, JSON.stringify({ files: [entry('/app/logs/application.log.2026-12-08'), entry('/app/logs/application.log.2026-12-09')] }));
  fs.writeFileSync(foreign, JSON.stringify({ files: [entry('/app/logs/other.log.2026-12-09')] }));
  fs.writeFileSync(torn, '{"keep": {"days": tr');

  const info = createRotatedFileTransport({ filename, level: 'info', maxFiles: '30d' });
  await new Promise((resolve) => info.once('new', resolve));
  const debug = createRotatedFileTransport({ filename, level: 'debug', maxFiles: '30d' });
  await new Promise((resolve) => debug.once('new', resolve));
  assert.equal(info.logStream.auditLog.auditLog, path.join(dir, '.application.log-audit.json'));
  assert.equal(debug.logStream.auditLog.auditLog, info.logStream.auditLog.auditLog);
  assert.equal(auditFilePath(filename), info.logStream.auditLog.auditLog);
  assert.ok(!fs.existsSync(legacy), 'our legacy audit removed');
  assert.ok(fs.existsSync(foreign), 'an audit of another file kept');
  assert.ok(fs.existsSync(torn), 'an unreadable audit kept');
  info.close();
  debug.close();
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a torn audit file still yields retention and archiving, through the sweep', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-torn-'));
  const filename = path.join(dir, 'application.log');
  fs.writeFileSync(auditFilePath(filename), '{"keep": {"days": true, "amount": 30}, "files": [{"da');
  const expired = filename + '.2000-01-01';
  const past = filename + '.' + ymd(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
  fs.writeFileSync(expired, 'expired\n');
  fs.writeFileSync(expired + '.gz', 'expired\n');
  fs.writeFileSync(past, 'old line\n');

  const errors = [];
  const transport = createRotatedFileTransport({ filename, maxFiles: '30d', archiveDelayMs: 50, onError: (err) => errors.push(err) });
  assert.equal(transport.logStream.auditLog, null, 'file-stream-rotator gave up on the torn audit');
  await new Promise((resolve) => setTimeout(resolve, 400));
  transport.close();
  assert.deepEqual(errors, []);
  assert.ok(!fs.existsSync(expired) && !fs.existsSync(expired + '.gz'), 'expired files deleted');
  assert.ok(!fs.existsSync(past), 'past plain file archived');
  assert.equal(zlib.gunzipSync(fs.readFileSync(past + '.gz')).toString(), 'old line\n');
  assert.ok(fs.existsSync(filename + '.' + ymd(new Date())), 'current file kept');
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4 processes sweeping one folder at once: no crash, no error, same result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-sweep4-'));
  const filename = path.join(dir, 'application.log');
  for (let i = 0; i < 300; i++) {
    const name = filename + '.' + ymd(new Date(2020, 0, 1 + i));
    touch(i % 2 ? name : name + '.gz');
  }
  const kept = ['application.log.2026-12-10', 'application.log.2026-12-09', 'application.log.2026-12-01.gz', 'application.log'];
  for (const name of kept) touch(path.join(dir, name));

  const startAt = Date.now() + 500;
  const results = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => {
    const child = fork(path.join(__dirname, 'fixtures', 'sweeper.js'), [filename, startAt, 30], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const result = { stderr: '', past: null };
    child.stderr.on('data', (d) => { result.stderr += d; });
    child.on('message', (m) => { result.past = m.past; });
    child.on('exit', (code) => resolve({ ...result, code }));
  })));
  for (const r of results) {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.equal(r.past, 1);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), kept.sort());
  fs.rmSync(dir, { recursive: true, force: true });
});
