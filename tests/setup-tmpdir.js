// Vitest globalSetup: one private TMPDIR per suite run, removed at teardown.
//
// WHY: hundreds of hermetic tests call `fs.mkdtempSync(path.join(os.tmpdir(),
// "<prefix>-"))` and many never remove the directory (a throw before the
// cleanup, an `afterAll` that a SIGTERMed fork never reaches, or simply no
// cleanup at all). Measured on a dev box after ~45 full runs: 139 770 entries
// and 7 GB under /tmp. Fixing every call site is a losing race — new tests
// keep arriving — so the run owns its temp root instead: this hook runs in
// the main vitest process BEFORE any worker fork is spawned, so the workers
// inherit TMPDIR and `os.tmpdir()` (which re-reads the env on every call on
// POSIX) resolves inside the per-run directory. Teardown removes the whole
// tree in one call. The path is guarded so a mis-set env can never point the
// recursive delete at anything but the directory this hook created.
//
// Opt out with ALPHACLAW_KEEP_TEST_TMPDIR=1 (the path is printed) when a
// failing test's scratch files are worth inspecting.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const kRunTmpPrefix = "alphaclaw-vitest-run-";
const kKeepEnv = "ALPHACLAW_KEEP_TEST_TMPDIR";
const kDarwinRunTmpPrefix = "ac-vt-";

// A Unix socket path holds about 103 bytes on macOS, and os.tmpdir() there
// (/var/folders/...) plus the long prefix leaves too little of it for the
// sockets tests make. macOS roots the run folder at /tmp's real path instead,
// still one private (0700, mkdtemp) folder per run.
export const resolveRunTmpPlace = ({ platform = process.platform, tmpdir = os.tmpdir(), realpath = fs.realpathSync } = {}) =>
  platform === "darwin"
    ? { root: realpath("/tmp"), prefix: kDarwinRunTmpPrefix }
    : { root: realpath(tmpdir), prefix: kRunTmpPrefix };

export default async function setupRunTmpdir() {
  const { root, prefix } = resolveRunTmpPlace();
  const runDir = fs.mkdtempSync(path.join(root, prefix));
  // macOS gives a new folder its parent's group, here /tmp's (wheel), and then
  // drops a setgid bit set by someone outside that group. Use our own group.
  if (process.platform === "darwin") fs.chownSync(runDir, process.getuid(), process.getgid());
  // TMP/TEMP are read by nothing on POSIX but cost nothing and keep the
  // three conventional names consistent for any child process the tests spawn.
  for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = runDir;
  // A gateway launch links OpenClaw's archive read cache out of
  // /tmp/openclaw (openclaw-archive-read-cache.js); tests get their own root.
  if (!process.env.ALPHACLAW_OPENCLAW_TMP_ROOT) process.env.ALPHACLAW_OPENCLAW_TMP_ROOT = path.join(runDir, "openclaw");
  // No session-bus autolaunch from the suite. Tests that execute real host
  // binaries (the bin/ CLI tests run `alphaclaw`, which shells out to `gog`
  // when it is installed) otherwise make libdbus/GLib fork a
  // `dbus-daemon --session` per call that outlives the run: 1 327 orphaned
  // daemons and their /tmp/dbus-* sockets were counted on one dev box.
  // An address with an unknown transport fails fast and never autolaunches.
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) process.env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  return () => {
    if (process.env[kKeepEnv] === "1") {
      process.stderr.write(`[setup-tmpdir] kept ${runDir} (${kKeepEnv}=1)\n`);
      return;
    }
    const resolved = path.resolve(runDir);
    // Fail closed: only ever delete the directory this very hook created.
    if (path.dirname(resolved) !== root || !path.basename(resolved).startsWith(prefix)) {
      process.stderr.write(`[setup-tmpdir] refusing to remove unexpected path ${resolved}\n`);
      return;
    }
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  };
}
