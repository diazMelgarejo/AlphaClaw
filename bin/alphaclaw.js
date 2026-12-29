#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, execSync } = require("child_process");

// Apply global path/port flags before loading project modules. Several of those
// modules derive filesystem constants at require time, so waiting for the main
// argument parser would make --root-dir point only part of the process at the
// requested root.
const bootstrapArgs = process.argv.slice(2);
const bootstrapFlagValue = (flag) => {
  const index = bootstrapArgs.indexOf(flag);
  return index >= 0 && index + 1 < bootstrapArgs.length
    ? bootstrapArgs[index + 1]
    : undefined;
};
const bootstrapRootDir = bootstrapFlagValue("--root-dir");
if (bootstrapRootDir) process.env.ALPHACLAW_ROOT_DIR = bootstrapRootDir;
const bootstrapPort = bootstrapFlagValue("--port");
if (bootstrapPort) process.env.PORT = bootstrapPort;

const {
  normalizeGitSyncFilePath,
  validateGitSyncFilePath,
} = require("../lib/cli/git-sync");
const {
  shouldSkipSystemCronInstall,
  resolveGitAskPassPath,
  resolveGitShimPath,
  prependGitShimDirToPath,
  resolveRealGitPath,
  shouldRefreshHourlyGitSyncScript,
} = require("../lib/cli/git-runtime");
const {
  ensureMainUpstream,
  restoreMissingOpenclawConfigFromRemote,
} = require("../lib/cli/openclaw-config-restore");
const { stopHourlySyncForReadOnly } = require("../lib/cli/read-only-sync");
const { buildSecretReplacements } = require("../lib/server/helpers");
const {
  ensureLegacyCompatibilityDefaults,
  migrateLegacyTelegramStreamingConfig,
} = require("../lib/server/openclaw-config-migrations");
const {
  recoverGatewayLockBeforeStart,
  runOpenclawDoctorPreflight,
} = require("../lib/server/openclaw-doctor-preflight");
const {
  reconcileOpenclawChannelPlugins,
} = require("../lib/server/openclaw-channel-plugin-preflight");
const {
  migrateManagedInternalFiles,
} = require("../lib/server/internal-files-migration");
const {
  applySystemCronConfig,
  normalizeCronPlatform,
  readSystemCronConfig,
  startManagedScheduler,
} = require("../lib/server/system-cron");
const { getBinPath, kSystemBinDir } = require("../lib/platform");
const { sanitizeOpenclawConfig } = require("../lib/server/openclaw-config");
const { isReadOnlyOnboarding } = require("../lib/server/onboarding/state");
const { assertSupportedNodeVersion } = require("../lib/node-runtime");

const kUsageTrackerPluginPath = path.resolve(
  __dirname,
  "..",
  "lib",
  "plugin",
  "usage-tracker",
);
const prependPathEntry = (entryPath) => {
  const currentPath = String(process.env.PATH || "");
  const entries = currentPath
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter(Boolean);
  if (entries.includes(entryPath)) return;
  process.env.PATH = [entryPath, ...entries].join(path.delimiter);
};

const isWritableDirectory = (dirPath) => {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const findFileRecursive = (rootPath, fileName) => {
  const pending = [rootPath];
  while (pending.length) {
    const currentPath = pending.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);
      if (entry.isFile() && entry.name === fileName) return entryPath;
      if (entry.isDirectory()) pending.push(entryPath);
    }
  }
  return "";
};

const installTarballBinary = ({
  url,
  binaryName,
  installDir,
  logLabel,
}) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-bin-"));
  const tarballPath = path.join(tempDir, `${binaryName}.tar.gz`);
  try {
    execFileSync("curl", ["-fsSL", url, "-o", tarballPath], {
      stdio: "inherit",
    });
    execFileSync("tar", ["-xzf", tarballPath, "-C", tempDir], {
      stdio: "inherit",
    });
    const extractedBinaryPath = findFileRecursive(tempDir, binaryName);
    if (!extractedBinaryPath) {
      throw new Error(`Could not find ${binaryName} in downloaded archive`);
    }
    const targetPath = path.join(installDir, binaryName);
    fs.copyFileSync(extractedBinaryPath, targetPath);
    fs.chmodSync(targetPath, 0o755);
    console.log(`[alphaclaw] ${logLabel} installed at ${targetPath}`);
    return targetPath;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
};

// ---------------------------------------------------------------------------
// Parse CLI flags
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

const flagValue = (argv, ...flags) => {
  for (const flag of flags) {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < argv.length) {
      return argv[idx + 1];
    }
  }
  return undefined;
};

const kGlobalValueFlags = new Set(["--root-dir", "--port"]);
const splitGlobalAndCommandArgs = (argv) => {
  const globalArgs = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (!token.startsWith("-")) break;
    globalArgs.push(token);
    if (kGlobalValueFlags.has(token) && index + 1 < argv.length) {
      globalArgs.push(argv[index + 1]);
      index += 2;
      continue;
    }
    index += 1;
  }
  return {
    globalArgs,
    commandArgs: argv.slice(index),
  };
};

const { globalArgs, commandArgs } = splitGlobalAndCommandArgs(args);
const command = commandArgs[0];
const commandScope = commandArgs[1];
const commandAction = commandArgs[2];

