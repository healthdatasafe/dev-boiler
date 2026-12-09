const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A second init() is the normal path on every bridge worker start: it must be
// logged at debug, not warn (B-2026-12-09-14).

test('a second init() is skipped and logged at debug, not warn', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boiler-init-'));
  fs.writeFileSync(path.join(dir, 'default-config.yml'), [
    'logs:',
    '  console:',
    '    active: false',
    '    level: info',
    '    format: {}',
    '  file:',
    '    active: false',
    '  custom:',
    '    active: true',
    '    path: ' + JSON.stringify(path.join(__dirname, 'captureLogger.js')),
    '    settings: {}',
    '  skipUncaughtException: true',
    ''
  ].join('\n'));

  const boiler = require('../src');
  boiler.init({ appName: 'double-init', baseConfigDir: dir });
  assert.equal(boiler.init({ appName: 'double-init-2', baseConfigDir: dir }), boiler);

  const skip = global.__captured.filter((e) => /Skipping initialization/.test(e.message));
  assert.equal(skip.length, 1, 'expected one skip message');
  assert.equal(skip[0].level, 'debug');
  assert.equal(skip[0].key, 'double-init:boiler');
  assert.ok(skip[0].message.endsWith('appName: double-init'));
  assert.equal(global.__captured.filter((e) => e.level === 'warn').length, 0, 'no warn logged');
});
