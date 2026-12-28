"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, execSync } = require("child_process");
const { writeGitAskpassScript } = require("../git-askpass-script");
const { writeFileAtomic } = require("../server/utils/safe-file");

const kOpenclawConfigFile = "openclaw.json";


const resolveCurrentBranch = ({ execSyncImpl, openclawDir }) => {
  try {
    return (
      String(
        execSyncImpl("git symbolic-ref --short HEAD", {
          cwd: openclawDir,
          stdio: ["ignore", "pipe", "ignore"],
          encoding: "utf8",
        }),
      ).trim() || "main"
    );
  } catch {
    return "main";
  }
};

const createGitEnv = ({ fsModule, osModule, env }) => {
  const githubToken = String(env.GITHUB_TOKEN || "").trim();
  const gitEnv = { ...env, PATH: env.PATH || process.env.PATH };
  if (!githubToken) {
    return { gitEnv, askPassPath: "" };
  }

  // Shared hardened askpass (H9 host-parse) written to a private mkdtemp dir
  // (H14 — no predictable ${pid} path a symlink can hijack).
  const { scriptPath: askPassPath } = writeGitAskpassScript({
    fsModule,
    osModule,
  });
  gitEnv.GITHUB_TOKEN = githubToken;
  gitEnv.GIT_TERMINAL_PROMPT = "0";
  gitEnv.GIT_ASKPASS = askPassPath;
  return { gitEnv, askPassPath };
};

const restoreMissingOpenclawConfigFromRemote = ({
  fsModule = fs,
  osModule = os,
  execSyncImpl = execSync,
  execFileSyncImpl = execFileSync,
  env = process.env,
  logger = console,
  processId = process.pid,
  openclawDir,
  configPath = path.join(openclawDir || "", kOpenclawConfigFile),
} = {}) => {
  if (!openclawDir) {
    throw new Error("openclawDir is required");
  }

  if (fsModule.existsSync(configPath)) {
    logger.log(
      "[alphaclaw] Remote config restore skipped: local openclaw.json already exists",
    );
    return { restored: false, skipped: true, reason: "exists" };
  }

  const branch = resolveCurrentBranch({ execSyncImpl, openclawDir });
  const { gitEnv, askPassPath } = createGitEnv({
    fsModule,
    osModule,
    env,
  });

  try {
    // Pass the branch name as its own argument: no shell parses it, so it needs
    // no quoting and means the same on every platform.
    execFileSyncImpl(
      "git",
      ["ls-remote", "--exit-code", "--heads", "origin", branch],
      {
        cwd: openclawDir,
        stdio: "ignore",
        env: gitEnv,
      },
    );
    execFileSyncImpl("git", ["fetch", "--quiet", "--no-recurse-submodules", "origin", branch], {
      cwd: openclawDir,
      stdio: "ignore",
      env: gitEnv,
    });
    const remoteConfig = String(
      execFileSyncImpl("git", ["show", `origin/${branch}:openclaw.json`], {
        cwd: openclawDir,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        env: gitEnv,
      }),
    );
    if (!remoteConfig.trim()) {
      logger.log("[alphaclaw] Remote config restore skipped: remote config empty");
      return { restored: false, skipped: true, reason: "empty_remote", branch };
    }
    writeFileAtomic(configPath, remoteConfig, { fsModule, mode: 0o600 });
    logger.log(`[alphaclaw] Restored missing openclaw.json from origin/${branch}`);
    return { restored: true, skipped: false, reason: "missing", branch };
  } catch (e) {
    logger.log(
      `[alphaclaw] Remote config restore skipped: ${String(e.message || "").slice(0, 200)}`,
    );
    return {
      restored: false,
      skipped: true,
      reason: "error",
      branch,
      error: e,
    };
  } finally {
    if (askPassPath) {
      try {
        // Remove the private mkdtemp dir, not just the script (H14).
        fsModule.rmSync(path.dirname(askPassPath), {
          recursive: true,
          force: true,
        });
      } catch {}
    }
  }
};

const ensureMainUpstream = ({ execSyncImpl = execSync, openclawDir, gitEnv }) => {
  try {
    execSyncImpl("git show-ref --verify --quiet refs/heads/main", {
      cwd: openclawDir,
      stdio: "ignore",
    });
    try {
      execSyncImpl("git rev-parse --abbrev-ref --symbolic-full-name main@{upstream}", {
        cwd: openclawDir,
        stdio: "ignore",
      });
    } catch {
      execSyncImpl("git branch --set-upstream-to=origin/main main", {
        cwd: openclawDir,
        stdio: "ignore",
        env: gitEnv,
      });
      return true;
    }
  } catch {}
  return false;
};

module.exports = {
  ensureMainUpstream,
  restoreMissingOpenclawConfigFromRemote,
};
