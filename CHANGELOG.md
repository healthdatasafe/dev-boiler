# Changelog

## 1.2.10

- Daily log rotation is safe with several processes on one file (a cluster primary and its workers). Each process used
  to gzip yesterday's file on its own: two could write the same `.gz` at once, and one crashed with `ENOENT` on the
  unlink when a sibling had already removed the file. Yesterday's file is now archived once, under a lock, a few
  seconds after the day changes, and written to `<file>.gz` only when complete.
- A rotation or log-file stream error is printed to stderr instead of crashing the process.
- At start, past files still plain (a restart across midnight) are archived.
- The retention audit file keeps its 1.2.8 name, so files already tracked are still deleted after `rotation.days`.
