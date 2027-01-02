// Tests for things that exist only on Linux and macOS: file modes, /proc, shell
// scripts, signals, socket files. The AlphaClaw server does not run on Windows,
// but people develop there, so these tests are skipped there and nowhere else.
//
//   itOnUnix("needs /proc")("reads the process table", () => { ... });
//   describeOnUnix("starts a shell script")("git shim", () => { ... });
//
// Say why in the first argument. CI checks that every test skipped on Windows
// passes on Linux and macOS (scripts/ci/platform-coverage.mjs).
const kIsWindows = process.platform === "win32";

const onUnix = (testApi, name) => (reason) => {
  if (typeof reason !== "string" || !reason.trim()) throw new Error(`${name} needs the reason as text`);
  return kIsWindows ? testApi.skip : testApi;
};

const itOnUnix = onUnix(it, "itOnUnix");
const describeOnUnix = onUnix(describe, "describeOnUnix");

// Windows reports 0666 or 0444 for every file, so there is no mode to check.
// On Linux and macOS this is a normal assertion.
const expectMode = (target, mode, { fsModule = require("fs"), lstat = false } = {}) => {
  if (kIsWindows) return;
  const stat = lstat ? fsModule.lstatSync(target) : fsModule.statSync(target);
  expect((stat.mode & 0o777).toString(8)).toBe(mode.toString(8));
};

module.exports = { kIsWindows, itOnUnix, describeOnUnix, expectMode };
