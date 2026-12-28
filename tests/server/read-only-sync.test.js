const path = require("path");
const { stopHourlySyncForReadOnly } = require("../../lib/cli/read-only-sync");

const kLabel = "com.alphaclaw.hourly-sync";
const kHomeDir = path.join("home", "operator");
const kPlistPath = path.join(kHomeDir, "Library", "LaunchAgents", `${kLabel}.plist`);
const kCronPath = "/etc/cron.d/openclaw-hourly-sync";

const createFs = ({ files = [], rmError = "" } = {}) => {
  const present = new Set(files);
  return {
    existsSync: vi.fn((filePath) => present.has(filePath)),
    rmSync: vi.fn((filePath) => {
      if (rmError) throw new Error(rmError);
      present.delete(filePath);
    }),
  };
};

const exitError = (status) => Object.assign(new Error("launchctl failed"), { status });

// A launchctl that keeps the job's state; unload and remove can be made to fail.
const createLaunchctl = ({ loaded = false, unloadFails = false, removeFails = false } = {}) => {
  let isLoaded = loaded;
  return vi.fn((_command, [action]) => {
    if (action === "list") {
      if (!isLoaded) throw exitError(113);
      return;
    }
    if (action === "unload" && unloadFails) throw exitError(5);
    if (action === "remove" && removeFails) throw exitError(3);
    isLoaded = false;
  });
};

const missingLaunchctl = () =>
  vi.fn(() => {
    throw Object.assign(new Error("spawn launchctl ENOENT"), { code: "ENOENT" });
  });

const actionsOf = (execFileSync) => execFileSync.mock.calls.map(([, args]) => args[0]);

const stop = ({ fs, execFileSync = vi.fn(), platform = "linux", skip = false }) =>
  stopHourlySyncForReadOnly({ fs, execFileSync, platform, homeDir: kHomeDir, skip });

describe("cli/read-only-sync on Linux", () => {
  it("reports off when there is no cron entry", () => {
    const fs = createFs();
    expect(stop({ fs })).toEqual({ status: "off", message: "hourly Git sync is off" });
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it("removes the cron entry and reports off", () => {
    const fs = createFs({ files: [kCronPath] });
    expect(stop({ fs }).status).toBe("off");
    expect(fs.existsSync(kCronPath)).toBe(false);
  });

  it("reports a failed removal with the reason and the path", () => {
    const fs = createFs({ files: [kCronPath], rmError: "EACCES: permission denied" });
    const result = stop({ fs });
    expect(result.status).toBe("failed");
    expect(result.message).toContain(kCronPath);
    expect(result.message).toContain("EACCES: permission denied");
    expect(result.message).toContain("can still commit and push");
    expect(result.message).not.toContain("is off");
  });

  it("keeps the cron entry when system cron changes are skipped", () => {
    const fs = createFs({ files: [kCronPath] });
    const result = stop({ fs, skip: true });
    expect(result.status).toBe("retained");
    expect(result.message).toContain(kCronPath);
    expect(result.message).toContain("ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL");
    expect(result.message).toContain("can still commit and push");
    expect(result.message).not.toContain("is off");
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it("reports off when skipped and there is no cron entry", () => {
    expect(stop({ fs: createFs(), skip: true }).status).toBe("off");
  });

  it("accepts another cron path", () => {
    const fs = createFs({ files: ["other-cron"] });
    stopHourlySyncForReadOnly({ fs, platform: "linux", skip: false, cronPath: "other-cron" });
    expect(fs.rmSync).toHaveBeenCalledWith("other-cron", { force: true });
  });
});

describe("cli/read-only-sync on macOS", () => {
  const run = (options) => stop({ platform: "darwin", ...options });

  it("reports off when there is no plist and no loaded job", () => {
    const fs = createFs();
    const execFileSync = createLaunchctl();
    expect(run({ fs, execFileSync }).status).toBe("off");
    expect(actionsOf(execFileSync)).toEqual(["list"]);
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it("unloads the job and deletes the plist", () => {
    const fs = createFs({ files: [kPlistPath] });
    const execFileSync = createLaunchctl({ loaded: true });
    expect(run({ fs, execFileSync }).status).toBe("off");
    expect(execFileSync).toHaveBeenCalledWith("launchctl", ["unload", "-w", kPlistPath], { stdio: "ignore" });
    expect(actionsOf(execFileSync)).not.toContain("remove");
    expect(fs.existsSync(kPlistPath)).toBe(false);
  });

  it("removes the job and still deletes the plist when unload throws", () => {
    const fs = createFs({ files: [kPlistPath] });
    const execFileSync = createLaunchctl({ loaded: true, unloadFails: true });
    expect(run({ fs, execFileSync }).status).toBe("off");
    expect(execFileSync).toHaveBeenCalledWith("launchctl", ["remove", kLabel], { stdio: "ignore" });
    expect(fs.existsSync(kPlistPath)).toBe(false);
  });

  it("deletes the plist but reports a job that stays loaded", () => {
    const fs = createFs({ files: [kPlistPath] });
    const execFileSync = createLaunchctl({ loaded: true, unloadFails: true, removeFails: true });
    const result = run({ fs, execFileSync });
    expect(result.status).toBe("failed");
    expect(result.message).toContain(`launchctl remove ${kLabel}`);
    expect(result.message).toContain("log out");
    expect(result.message).not.toContain("is off");
    expect(fs.existsSync(kPlistPath)).toBe(false);
  });

  it("reports a plist that cannot be deleted", () => {
    const fs = createFs({ files: [kPlistPath], rmError: "EPERM: operation not permitted" });
    const result = run({ fs, execFileSync: createLaunchctl({ loaded: true }) });
    expect(result.status).toBe("failed");
    expect(result.message).toContain(kPlistPath);
    expect(result.message).toContain("EPERM: operation not permitted");
    expect(result.message).toContain("can still commit and push");
  });

  it("removes a loaded job that has no plist", () => {
    const execFileSync = createLaunchctl({ loaded: true });
    expect(run({ fs: createFs(), execFileSync }).status).toBe("off");
    expect(actionsOf(execFileSync)).toContain("remove");
    expect(actionsOf(execFileSync)).not.toContain("unload");
  });

  it("reports a loaded job without a plist that cannot be removed", () => {
    const execFileSync = createLaunchctl({ loaded: true, removeFails: true });
    expect(run({ fs: createFs(), execFileSync }).status).toBe("failed");
  });

  it("does not claim off when the job state cannot be confirmed", () => {
    const fs = createFs({ files: [kPlistPath] });
    const result = run({ fs, execFileSync: missingLaunchctl() });
    expect(result.status).toBe("failed");
    expect(result.message).toContain("could not confirm");
    expect(result.message).not.toContain("is off");
    expect(fs.existsSync(kPlistPath)).toBe(false);
  });

  it("reports off when the state is unknown and there was no plist", () => {
    expect(run({ fs: createFs(), execFileSync: missingLaunchctl() }).status).toBe("off");
  });

  it.each([
    ["the plist", [kPlistPath], false, kPlistPath],
    ["a loaded job without a plist", [], true, kLabel],
  ])("keeps %s when system cron changes are skipped", (_name, files, loaded, entry) => {
    const fs = createFs({ files });
    const execFileSync = createLaunchctl({ loaded });
    const result = run({ fs, execFileSync, skip: true });
    expect(result.status).toBe("retained");
    expect(result.message).toContain(entry);
    expect(result.message).toContain("can still commit and push");
    expect(actionsOf(execFileSync)).toEqual(["list"]);
    expect(fs.rmSync).not.toHaveBeenCalled();
  });
});
