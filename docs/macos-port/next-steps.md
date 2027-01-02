# Linux and macOS: what CI checks, and what comes next

Written on 2027-01-01, updated on 2027-01-02. Update it when a step is done. The older
[plan.md](plan.md) describes how the port started.

## What CI checks today

| Job | What it proves |
| --- | --- |
| `test (24)`, `test (26)` | The whole suite on Linux, on both supported Node lines. The inventory guard fails a pull request in which a test that ran on Linux no longer runs |
| `Platform (macos-latest)` | The whole suite on a real Mac. `tests/server/macos-real-tools.test.js` uses the real `lsof`, `ps` and `vm_stat` |
| `Platform (windows-latest)` | The tests that make sense for people who develop on Windows. A failure fails the job. The server itself refuses to start there |
| `Platform coverage` | Every test runs on Linux and on macOS. The exceptions are listed in `tests/platform-only.json`, with the reason and the exact number |

## How to write a fix so that CI covers it

1. **Path rules:** pass the path module in, and test with `path.posix` and `path.win32`. Both then run
   on Linux. Example: `tests/server/git-sync-work-tree.test.js`.
2. **Output of a system tool:** keep the parser apart from the call. Test the parser everywhere with
   recorded output, and the call with the real tool on the system that has it.
3. **The system's name:** take `platform` as a parameter with `process.platform` as its default, and
   test every value.
4. **Something only Linux and macOS have:** `itOnUnix("reason")` or `describeOnUnix("reason")` from
   `tests/helpers/platforms.js`. For file modes, `expectMode`.
5. **Something only one of them has:** skip it on the other and add it to `tests/platform-only.json`.
   First ask whether point 2 makes that unnecessary.

A run with a changed `process.platform` proves the branches, not the system. Seven faults stayed
hidden that way until the first run on a real Mac.

## Next steps

1. **Try on a Mac in use:** a real Claude sign-in, and `/tmp` cleanup with `ALPHACLAW_TMP_EVICT=on`
   over several days. CI cannot do either.
2. **Try `recover-lock`** with the pinned OpenClaw version on both systems.
3. **Make the checks required.** On 2027-01-02 `diazMelgarejo/AlphaClaw` has no branch rules, so a red
   check, Linux included, does not stop a merge. The owner sets them in the repository's settings:
   `test (24)` and `gate` now, the macOS job, the Windows job and `Platform coverage` once they have
   been green for a week. macOS machines are sometimes unavailable: then rerun only that job.
4. **Shorten `tests/platform-only.json`.** Start with the tests that run only on Linux because they
   read `/proc`, and give them the macOS source as well. About 35 more could run on the macOS machine
   if its job installed `flock`, `nginx`, `caddy` and `tmux` with Homebrew. That would also prove the
   operator lock (`ALPHACLAW_BOX_LOCK_PATH`) on a Mac, which today needs `flock` from Homebrew.

## Before anyone adds Windows as a server

`alphaclaw start` refuses to run there, and that must stay until the relay guard knows drive letters
and Windows links. Today it would hold ordinary files and let some protected ones through. File modes
would also need a replacement based on Windows permissions.