const pkg = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"),
);

if (
  args.includes("--version") ||
  args.includes("-v") ||
  command === "version"
) {
  console.log(pkg.version);
  process.exit(0);
}

if (!command || command === "help" || args.includes("--help")) {
  console.log(`
alphaclaw v${pkg.version}

Usage: alphaclaw <command> [options]

Commands:
  start     Start the AlphaClaw server (Setup UI + gateway manager)
  git-sync  Commit and push /data/.openclaw safely using GITHUB_TOKEN
  doctor finding complete  Mark a queued Doctor finding fixed after verification
  telegram topic add  Add/update Telegram topic mapping by thread ID
  version   Print version

Global options:
--version, -v       Print version
--help              Show this help message

start options:
--root-dir <path>   Persistent data directory (default: ~/.alphaclaw)
--port <number>     Server port (default: 3000)

git-sync options:
  --message, -m <text> Commit message
  --file, -f <path>    Optional file path in .openclaw to sync only one file

telegram topic add options:
  --thread <id>       Telegram thread ID
  --name <text>       Topic name
  --system <text>     Optional system instructions
  --agent <id>        Optional agent ID for per-topic routing
  --group <id>        Optional group ID override (auto-resolves when one group exists)

doctor finding complete options:
  --id <id>           Doctor finding ID
  --run <run-id>      Queued fix run ID
  --token <token>     One-time completion token

Examples:
  alphaclaw git-sync --message "sync workspace"
  alphaclaw git-sync --message "update config" --file "workspace/app/config.json"
  alphaclaw telegram topic add --thread 12 --name "Testing"
  alphaclaw telegram topic add --thread 12 --name "Testing" --system "Handle QA requests"
  alphaclaw telegram topic add --thread 12 --name "Ops" --agent ops
`);
  process.exit(0);
}

if (command === "start") {
  // Starting sets up Unix parts: a home symlink, shell shims, cron and commands
  // with Unix quoting. On Windows that would write to C:\usr\local\bin and pass
  // those commands to cmd.exe, so stop before anything is created.
  if (process.platform === "win32") {
    console.error(
      [
        "[alphaclaw] Fatal: the AlphaClaw server runs on macOS and Linux only.",
        "[alphaclaw] On Windows, run it inside WSL or Docker, or connect to a Mac or Linux host.",
      ].join("\n"),
    );
    process.exit(1);
  }
  try {
    assertSupportedNodeVersion();
  } catch (error) {
    console.error(`[alphaclaw] ${error.message}`);
    process.exit(1);
  }
}

const resolveGithubRepoPath = (value) =>
  String(value || "")
    .trim()
    .replace(/^git@github\.com:/, "")
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/\.git$/, "");

// ---------------------------------------------------------------------------
// 1. Resolve root directory (before requiring any lib/ modules)
// ---------------------------------------------------------------------------

const rootDir =
  flagValue(args, "--root-dir") ||
  process.env.ALPHACLAW_ROOT_DIR ||
  path.join(os.homedir(), ".alphaclaw");

process.env.ALPHACLAW_ROOT_DIR = rootDir;

const portFlag = flagValue(args, "--port");
if (portFlag) {
  process.env.PORT = portFlag;
}

// Before anything below writes to the data folder: one server per folder. The short
// commands run beside a live server, so only `start` takes the lock.
if (command === "start") {
  require("../lib/server/data-folder-lock").lockDataFolderOrExit(rootDir);
}

// ---------------------------------------------------------------------------
// 2. Create directory structure
// ---------------------------------------------------------------------------

const openclawDir = path.join(rootDir, ".openclaw");
fs.mkdirSync(openclawDir, { recursive: true });
const { hourlyGitSyncPath, internalDir } = migrateManagedInternalFiles({
  fs,
  openclawDir,
});
const managedBinDir = path.join(internalDir, "bin");
fs.mkdirSync(managedBinDir, { recursive: true });
prependPathEntry(managedBinDir);
const installBinDir = getBinPath({ managedBinDir });
if (process.platform === "darwin") {
  fs.mkdirSync(installBinDir, { recursive: true });
}
prependPathEntry(installBinDir);
console.log(`[alphaclaw] Root directory: ${rootDir}`);

// Check for pending update marker (written by the update endpoint before restart).
// In environments where the container filesystem is ephemeral (Railway, etc.),
// the npm install from the update endpoint is lost on restart. This re-runs it
// from the fresh container using the persistent volume marker.
const pendingUpdateMarker = path.join(rootDir, ".alphaclaw-update-pending");
if (fs.existsSync(pendingUpdateMarker)) {
  console.log(
    "[alphaclaw] Pending update detected, installing @chrysb/alphaclaw@latest...",
  );
  const alphaPkgRoot = path.resolve(__dirname, "..");
  const nmIndex = alphaPkgRoot.lastIndexOf(
    `${path.sep}node_modules${path.sep}`,
  );
  const installDir =
    nmIndex >= 0 ? alphaPkgRoot.slice(0, nmIndex) : alphaPkgRoot;
  try {
    execSync(
      "npm install @chrysb/alphaclaw@latest --omit=dev --prefer-online",
      {
        cwd: installDir,
        stdio: "inherit",
        timeout: 180000,
      },
    );
    fs.unlinkSync(pendingUpdateMarker);
    console.log("[alphaclaw] Update applied successfully");
  } catch (e) {
    console.log(`[alphaclaw] Update install failed: ${e.message}`);
    fs.unlinkSync(pendingUpdateMarker);
  }
}

