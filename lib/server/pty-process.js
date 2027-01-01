// Shared PTY spawn helper: wrap an argv in script(1) so the child sees a real
// TTY. Extracted for the claude-code-local rescue feature (login PTY + the
// no-tmux hosting fallback); watchdog-terminal.js predates it and still
// carries its own interactive-shell variant (TODO: unify once this lands).
//
// Linux script(1) only takes the command as a -c STRING, so this helper
// refuses any token outside a strict allowlist instead of attempting shell
// quoting — callers pass fixed literals ("claude", "auth", "login", absolute
// paths), never user input, and a validator that throws is safer than an
// escaper that might be wrong (the tmux path avoids strings entirely; this is
// the one place a string is unavoidable).
const { spawn, spawnSync } = require("child_process");

const kSafeTokenPattern = /^[A-Za-z0-9._/=,:@%+-]+$/;

// Memoized: script(1) availability cannot change at runtime, and the probe is
// a synchronous subprocess that would otherwise block the event loop on every
// start attempt on tmux-less hosts.
let hasScriptCommandMemo = null;
const hasScriptCommand = () => {
  if (hasScriptCommandMemo !== null) return hasScriptCommandMemo;
  try {
    const result = spawnSync("sh", ["-c", "command -v script >/dev/null 2>&1"], {
      stdio: "ignore",
    });
    hasScriptCommandMemo = result.status === 0;
  } catch {
    hasScriptCommandMemo = false;
  }
  return hasScriptCommandMemo;
};

// Node gives a child's "pipe" stdio a socket, and BSD script (macOS) exits on a
// socket stdin ("tcgetattr/ioctl: Operation not supported on socket"). `cat`
// relays it through a real pipe, which script accepts; `exec` keeps script as
// the process that gets the session's signals, and `cat` ends when stdin closes.
// The command is a literal; the argv only arrives through "$@".
const buildBsdScriptSpawn = (commandArgv) => ({
  file: "/bin/bash",
  args: ["-c", 'exec script -q /dev/null "$@" < <(cat)', "bash", ...commandArgv],
});

const spawnInPty = (
  commandArgv,
  { cwd, env, spawnImpl = spawn, platform = process.platform } = {},
) => {
  if (!Array.isArray(commandArgv) || commandArgv.length === 0) {
    throw new Error("spawnInPty: commandArgv must be a non-empty array");
  }
  for (const token of commandArgv) {
    if (typeof token !== "string" || !kSafeTokenPattern.test(token)) {
      throw new Error(
        `spawnInPty: refusing token ${JSON.stringify(token)} — only fixed literal argv is supported`,
      );
    }
  }
  const options = {
    cwd,
    env: { ...env, TERM: env?.TERM || "xterm-256color" },
    stdio: "pipe",
  };
  if (platform === "darwin") {
    // BSD script takes the command as real argv — no string form needed.
    const { file, args } = buildBsdScriptSpawn(commandArgv);
    return spawnImpl(file, args, options);
  }
  // util-linux script: -f flushes per write so readers see output live.
  return spawnImpl(
    "script",
    ["-q", "-f", "-c", commandArgv.join(" "), "/dev/null"],
    options,
  );
};

module.exports = { buildBsdScriptSpawn, spawnInPty, hasScriptCommand, kSafeTokenPattern };
