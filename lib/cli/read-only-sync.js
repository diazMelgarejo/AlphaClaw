"use strict";

const path = require("path");

const kLaunchdLabel = "com.alphaclaw.hourly-sync";
const kDefaultCronPath = "/etc/cron.d/openclaw-hourly-sync";
const kOff = { status: "off", message: "hourly Git sync is off" };
const kStillSyncs = "it can still commit and push";

// true or false when launchctl answers, null when it could not be asked.
const readLaunchdState = (execFileSync) => {
  try {
    execFileSync("launchctl", ["list", kLaunchdLabel], { stdio: "ignore" });
    return true;
  } catch (error) {
    return typeof error.status === "number" && error.status !== 0 ? false : null;
  }
};

const tryLaunchctl = (execFileSync, args) => {
  try {
    execFileSync("launchctl", args, { stdio: "ignore" });
  } catch {
    // The outcome is judged from the file and the job state afterwards.
  }
};

const retained = (entry) => ({
  status: "retained",
  message: `${entry} was left in place because ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL is set; ${kStillSyncs}`,
});

const failed = (message) => ({ status: "failed", message });

// Returns the reason the file is still there, or "" once it is gone.
const removeEntry = (fs, entryPath) => {
  let reason = "it is still there after removal";
  try {
    fs.rmSync(entryPath, { force: true });
  } catch (error) {
    reason = error.message;
  }
  return fs.existsSync(entryPath) ? reason : "";
};

const stopCronEntry = ({ fs, skip, cronPath }) => {
  if (!fs.existsSync(cronPath)) return kOff;
  if (skip) return retained(cronPath);
  const reason = removeEntry(fs, cronPath);
  if (!reason) return kOff;
  return failed(`could not remove ${cronPath} (${reason}); ${kStillSyncs}`);
};

const stopLaunchAgent = ({ fs, execFileSync, skip, plistPath }) => {
  const hadPlist = fs.existsSync(plistPath);
  let loaded = readLaunchdState(execFileSync);
  if (!hadPlist && loaded !== true) return kOff;
  if (skip) {
    return retained(hadPlist ? plistPath : `the launchd job ${kLaunchdLabel}`);
  }

  if (hadPlist) {
    tryLaunchctl(execFileSync, ["unload", "-w", plistPath]);
    loaded = readLaunchdState(execFileSync);
  }
  if (loaded === true) tryLaunchctl(execFileSync, ["remove", kLaunchdLabel]);
  const reason = removeEntry(fs, plistPath);
  loaded = readLaunchdState(execFileSync);

  if (reason) {
    return failed(`could not remove ${plistPath} (${reason}); ${kStillSyncs}`);
  }
  if (loaded === true) {
    return failed(
      `the launchd job ${kLaunchdLabel} is still loaded and ${kStillSyncs} until you run "launchctl remove ${kLaunchdLabel}" or log out`,
    );
  }
  if (loaded === null && hadPlist) {
    return failed(
      `removed ${plistPath}, but could not confirm that the launchd job ${kLaunchdLabel} stopped; ${kStillSyncs} if it is loaded`,
    );
  }
  return kOff;
};

// A schedule from before the setup became read-only would still commit and push.
// Never throws for a schedule it cannot remove: start continues.
const stopHourlySyncForReadOnly = ({
  fs,
  execFileSync,
  platform,
  homeDir,
  skip,
  cronPath = kDefaultCronPath,
}) => {
  if (platform !== "darwin") return stopCronEntry({ fs, skip, cronPath });
  const plistPath = path.join(
    homeDir,
    "Library",
    "LaunchAgents",
    `${kLaunchdLabel}.plist`,
  );
  return stopLaunchAgent({ fs, execFileSync, skip, plistPath });
};

module.exports = { stopHourlySyncForReadOnly };