// ---------------------------------------------------------------------------
// 3. Symlink ~/.openclaw -> <root>/.openclaw
// ---------------------------------------------------------------------------

const homeOpenclawLink = path.join(os.homedir(), ".openclaw");
try {
  if (!fs.existsSync(homeOpenclawLink)) {
    fs.symlinkSync(openclawDir, homeOpenclawLink);
    console.log(`[alphaclaw] Symlinked ${homeOpenclawLink} -> ${openclawDir}`);
  }
} catch (e) {
  console.log(`[alphaclaw] Symlink skipped: ${e.message}`);
}

// ---------------------------------------------------------------------------
// 4. Ensure <rootDir>/.env exists (seed from template if missing)
// ---------------------------------------------------------------------------

const envFilePath = path.join(rootDir, ".env");
const setupDir = path.join(__dirname, "..", "lib", "setup");
const templatePath = path.join(setupDir, "env.template");

try {
  if (!fs.existsSync(envFilePath) && fs.existsSync(templatePath)) {
    fs.copyFileSync(templatePath, envFilePath);
    console.log(`[alphaclaw] Created env at ${envFilePath}`);
  }
} catch (e) {
  console.log(`[alphaclaw] .env setup skipped: ${e.message}`);
}

// ---------------------------------------------------------------------------
// 5. Load .env into process.env
// ---------------------------------------------------------------------------

if (fs.existsSync(envFilePath)) {
  const content = fs.readFileSync(envFilePath, "utf8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx);
    const value = trimmed.slice(eqIdx + 1);
    if (value && !(key in process.env)) process.env[key] = value;
  }
  console.log("[alphaclaw] Loaded .env");
}

const runGitSync = () => {
  const githubToken = String(process.env.GITHUB_TOKEN || "").trim();
  const githubRepo = resolveGithubRepoPath(
    process.env.GITHUB_WORKSPACE_REPO || "",
  );
  const commitMessage = String(
    flagValue(commandArgs, "--message", "-m") || "",
  ).trim();
  const requestedFilePath = String(
    flagValue(commandArgs, "--file", "-f") || "",
  ).trim();
  const normalizedFilePath = normalizeGitSyncFilePath(requestedFilePath);
  if (!commitMessage) {
    console.error("[alphaclaw] Missing --message for git-sync");
    return 1;
  }
  if (normalizedFilePath) {
    const pathValidation = validateGitSyncFilePath(normalizedFilePath);
    if (!pathValidation.ok) {
      console.error(pathValidation.error);
      return 1;
    }
  }
  if (!githubToken) {
    console.error("[alphaclaw] Missing GITHUB_TOKEN for git-sync");
    return 1;
  }
  if (!githubRepo) {
    console.error("[alphaclaw] Missing GITHUB_WORKSPACE_REPO for git-sync");
    return 1;
  }
  if (!fs.existsSync(path.join(openclawDir, ".git"))) {
    console.error("[alphaclaw] No git repository at /data/.openclaw");
    return 1;
  }

  const realGitPath = resolveRealGitPath({
    shimPath: resolveGitShimPath(),
  });
  if (!realGitPath) {
    console.error(
      "[alphaclaw] Missing git binary for git-sync; install git in the runtime image",
    );
    return 1;
  }

  const originUrl = `https://github.com/${githubRepo}.git`;
  let branch = "main";
  try {
    branch =
      String(
        execSync("git symbolic-ref --short HEAD", {
          cwd: openclawDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }),
      ).trim() || "main";
  } catch {}
  const askPassPath = path.join(
    os.tmpdir(),
    `alphaclaw-git-askpass-${process.pid}.sh`,
  );
  // Arguments go straight to git without a shell, so commit messages, branch
  // names and file paths need no quoting.
  const runGit = (gitArgs, { withAuth = false } = {}) =>
    execFileSync(realGitPath, gitArgs, {
      cwd: openclawDir,
      stdio: "pipe",
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_TOKEN: githubToken,
        ...(withAuth
          ? { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: askPassPath }
          : {}),
      },
    });

  try {
    fs.writeFileSync(
      askPassPath,
      fs.readFileSync(path.join(__dirname, "..", "lib", "scripts", "git-askpass"), "utf8"),
      { mode: 0o700 },
    );

    runGit(["remote", "set-url", "origin", originUrl]);
    runGit(["config", "user.name", "AlphaClaw Agent"]);
    runGit(["config", "user.email", "agent@alphaclaw.md"]);
    try {
      runGit(["ls-remote", "--exit-code", "--heads", "origin", branch], {
        withAuth: true,
      });
      runGit(["pull", "--rebase", "--autostash", "origin", branch], {
        withAuth: true,
      });
    } catch {
      console.log(
        `[alphaclaw] Remote branch "${branch}" not found, skipping pull`,
      );
    }
    if (normalizedFilePath) {
      runGit(["add", "-A", "--", normalizedFilePath]);
    } else {
      runGit(["add", "-A"]);
    }
    try {
      runGit(["diff", "--cached", "--quiet"]);
      console.log("[alphaclaw] No changes to commit");
      return 0;
    } catch {}
    if (normalizedFilePath) {
      runGit(["commit", "-m", commitMessage, "--", normalizedFilePath]);
    } else {
      runGit(["commit", "-m", commitMessage]);
    }
    runGit(["push", "origin", branch], { withAuth: true });
    const hash = String(runGit(["rev-parse", "--short", "HEAD"])).trim();
    console.log(`[alphaclaw] Git sync complete (${hash})`);
    console.log(
      `[alphaclaw] Commit URL: https://github.com/${githubRepo}/commit/${hash}`,
    );
    return 0;
  } catch (e) {
    const details = String(e.stderr || e.stdout || e.message || "").trim();
    console.error(`[alphaclaw] git-sync failed: ${details.slice(0, 400)}`);
    return 1;
  } finally {
    try {
      fs.rmSync(askPassPath, { force: true });
    } catch {}
  }
};

