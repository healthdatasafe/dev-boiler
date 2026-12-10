// Child process for rotation.test.js: one of several processes sweeping the same
// log folder at once, like a cluster primary and its workers at start.
// argv: <filename> <startAt ms> <days>
const { sweepLogFolder } = require('../../src/rotatedFileTransport');

const [filename, startAt, days] = process.argv.slice(2);
setTimeout(() => {
  const past = sweepLogFolder({
    filename,
    days: Number(days),
    currentFile: filename + '.2026-12-10',
    now: new Date(2026, 11, 10, 12).getTime(),
    onError: (err, what) => console.error('SWEEP ERROR', what, err.message)
  });
  process.send({ past: past.length }, () => process.exit(0));
}, Math.max(0, Number(startAt) - Date.now()));
