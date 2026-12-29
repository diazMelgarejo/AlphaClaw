const { execFileSync, execSync, spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { toPosixPath } = require("../helpers/posix-paths");

// "alphaclaw start" is refused on Windows, so tests that need it to run are
// skipped there. macOS and Linux still run them.
const kIsWindows = process.platform === "win32";

describe("bin/alphaclaw port check", () => {
  let tmpDir;
  let tmpHome;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-test-"));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-home-"));
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch {}
    try {
      if (fs.existsSync(tmpHome)) {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    } catch {}
  });

  const binPath = path.resolve(__dirname, "../../bin/alphaclaw.js");

  it("applies --root-dir before loading project modules", () => {
    const preloadPath = path.join(tmpDir, "capture-bootstrap-root.js");
    const capturePath = path.join(tmpDir, "captured-bootstrap-root.txt");
    fs.writeFileSync(
      preloadPath,
      `
const fs = require("fs");
const Module = require("module");
const path = require("path");
const capturePath = process.env.ALPHACLAW_CAPTURE_ROOT_PATH;
const realLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (String(request || "").endsWith("/lib/cli/git-runtime")) {
    fs.writeFileSync(capturePath, process.env.ALPHACLAW_ROOT_DIR || "");
  }
  return realLoad.apply(this, arguments);
};
      `.trim(),
    );

    const env = {
      ...process.env,
      ALPHACLAW_CAPTURE_ROOT_PATH: capturePath,
      NODE_OPTIONS: `--require="${toPosixPath(preloadPath)}"`,
    };
    delete env.ALPHACLAW_ROOT_DIR;
    execSync(`node "${binPath}" --root-dir "${tmpDir}" --version`, {
      stdio: "pipe",
      encoding: "utf8",
      env,
    });

    expect(fs.readFileSync(capturePath, "utf8")).toBe(tmpDir);
  });

  it("allows git-sync on Node versions below OpenClaw's runtime minimum", () => {
    const preloadPath = path.join(tmpDir, "override-node-version.js");
    fs.writeFileSync(
      preloadPath,
      `Object.defineProperty(process.versions, "node", { value: "22.22.3" });`,
    );

    let output = "";
    let status = 0;
    try {
      execSync(`node --require="${preloadPath}" "${binPath}" git-sync`, {
        stdio: "pipe",
        encoding: "utf8",
        env: { ...process.env, ALPHACLAW_ROOT_DIR: tmpDir, HOME: tmpHome, USERPROFILE: tmpHome },
      });
    } catch (error) {
      status = error.status;
      output = `${error.stdout || ""}${error.stderr || ""}`;
    }

    expect(status).toBe(1);
    expect(output).toContain("Missing --message for git-sync");
    expect(output).not.toContain("Node.js 22.22.3 is not supported");
  });

  it("commits git-sync messages with shell characters unchanged", () => {
    const git = (cwd, ...args) =>
      execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
    const remoteDir = path.join(tmpDir, "remote.git");
    const openclawDir = path.join(tmpDir, ".openclaw");
    fs.mkdirSync(openclawDir);
    git(tmpDir, "init", "--bare", "-b", "main", remoteDir);
    git(openclawDir, "init", "-b", "main");
    git(openclawDir, "config", "commit.gpgsign", "false");
    git(openclawDir, "remote", "add", "origin", remoteDir);
    fs.writeFileSync(path.join(openclawDir, "notes.txt"), "hello\n");
    const message = `it's "quoted" $(echo run) \`echo run\` %PATH% & more; done`;
    const [realGitPath] = execFileSync(kIsWindows ? "where" : "which", ["git"], {
      encoding: "utf8",
    }).split(/\r?\n/);

    const result = spawnSync(
      process.execPath,
      [binPath, "git-sync", "--message", message, "--file", "notes.txt"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: tmpHome,
          USERPROFILE: tmpHome,
          ALPHACLAW_ROOT_DIR: tmpDir,
          ALPHACLAW_REAL_GIT: realGitPath,
          GITHUB_TOKEN: "test-token",
          GITHUB_WORKSPACE_REPO: "owner/repo",
          // Send the GitHub address to the local repository, so nothing leaves
          // this machine.
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `url.${toPosixPath(remoteDir)}.insteadOf`,
          GIT_CONFIG_VALUE_0: "https://github.com/owner/repo.git",
        },
      },
    );

    expect(`${result.stdout}${result.stderr}`).toContain("Git sync complete");
    expect(result.status).toBe(0);
    expect(git(remoteDir, "log", "-1", "--format=%B", "main")).toBe(message);
  });

  it.runIf(kIsWindows)("refuses to start the server on Windows", () => {
    const result = spawnSync(process.execPath, [binPath, "start"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PORT: "3001",
        SETUP_PASSWORD: "test-password",
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        ALPHACLAW_ROOT_DIR: tmpDir,
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("runs on macOS and Linux only");
    expect(fs.readdirSync(tmpDir)).toEqual([]);
    expect(fs.readdirSync(tmpHome)).toEqual([]);
  });

  it.skipIf(kIsWindows)("exits with error if PORT env var is 18789", () => {
    let output = "";
    let status = 0;
    try {
      execSync(`node "${binPath}" start`, {
        stdio: "pipe",
        encoding: "utf8",
        env: { ...process.env, PORT: "18789", ALPHACLAW_ROOT_DIR: tmpDir, HOME: tmpHome, USERPROFILE: tmpHome }
      });
    } catch (e) {
      status = e.status;
      output = e.stdout + e.stderr;
    }

    expect(status).toBe(1);
    expect(output).toContain("AlphaClaw cannot be started on port 18789");
    expect(output).toContain("reserved for the OpenClaw gateway");
  });

  it.skipIf(kIsWindows)("exits with error if --port flag is 18789", () => {
    let output = "";
    let status = 0;
    try {
      execSync(`node "${binPath}" start --port 18789`, {
        stdio: "pipe",
        encoding: "utf8",
        env: { ...process.env, PORT: "3000", ALPHACLAW_ROOT_DIR: tmpDir, HOME: tmpHome, USERPROFILE: tmpHome }
      });
    } catch (e) {
      status = e.status;
      output = e.stdout + e.stderr;
    }

    expect(status).toBe(1);
    expect(output).toContain("AlphaClaw cannot be started on port 18789");
    expect(output).toContain("reserved for the OpenClaw gateway");
  });

  it.skipIf(kIsWindows)("does not exit if PORT is not 18789 (fails on SETUP_PASSWORD)", () => {
    let output = "";
    let status = 0;
    try {
      // We expect it to fail on SETUP_PASSWORD missing, which is AFTER the port check
      execSync(`node "${binPath}" start`, {
        stdio: "pipe",
        encoding: "utf8",
        env: { ...process.env, PORT: "3001", ALPHACLAW_ROOT_DIR: tmpDir, HOME: tmpHome, USERPROFILE: tmpHome, SETUP_PASSWORD: "" }
      });
    } catch (e) {
      status = e.status;
      output = e.stdout + e.stderr;
    }

    expect(status).toBe(1);
    expect(output).not.toContain("AlphaClaw cannot be started on port 18789");
    expect(output).toContain("SETUP_PASSWORD is missing or empty");
  });

  it.skipIf(kIsWindows)("exports OPENCLAW_STATE_DIR during managed startup", () => {
    const preloadPath = path.join(tmpDir, "capture-openclaw-env.js");
    const capturePath = path.join(tmpDir, "captured-openclaw-env.json");
    fs.writeFileSync(
      preloadPath,
      `
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const childProcess = require("child_process");

const realLoad = Module._load;
const realCopyFileSync = fs.copyFileSync;
const realWriteFileSync = fs.writeFileSync;
const realUnlinkSync = fs.unlinkSync;
const realChmodSync = fs.chmodSync;

const capturePath = process.env.ALPHACLAW_CAPTURE_ENV_PATH;
const testHome = process.env.ALPHACLAW_TEST_HOME;
if (testHome) {
  os.homedir = () => testHome;
}

childProcess.execSync = (command, options = {}) => {
  const cmd = String(command || "");
  if (
    cmd.startsWith("command -v ") ||
    cmd === "pgrep -x cron" ||
    cmd === "cron"
  ) {
    return "";
  }
  if (cmd.startsWith("git ")) {
    return "";
  }
  return "";
};

fs.copyFileSync = (src, dest, ...rest) => {
  const target = String(dest || "");
  if (
    target.startsWith("/usr/local/bin/") ||
    target.startsWith("/etc/cron.d/")
  ) {
    return;
  }
  return realCopyFileSync(src, dest, ...rest);
};

fs.writeFileSync = (targetPath, data, ...rest) => {
  const target = String(targetPath || "");
  if (
    target.startsWith("/usr/local/bin/") ||
    target.startsWith("/etc/cron.d/")
  ) {
    return;
  }
  return realWriteFileSync(targetPath, data, ...rest);
};

fs.unlinkSync = (targetPath, ...rest) => {
  const target = String(targetPath || "");
  if (target.startsWith("/etc/cron.d/")) return;
  return realUnlinkSync(targetPath, ...rest);
};

fs.chmodSync = (targetPath, ...rest) => {
  const target = String(targetPath || "");
  if (target.startsWith("/usr/local/bin/")) return;
  return realChmodSync(targetPath, ...rest);
};

Module._load = function patchedLoad(request, parent, isMain) {
  const parentFile = String(parent && parent.filename ? parent.filename : "");
  if (
    (request === "../lib/server.js" || String(request || "").endsWith("/lib/server.js")) &&
    parentFile.endsWith(path.join("bin", "alphaclaw.js"))
  ) {
    fs.writeFileSync(
      capturePath,
      JSON.stringify({
        HOME: process.env.HOME,
        OPENCLAW_HOME: process.env.OPENCLAW_HOME,
        OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
        OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
        PATH: process.env.PATH,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      }),
    );
    return {};
  }
  return realLoad.apply(this, arguments);
};
      `.trim(),
    );

    execSync(`node "${binPath}" start`, {
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        SETUP_PASSWORD: "test-password",
        ALPHACLAW_ROOT_DIR: tmpDir,
        ALPHACLAW_GIT_SHIM_PATH: path.join(tmpDir, "bin", "git"),
        ALPHACLAW_TEST_HOME: tmpHome,
        ALPHACLAW_CAPTURE_ENV_PATH: capturePath,
        NODE_OPTIONS: `--require="${toPosixPath(preloadPath)}"`,
      },
    });

    const reportedEnv = JSON.parse(fs.readFileSync(capturePath, "utf8"));
    expect(reportedEnv).toEqual(expect.objectContaining({
      HOME: tmpDir,
      OPENCLAW_HOME: tmpDir,
      OPENCLAW_CONFIG_PATH: path.join(tmpDir, ".openclaw", "openclaw.json"),
      OPENCLAW_STATE_DIR: path.join(tmpDir, ".openclaw"),
      XDG_CONFIG_HOME: path.join(tmpDir, ".openclaw"),
    }));
    expect(reportedEnv.PATH.split(path.delimiter)[0]).toBe(path.join(tmpDir, "bin"));

  });

  it.skipIf(kIsWindows).each([true, false])(
    "leaves Git and the config alone at start only when the setup is read-only (%s)",
    (readOnly) => {
      const openclawDir = path.join(tmpDir, ".openclaw");
      const configPath = path.join(openclawDir, "openclaw.json");
      const gitConfigPath = path.join(openclawDir, ".git", "config");
      const git = (...args) => execFileSync("git", args, { cwd: openclawDir, stdio: "pipe" });
      fs.mkdirSync(openclawDir);
      git("init", "-b", "main");
      git("remote", "add", "origin", "https://user@github.com/someone/old-repo.git");
      // The other case checks only Git: a config would start the OpenClaw CLI there.
      if (readOnly) fs.writeFileSync(configPath, '{"channels":{}}');
      fs.writeFileSync(
        path.join(tmpDir, "onboarded.json"),
        JSON.stringify({ onboarded: true, readOnly }),
      );
      const gitConfigBefore = fs.readFileSync(gitConfigPath, "utf8");

      // Only Git runs for real, and it cannot reach the network.
      const preloadPath = path.join(tmpDir, "stub-start.js");
      fs.writeFileSync(
        preloadPath,
        `
const childProcess = require("child_process");
const Module = require("module");
const realLoad = Module._load;
const realExecSync = childProcess.execSync;
childProcess.execSync = (command, options) =>
  String(command).startsWith("git ") ? realExecSync(command, options) : "";
Module._load = function patchedLoad(request) {
  if (String(request).endsWith("lib/server.js")) return {};
  return realLoad.apply(this, arguments);
};
        `.trim(),
      );
      const result = spawnSync(process.execPath, [binPath, "start"], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: tmpHome,
          SETUP_PASSWORD: "test-password",
          TELEGRAM_BOT_TOKEN: "test-telegram-token",
          GITHUB_WORKSPACE_REPO: "someone/new-repo",
          GIT_ALLOW_PROTOCOL: "file",
          ALPHACLAW_ROOT_DIR: tmpDir,
          ALPHACLAW_GIT_SHIM_PATH: path.join(tmpDir, "bin", "git"),
          ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "1",
          NODE_OPTIONS: `--require="${toPosixPath(preloadPath)}"`,
        },
      });

      const gitConfigAfter = fs.readFileSync(gitConfigPath, "utf8");
      if (!readOnly) {
        expect(gitConfigAfter).toContain("https://github.com/someone/new-repo.git");
        return;
      }
      expect(result.stdout).toContain("Setup complete -- starting server");
      // "off" or, where this machine already has a schedule, that it was kept.
      expect(`${result.stdout}${result.stderr}`).toMatch(
        /Read-only setup: (hourly Git sync is off|.* was left in place)/,
      );
      expect(gitConfigAfter).toBe(gitConfigBefore);
      expect(fs.readFileSync(configPath, "utf8")).toBe('{"channels":{}}');
      expect(fs.existsSync(path.join(openclawDir, ".alphaclaw", "hourly-git-sync.sh"))).toBe(false);
    },
  );

  it.skipIf(kIsWindows)("attempts the authorized Gateway lock recovery at a read-only start", () => {
    const openclawDir = path.join(tmpDir, ".openclaw");
    const configPath = path.join(openclawDir, "openclaw.json");
    const callsPath = path.join(tmpDir, "openclaw-calls.jsonl");
    fs.mkdirSync(openclawDir);
    fs.writeFileSync(configPath, '{"channels":{}}');
    fs.writeFileSync(
      path.join(tmpDir, "onboarded.json"),
      JSON.stringify({ onboarded: true, readOnly: true }),
    );

    // No command runs for real; the OpenClaw lock inspection answers "no lock".
    const preloadPath = path.join(tmpDir, "stub-recovery.js");
    fs.writeFileSync(
      preloadPath,
      `
const childProcess = require("child_process");
const fs = require("fs");
const Module = require("module");
const realLoad = Module._load;
childProcess.execSync = () => "";
childProcess.execFileSync = (command, args = []) => {
  if (args.includes("recover-lock")) {
    fs.appendFileSync(process.env.ALPHACLAW_CAPTURE_CALLS_PATH, JSON.stringify(args.slice(1)) + "\\n");
    return JSON.stringify({ present: false });
  }
  return "";
};
Module._load = function patchedLoad(request) {
  if (String(request).endsWith("lib/server.js")) return {};
  return realLoad.apply(this, arguments);
};
      `.trim(),
    );
    const result = spawnSync(process.execPath, [binPath, "start"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: tmpHome,
        SETUP_PASSWORD: "test-password",
        ALPHACLAW_ROOT_DIR: tmpDir,
        ALPHACLAW_GIT_SHIM_PATH: path.join(tmpDir, "bin", "git"),
        ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "1",
        ALPHACLAW_RECOVER_GATEWAY_LOCK: "1",
        ALPHACLAW_CAPTURE_CALLS_PATH: callsPath,
        NODE_OPTIONS: `--require="${toPosixPath(preloadPath)}"`,
      },
    });

    expect(result.stdout).toContain("Setup complete -- starting server");
    expect(fs.readFileSync(callsPath, "utf8").trim().split("\n")).toEqual([
      JSON.stringify(["gateway", "recover-lock", "--json"]),
    ]);
    expect(fs.readFileSync(configPath, "utf8")).toBe('{"channels":{}}');
  });

  it.skipIf(kIsWindows)("creates a gogcli compatibility symlink under the managed home", () => {
    const preloadPath = path.join(tmpDir, "capture-openclaw-env.js");
    fs.writeFileSync(
      preloadPath,
      `
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const childProcess = require("child_process");

const realLoad = Module._load;
const realCopyFileSync = fs.copyFileSync;
const realWriteFileSync = fs.writeFileSync;
const realUnlinkSync = fs.unlinkSync;
const realChmodSync = fs.chmodSync;

const testHome = process.env.ALPHACLAW_TEST_HOME;
if (testHome) {
  os.homedir = () => testHome;
}

childProcess.execSync = (command, options = {}) => {
  const cmd = String(command || "");
  if (
    cmd.startsWith("command -v ") ||
    cmd === "pgrep -x cron" ||
    cmd === "cron"
  ) {
    return "";
  }
  if (cmd.startsWith("git ")) {
    return "";
  }
  return "";
};

fs.copyFileSync = (src, dest, ...rest) => {
  const target = String(dest || "");
  if (
    target.startsWith("/usr/local/bin/") ||
    target.startsWith("/etc/cron.d/")
  ) {
    return;
  }
  return realCopyFileSync(src, dest, ...rest);
};

fs.writeFileSync = (targetPath, data, ...rest) => {
  const target = String(targetPath || "");
  if (
    target.startsWith("/usr/local/bin/") ||
    target.startsWith("/etc/cron.d/")
  ) {
    return;
  }
  return realWriteFileSync(targetPath, data, ...rest);
};

fs.unlinkSync = (targetPath, ...rest) => {
  const target = String(targetPath || "");
  if (target.startsWith("/etc/cron.d/")) return;
  return realUnlinkSync(targetPath, ...rest);
};

fs.chmodSync = (targetPath, ...rest) => {
  const target = String(targetPath || "");
  if (target.startsWith("/usr/local/bin/")) return;
  return realChmodSync(targetPath, ...rest);
};

Module._load = function patchedLoad(request, parent, isMain) {
  const parentFile = String(parent && parent.filename ? parent.filename : "");
  if (
    (request === "../lib/server.js" || String(request || "").endsWith("/lib/server.js")) &&
    parentFile.endsWith(path.join("bin", "alphaclaw.js"))
  ) {
    return {};
  }
  return realLoad.apply(this, arguments);
};
      `.trim(),
    );

    execSync(`node "${binPath}" start`, {
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        SETUP_PASSWORD: "test-password",
        ALPHACLAW_ROOT_DIR: tmpDir,
        ALPHACLAW_TEST_HOME: tmpHome,
        NODE_OPTIONS: `--require="${toPosixPath(preloadPath)}"`,
      },
    });

    const compatPath = path.join(tmpDir, ".config", "gogcli");
    const managedPath = path.join(tmpDir, ".openclaw", "gogcli");
    expect(fs.lstatSync(compatPath).isSymbolicLink()).toBe(true);
    expect(path.resolve(path.dirname(compatPath), fs.readlinkSync(compatPath))).toBe(
      managedPath,
    );
  });

  it.skipIf(kIsWindows)("does not replace an existing gogcli config directory", () => {
    const preloadPath = path.join(tmpDir, "capture-openclaw-env.js");
    fs.writeFileSync(
      preloadPath,
      `
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const childProcess = require("child_process");

const realLoad = Module._load;
const realCopyFileSync = fs.copyFileSync;
const realWriteFileSync = fs.writeFileSync;
const realUnlinkSync = fs.unlinkSync;
const realChmodSync = fs.chmodSync;

const testHome = process.env.ALPHACLAW_TEST_HOME;
if (testHome) {
  os.homedir = () => testHome;
}

childProcess.execSync = (command, options = {}) => {
  const cmd = String(command || "");
  if (
    cmd.startsWith("command -v ") ||
    cmd === "pgrep -x cron" ||
    cmd === "cron"
  ) {
    return "";
  }
  if (cmd.startsWith("git ")) {
    return "";
  }
  return "";
};

fs.copyFileSync = (src, dest, ...rest) => {
  const target = String(dest || "");
  if (
    target.startsWith("/usr/local/bin/") ||
    target.startsWith("/etc/cron.d/")
  ) {
    return;
  }
  return realCopyFileSync(src, dest, ...rest);
};

fs.writeFileSync = (targetPath, data, ...rest) => {
  const target = String(targetPath || "");
  if (
    target.startsWith("/usr/local/bin/") ||
    target.startsWith("/etc/cron.d/")
  ) {
    return;
  }
  return realWriteFileSync(targetPath, data, ...rest);
};

fs.unlinkSync = (targetPath, ...rest) => {
  const target = String(targetPath || "");
  if (target.startsWith("/etc/cron.d/")) return;
  return realUnlinkSync(targetPath, ...rest);
};

fs.chmodSync = (targetPath, ...rest) => {
  const target = String(targetPath || "");
  if (target.startsWith("/usr/local/bin/")) return;
  return realChmodSync(targetPath, ...rest);
};

Module._load = function patchedLoad(request, parent, isMain) {
  const parentFile = String(parent && parent.filename ? parent.filename : "");
  if (
    (request === "../lib/server.js" || String(request || "").endsWith("/lib/server.js")) &&
    parentFile.endsWith(path.join("bin", "alphaclaw.js"))
  ) {
    return {};
  }
  return realLoad.apply(this, arguments);
};
      `.trim(),
    );

    const compatPath = path.join(tmpDir, ".config", "gogcli");
    fs.mkdirSync(compatPath, { recursive: true });
    fs.writeFileSync(path.join(compatPath, "config.json"), "{}");

    execSync(`node "${binPath}" start`, {
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        SETUP_PASSWORD: "test-password",
        ALPHACLAW_ROOT_DIR: tmpDir,
        ALPHACLAW_TEST_HOME: tmpHome,
        NODE_OPTIONS: `--require="${toPosixPath(preloadPath)}"`,
      },
    });

    expect(fs.lstatSync(compatPath).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(compatPath, "config.json"))).toBe(true);
  });
});