if (command === "git-sync") {
  process.exit(runGitSync());
}

const runDoctorFindingComplete = () => {
  const cardId = Number.parseInt(
    String(flagValue(commandArgs, "--id") || ""),
    10,
  );
  const runId = String(flagValue(commandArgs, "--run") || "").trim();
  const token = String(flagValue(commandArgs, "--token") || "").trim();
  if (!Number.isInteger(cardId) || cardId <= 0 || !runId || !token) {
    console.error(
      "[alphaclaw] doctor finding complete requires --id, --run, and --token",
    );
    return 1;
  }

  const {
    closeDoctorDb,
    completeDoctorCardFix,
    initDoctorDb,
  } = require("../lib/server/db/doctor");
  const {
    hashDoctorFixToken,
  } = require("../lib/server/doctor/fix-completion");
  try {
    initDoctorDb({ rootDir, markInterruptedRuns: false });
    const card = completeDoctorCardFix({
      id: cardId,
      runId,
      tokenHash: hashDoctorFixToken(token),
    });
    if (!card) {
      console.error("[alphaclaw] Doctor fix completion was not accepted");
      return 1;
    }
    console.log(`[alphaclaw] Doctor finding ${cardId} marked fixed`);
    return 0;
  } catch (error) {
    console.error(
      `[alphaclaw] Doctor fix completion failed: ${error.message || "Unknown error"}`,
    );
    return 1;
  } finally {
    closeDoctorDb();
  }
};

if (
  command === "doctor" &&
  commandScope === "finding" &&
  commandAction === "complete"
) {
  process.exit(runDoctorFindingComplete());
}

const runTelegramTopicAdd = () => {
  const topicName = String(flagValue(commandArgs, "--name") || "").trim();
  const threadId = String(flagValue(commandArgs, "--thread") || "").trim();
  const systemInstructions = String(
    flagValue(commandArgs, "--system") || "",
  ).trim();
  const agentId = String(flagValue(commandArgs, "--agent") || "").trim();
  const requestedGroupId = String(
    flagValue(commandArgs, "--group") || "",
  ).trim();
  if (!threadId) {
    console.error("[alphaclaw] Missing --thread for telegram topic add");
    return 1;
  }
  if (!topicName) {
    console.error("[alphaclaw] Missing --name for telegram topic add");
    return 1;
  }

  const configPath = path.join(openclawDir, "openclaw.json");
  if (!fs.existsSync(configPath)) {
    console.error("[alphaclaw] Missing openclaw.json. Run setup first.");
    return 1;
  }

  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const configuredGroups = Object.keys(cfg.channels?.telegram?.groups || {});
    let groupId = requestedGroupId;
    if (!groupId) {
      if (configuredGroups.length === 1) {
        [groupId] = configuredGroups;
      } else if (configuredGroups.length === 0) {
        console.error(
          "[alphaclaw] No Telegram group configured. Configure Telegram workspace first.",
        );
        return 1;
      } else {
        console.error(
          "[alphaclaw] Multiple Telegram groups detected. Provide --group <groupId>.",
        );
        return 1;
      }
    }

    const topicRegistry = require("../lib/server/topic-registry");
    const {
      syncConfigForTelegram,
    } = require("../lib/server/telegram-workspace");
    const {
      syncBootstrapPromptFiles,
    } = require("../lib/server/onboarding/workspace");
    topicRegistry.updateTopic(groupId, threadId, {
      name: topicName,
      ...(systemInstructions ? { systemInstructions } : {}),
      ...(agentId ? { agentId } : {}),
    });

    const requireMention =
      !!cfg.channels?.telegram?.groups?.[groupId]?.requireMention;
    const syncResult = syncConfigForTelegram({
      fs,
      openclawDir,
      topicRegistry,
      groupId,
      requireMention,
      resolvedUserId: "",
    });
    syncBootstrapPromptFiles({
      fs,
      workspaceDir: path.join(openclawDir, "workspace"),
    });

    const agentSuffix = agentId ? ` agent=${agentId}` : "";
    console.log(
      `[alphaclaw] Topic mapped: group=${groupId} thread=${threadId} name=${topicName}${agentSuffix}`,
    );
    console.log(
      `[alphaclaw] Concurrency updated: agent=${syncResult.maxConcurrent} subagents=${syncResult.subagentMaxConcurrent} topics=${syncResult.totalTopics}`,
    );
    return 0;
  } catch (e) {
    console.error(`[alphaclaw] telegram topic add failed: ${e.message}`);
    return 1;
  }
};

