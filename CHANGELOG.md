# Changelog

## 1.2.12

- Security: js-yaml `^4.3.3` (4.3.2 and later fix the open js-yaml advisories; config files are parsed with it). Lockfile updates
  for the dev tools' brace-expansion, flatted, lodash, minimatch and picomatch.

## 1.2.11

- Log retention (`rotation.days`) no longer depends on the audit file alone. At start and at each new day, the log
  folder is swept: dated files (`<path>.YYYY-MM-DD`, `.gz`, and `.gz.tmp` locks) older than `days` are deleted
  whatever the audit says, and archive locks untouched for a day are removed. Two ways files were kept forever are
  closed: a change of `logs:file:level` or of the path renamed the audit file (a hash of the options), orphaning every
  file it tracked; and a torn write of the audit, which every process rewrites in place, left a process with no
  retention for its lifetime. Undated files and other names are never touched.
- The audit file is now `.<file name>-audit.json`, independent of the level. The hash-named audit files of earlier
  versions are removed at start when every file they track belongs to this log.
- At start, past files left plain are archived from a listing of the folder, not from the audit.
- `object-hash` is no longer a direct dependency.

## 1.2.10

- Daily log rotation is safe with several processes on one file (a cluster primary and its workers). Each process used
  to gzip yesterday's file on its own: two could write the same `.gz` at once, and one crashed with `ENOENT` on the
  unlink when a sibling had already removed the file. Yesterday's file is now archived once, under a lock, a few
  seconds after the day changes, and written to `<file>.gz` only when complete.
- A rotation or log-file stream error is printed to stderr instead of crashing the process.
- At start, past files still plain (a restart across midnight) are archived.
- The retention audit file keeps its 1.2.8 name, so files already tracked are still deleted after `rotation.days`.