if (
  command === "telegram" &&
  commandScope === "topic" &&
  commandAction === "add"
) {
  process.exit(runTelegramTopicAdd());
}

const kPort = String(process.env.PORT || "3000").trim();
if (kPort === "18789") {
  console.error(
    [
      "[alphaclaw] Fatal config error: AlphaClaw cannot be started on port 18789.",
      "[alphaclaw] Port 18789 is reserved for the OpenClaw gateway.",
    ].join("\n"),
  );
  process.exit(1);
}

const kSetupPassword = String(process.env.SETUP_PASSWORD || "").trim();
if (!kSetupPassword) {
  console.error(
    [
      "[alphaclaw] Fatal config error: SETUP_PASSWORD is missing or empty.",
      "[alphaclaw] Set SETUP_PASSWORD in your deployment environment variables and restart.",
      "[alphaclaw] Examples:",
      "[alphaclaw] - Render: Dashboard -> Environment -> Add SETUP_PASSWORD",
      "[alphaclaw] - Railway: Project -> Variables -> Add SETUP_PASSWORD",
    ].join("\n"),
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// E.2 — darwin: npm prefix advisory (sudo-free install guidance)
// ---------------------------------------------------------------------------
if (os.platform() === "darwin") {
  try {
    const npmPrefix = execSync("npm config get prefix", {
      encoding: "utf8",
    }).trim();
    if (
      npmPrefix === "/usr/local" ||
      npmPrefix === "/usr" ||
      npmPrefix.startsWith("/usr/")
    ) {
      console.log(
        "[alphaclaw] Tip: run `npm config set prefix ~/.local` for sudo-free installs",
      );
      console.log(
        "[alphaclaw] Then add: export PATH=\"$HOME/.local/bin:$PATH\" to ~/.zshrc",
      );
    }
  } catch {
    // npm not available or prefix check failed — non-fatal
  }
}

// ---------------------------------------------------------------------------
// 7. Set OPENCLAW_HOME globally so all child processes inherit it
// ---------------------------------------------------------------------------

process.env.OPENCLAW_HOME = rootDir;
process.env.HOME = rootDir;
process.env.OPENCLAW_CONFIG_PATH = path.join(openclawDir, "openclaw.json");
process.env.OPENCLAW_STATE_DIR = openclawDir;
process.env.GOG_KEYRING_PASSWORD =
  process.env.GOG_KEYRING_PASSWORD || "alphaclaw";

// ---------------------------------------------------------------------------
// 8. Install gog (Google Workspace CLI) if not present
// ---------------------------------------------------------------------------

process.env.XDG_CONFIG_HOME = openclawDir;

const ensureGogCliCompatConfigPath = () => {
  const configDir = path.join(rootDir, ".config");
  const compatPath = path.join(configDir, "gogcli");
  const managedPath = path.join(openclawDir, "gogcli");

  try {
    fs.mkdirSync(configDir, { recursive: true });
    if (!fs.existsSync(compatPath)) {
      fs.symlinkSync(managedPath, compatPath, "dir");
      console.log(
        `[alphaclaw] Linked gogcli config path ${compatPath} -> ${managedPath}`,
      );
      return;
    }

    const stat = fs.lstatSync(compatPath);
    if (!stat.isSymbolicLink()) return;
    const linkTarget = fs.readlinkSync(compatPath);
    const resolvedTarget = path.resolve(configDir, linkTarget);
    if (resolvedTarget !== managedPath) {
      console.log(
        `[alphaclaw] gogcli config path already exists at ${compatPath}; leaving existing symlink in place`,
      );
    }
  } catch (error) {
    console.log(
      `[alphaclaw] gogcli config path compatibility setup skipped: ${error.message}`,
    );
  }
};

ensureGogCliCompatConfigPath();

const gogInstalled = (() => {
  try {
    execSync("command -v gog", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

if (!gogInstalled) {
  console.log("[alphaclaw] Installing gog CLI...");
  try {
    const gogVersion = process.env.GOG_VERSION || "0.11.0";
    const platform = os.platform() === "darwin" ? "darwin" : "linux";
    const arch = os.arch() === "arm64" ? "arm64" : "amd64";
    const tarball = `gogcli_${gogVersion}_${platform}_${arch}.tar.gz`;
    const url = `https://github.com/steipete/gogcli/releases/download/v${gogVersion}/${tarball}`;
    installTarballBinary({
      url,
      binaryName: "gog",
      installDir: installBinDir,
      logLabel: "gog CLI",
    });
  } catch (e) {
    console.log(`[alphaclaw] gog install skipped: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 9. Install/reconcile system cron entry
// ---------------------------------------------------------------------------

const packagedHourlyGitSyncPath = path.join(setupDir, "hourly-git-sync.sh");
// Read-only setup: the user's config, Git repository and schedule stay as they are.
const kReadOnlySetup = isReadOnlyOnboarding();

try {
  if (!kReadOnlySetup && fs.existsSync(packagedHourlyGitSyncPath)) {
    const packagedSyncScript = fs.readFileSync(
      packagedHourlyGitSyncPath,
      "utf8",
    );
    const installedSyncScript = fs.existsSync(hourlyGitSyncPath)
      ? fs.readFileSync(hourlyGitSyncPath, "utf8")
      : "";
    if (
      shouldRefreshHourlyGitSyncScript({
        packagedSyncScript,
        installedSyncScript,
      })
    ) {
      fs.writeFileSync(hourlyGitSyncPath, packagedSyncScript, { mode: 0o755 });
      console.log("[alphaclaw] Refreshed hourly git sync script");
    }
  }
} catch (e) {
  console.log(
    `[alphaclaw] Hourly git sync script refresh skipped: ${e.message}`,
  );
}

if (kReadOnlySetup) {
  const sync = stopHourlySyncForReadOnly({
    fs,
    execFileSync,
    platform: os.platform(),
    homeDir: os.homedir(),
    skip: shouldSkipSystemCronInstall(),
  });
  const report = sync.status === "off" ? console.log : console.error;
  report(`[alphaclaw] Read-only setup: ${sync.message}`);
} else if (fs.existsSync(hourlyGitSyncPath)) {
  try {
    startManagedScheduler({
      fs,
      openclawDir,
      platform: process.platform,
    });

    if (os.platform() === "darwin") {
      // E.3 — macOS: write ~/Library/LaunchAgents plist instead of /etc/cron.d
      const plistDir = path.join(os.homedir(), "Library", "LaunchAgents");
      const plistPath = path.join(
        plistDir,
        "com.alphaclaw.hourly-sync.plist",
      );
      const logPath = path.join(openclawDir, "hourly-sync.log");
      const plistContent = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"',
        '  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        "  <key>Label</key><string>com.alphaclaw.hourly-sync</string>",
        "  <key>ProgramArguments</key>",
        `  <array><string>${hourlyGitSyncPath}</string></array>`,
        "  <key>StartInterval</key><integer>3600</integer>",
        "  <key>RunAtLoad</key><false/>",
        "  <key>StandardOutPath</key>",
        `  <string>${logPath}</string>`,
        "  <key>StandardErrorPath</key>",
        `  <string>${logPath}</string>`,
        "</dict></plist>",
      ].join("\n");
      try {
        fs.mkdirSync(plistDir, { recursive: true });
        fs.writeFileSync(plistPath, plistContent);
        execSync(`launchctl load -w "${plistPath}"`, { stdio: "ignore" });
        console.log(
          `[alphaclaw] LaunchAgent installed for hourly sync: ${plistPath}`,
        );
      } catch (plistErr) {
        console.log(
          `[alphaclaw] LaunchAgent install skipped: ${plistErr.message}`,
        );
      }
    } else {
      // Linux: inline cron install with ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL support
      let cronEnabled = true;
      let cronSchedule = "0 * * * *";
      const syncCronConfig = path.join(openclawDir, "cron", "system-sync.json");
      if (fs.existsSync(syncCronConfig)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(syncCronConfig, "utf8"));
          cronEnabled = cfg.enabled !== false;
          const schedule = String(cfg.schedule || "").trim();
          if (/^(\S+\s+){4}\S+$/.test(schedule)) cronSchedule = schedule;
        } catch {}
      }
      const cronFilePath = "/etc/cron.d/openclaw-hourly-sync";
      if (shouldSkipSystemCronInstall()) {
        console.log(
          "[alphaclaw] System cron setup skipped by ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL",
        );
      } else if (cronEnabled) {
        const cronContent = [
          "SHELL=/bin/bash",
          "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          `${cronSchedule} root bash "${hourlyGitSyncPath}" >> /var/log/openclaw-hourly-sync.log 2>&1`,
          "",
        ].join("\n");
        try {
          fs.writeFileSync(cronFilePath, cronContent, { mode: 0o644 });
          console.log("[alphaclaw] System cron entry installed");
        } catch (cronErr) {
          console.log(`[alphaclaw] Cron install skipped: ${cronErr.message}`);
        }
      } else {
        try { fs.unlinkSync(cronFilePath); } catch {}
        console.log("[alphaclaw] System cron entry disabled");
      }
    }
  } catch (e) {
    console.log(`[alphaclaw] Cron setup skipped: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 9. Start cron daemon if available
// ---------------------------------------------------------------------------

if (normalizeCronPlatform(process.platform) !== "darwin") {
  try {
    execSync("command -v cron", { stdio: "ignore" });
    try {
      execSync("pgrep -x cron", { stdio: "ignore" });
    } catch {
      execSync("cron", { stdio: "ignore" });
    }
    console.log("[alphaclaw] Cron daemon running");
  } catch {}
}

// ---------------------------------------------------------------------------
// 10. Reconcile channels if already onboarded
// ---------------------------------------------------------------------------

const configPath = path.join(openclawDir, "openclaw.json");
const githubRepo = process.env.GITHUB_WORKSPACE_REPO;

if (!kReadOnlySetup && fs.existsSync(path.join(openclawDir, ".git"))) {
  if (githubRepo) {
    const repoUrl = githubRepo
      .replace(/^git@github\.com:/, "")
      .replace(/^https:\/\/github\.com\//, "")
      .replace(/\.git$/, "");
    const remoteUrl = `https://github.com/${repoUrl}.git`;
    try {
      execSync(`git remote set-url origin "${remoteUrl}"`, {
        cwd: openclawDir,
        stdio: "ignore",
      });
      console.log("[alphaclaw] Repo ready");
    } catch {}
  }

  // Migration path: scrub persisted PATs from existing GitHub origin URLs.
  try {
    const existingOrigin = execSync("git remote get-url origin", {
      cwd: openclawDir,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    const match = existingOrigin.match(/^https:\/\/[^/@]+@github\.com\/(.+)$/i);
    if (match?.[1]) {
      const cleanedPath = String(match[1]).replace(/\.git$/i, "");
      const cleanedOrigin = `https://github.com/${cleanedPath}.git`;
      execSync(`git remote set-url origin "${cleanedOrigin}"`, {
        cwd: openclawDir,
        stdio: "ignore",
      });
      console.log("[alphaclaw] Scrubbed tokenized GitHub remote URL");
    }
  } catch {}

  restoreMissingOpenclawConfigFromRemote({
    openclawDir,
    configPath,
    env: process.env,
  });
  if (
    ensureMainUpstream({
      openclawDir,
      gitEnv: process.env,
    })
  ) {
    console.log("[alphaclaw] Set main upstream to origin/main");
  }
}

// Read-only setup skips the Doctor preflight below, but an operator's one-start
// Gateway lock recovery still applies. It does not write the config.
if (kReadOnlySetup && fs.existsSync(configPath)) {
  try {
    recoverGatewayLockBeforeStart({
      configPath,
      stateDir: openclawDir,
      env: process.env,
    });
  } catch (error) {
    console.error(`[alphaclaw] Fatal preflight error: ${error.message}`);
    process.exit(1);
  }
}

// Persist config-shape migrations before any OpenClaw import or CLI command.
// Newer OpenClaw releases validate config eagerly and cannot repair a shape
// that prevents the CLI from starting.
if (!kReadOnlySetup && fs.existsSync(configPath)) {
  try {
    const result = runOpenclawDoctorPreflight({
      configPath,
      stateDir: openclawDir,
      env: process.env,
    });
    if (result.retiredManagedExecApprovals?.retired) {
      console.log(
        `[alphaclaw] Archived retired exec approvals stub at ${result.retiredManagedExecApprovals.archivePath}`,
      );
    }
    if (result.changed) {
      console.log(
        `[alphaclaw] Migrated OpenClaw config from ${result.fromVersion} to ${result.toVersion}`,
      );
    }
  } catch (error) {
    console.error(`[alphaclaw] Fatal preflight error: ${error.message}`);
    process.exit(1);
  }
}

if (!kReadOnlySetup && fs.existsSync(configPath)) {
  try {
    const result = reconcileOpenclawChannelPlugins({ env: process.env });
    for (const update of result.updated) {
      console.log(
        `[alphaclaw] Aligned ${update.id} channel plugin from ${update.fromVersion} to ${update.toVersion}`,
      );
    }
  } catch (error) {
    console.error(
      `[alphaclaw] Channel plugin preflight skipped: ${error.message}`,
    );
  }
}

if (!kReadOnlySetup && fs.existsSync(configPath)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const migratedTelegram = migrateLegacyTelegramStreamingConfig(cfg);
    const appliedCompatibilityDefaults = ensureLegacyCompatibilityDefaults(cfg);
    if (migratedTelegram || appliedCompatibilityDefaults) {
      let content = `${JSON.stringify(cfg, null, 2)}\n`;
      for (const [secret, envRef] of buildSecretReplacements(process.env)) {
        if (!secret) continue;
        content = content
          .split(JSON.stringify(secret))
          .join(JSON.stringify(envRef));
      }
      fs.writeFileSync(configPath, content, "utf8");
      if (migratedTelegram) {
        console.log("[alphaclaw] Migrated legacy Telegram streaming config");
      }
      if (appliedCompatibilityDefaults) {
        console.log("[alphaclaw] Applied legacy-compatible OpenClaw defaults");
      }
    }
  } catch (error) {
    console.error(
      `[alphaclaw] Preflight config migration failed: ${error.message}`,
    );
    process.exit(1);
  }
}

if (!kReadOnlySetup && fs.existsSync(configPath)) {
  try {
    execFileSync(process.execPath, [
      path.join(__dirname, "..", "lib", "scripts", "reconcile-codex-plugin.js"),
    ], {
      env: process.env,
      stdio: "inherit",
      timeout: 150_000,
    });
  } catch (error) {
    console.error(
      `[alphaclaw] Codex plugin reconciliation process failed: ${error.message}`,
    );
  }
}

if (kReadOnlySetup) {
  console.log("[alphaclaw] Read-only setup: OpenClaw's config stays as it is");
} else if (fs.existsSync(configPath)) {
  console.log("[alphaclaw] Config exists, reconciling channels...");

  try {
    let cfg = sanitizeOpenclawConfig(
      JSON.parse(fs.readFileSync(configPath, "utf8"))
    );
    if (!cfg.channels) cfg.channels = {};
    if (!cfg.plugins) cfg.plugins = {};
    if (!cfg.plugins.load) cfg.plugins.load = {};
    if (!Array.isArray(cfg.plugins.load.paths)) cfg.plugins.load.paths = [];
    if (!cfg.plugins.entries) cfg.plugins.entries = {};
    let changed = migrateLegacyTelegramStreamingConfig(cfg);
    if (changed) {
      console.log("[alphaclaw] Migrated legacy Telegram streaming config");
    }

    if (process.env.TELEGRAM_BOT_TOKEN && !cfg.channels.telegram) {
      cfg.channels.telegram = {
        enabled: true,
        botToken: process.env.TELEGRAM_BOT_TOKEN,
        dmPolicy: "pairing",
        groupPolicy: "allowlist",
      };
      cfg.plugins.entries.telegram = { enabled: true };
      console.log("[alphaclaw] Telegram added");
      changed = true;
    }

    if (process.env.DISCORD_BOT_TOKEN && !cfg.channels.discord) {
      cfg.channels.discord = {
        enabled: true,
        token: process.env.DISCORD_BOT_TOKEN,
        dmPolicy: "pairing",
        groupPolicy: "allowlist",
      };
      cfg.plugins.entries.discord = { enabled: true };
      console.log("[alphaclaw] Discord added");
      changed = true;
    }
    if (!cfg.plugins.load.paths.includes(kUsageTrackerPluginPath)) {
      cfg.plugins.load.paths.push(kUsageTrackerPluginPath);
      changed = true;
    }
    if (cfg.plugins.entries["usage-tracker"]?.enabled !== true) {
      cfg.plugins.entries["usage-tracker"] = { enabled: true };
      changed = true;
    }

    if (changed) {
      let content = JSON.stringify(cfg, null, 2);
      const replacements = buildSecretReplacements(process.env);
      for (const [secret, envRef] of replacements) {
        if (secret) {
          // Only replace the secret if it is an exact match for a JSON string value
          // This ensures we do not replace substrings inside other strings
          const secretJson = JSON.stringify(secret);
          content = content.replace(
            new RegExp(
              secretJson.replace(/[-\/\\^$*+?.()|[\]{}]/g, "\\$&"),
              "g",
            ),
            JSON.stringify(envRef),
          );
        }
      }
      fs.writeFileSync(configPath, content);
      console.log("[alphaclaw] Config updated and sanitized");
    }
  } catch (e) {
    console.error(`[alphaclaw] Channel reconciliation error: ${e.message}`);
  }
} else {
  console.log(
    "[alphaclaw] No config yet -- onboarding will run from the Setup UI",
  );
}

// ---------------------------------------------------------------------------
// 12. Install systemctl shim if in Docker (no real systemd)
// ---------------------------------------------------------------------------

try {
  execSync("command -v systemctl", { stdio: "ignore" });
} catch {
  const shimSrc = path.join(__dirname, "..", "lib", "scripts", "systemctl");
  const shimDest = path.join(installBinDir, "systemctl");
  try {
    fs.copyFileSync(shimSrc, shimDest);
    fs.chmodSync(shimDest, 0o755);
    console.log(`[alphaclaw] systemctl shim installed at ${shimDest}`);
  } catch (e) {
    console.log(`[alphaclaw] systemctl shim skipped: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 13. Install git auth shim
// ---------------------------------------------------------------------------

try {
  const gitAskPassSrc = path.join(__dirname, "..", "lib", "scripts", "git-askpass");
  const gitAskPassDest = resolveGitAskPassPath({
    tmpDir: os.tmpdir(),
  });
  const gitShimTemplatePath = path.join(__dirname, "..", "lib", "scripts", "git");
  const gitShimDest = resolveGitShimPath();
  process.env.PATH = prependGitShimDirToPath({
    shimPath: gitShimDest,
  });

  if (fs.existsSync(gitAskPassSrc)) {
    fs.mkdirSync(path.dirname(gitAskPassDest), { recursive: true });
    fs.copyFileSync(gitAskPassSrc, gitAskPassDest);
    fs.chmodSync(gitAskPassDest, 0o755);
  }

  if (fs.existsSync(gitShimTemplatePath)) {
    const realGitPath =
      resolveRealGitPath({
        shimPath: gitShimDest,
      }) || "/usr/bin/git";

    const gitShimTemplate = fs.readFileSync(gitShimTemplatePath, "utf8");
    const gitShimContent = gitShimTemplate
      .replace("@@REAL_GIT@@", realGitPath)
      .replace("@@OPENCLAW_REPO_ROOT@@", openclawDir)
      .replace("@@ASKPASS_PATH@@", gitAskPassDest);
    fs.mkdirSync(path.dirname(gitShimDest), { recursive: true });
    fs.writeFileSync(gitShimDest, gitShimContent, { mode: 0o755 });
    console.log(`[alphaclaw] git auth shim installed at ${gitShimDest}`);
  }
} catch (e) {
  console.log(`[alphaclaw] git auth shim skipped: ${e.message}`);
}

// ---------------------------------------------------------------------------
// 14. Start Express server
// ---------------------------------------------------------------------------

console.log("[alphaclaw] Setup complete -- starting server");
require("../lib/server.js");
