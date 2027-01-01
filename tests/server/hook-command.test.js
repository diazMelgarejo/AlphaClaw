const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-hook-command-"));
process.env.ALPHACLAW_ROOT_DIR = path.join(tmpRoot, "root");

const { runGatewayPrelaunchHook } = require("../../lib/server/gateway");
const { runTelegramHostConsentHook, buildHostConsentEnvelope } = require("../../lib/server/telegram-host-consent");
const { itOnUnix } = require("../helpers/platforms");

// The hooks run with a fixed system PATH. On a Mac node usually lives outside
// it (/opt/homebrew/bin, nvm), so `#!/usr/bin/env node` exits 127 unless
// AlphaClaw runs such a hook with its own node.
describe("operator hooks written for node, on a PATH without node", () => {
  const hookDir = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, "hooks-")));
  const marker = path.join(hookDir, "ran.json");
  const hookPath = path.join(hookDir, "hook");
  const env = { PATH: "/nonexistent" };
  // uid 0 without being root; every other check stays real.
  const fstatSync = (fd) => {
    const stat = fs.fstatSync(fd);
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: 0 });
  };
  const runners = {
    telegram: () =>
      runTelegramHostConsentHook({
        hookPath,
        envelope: buildHostConsentEnvelope({ phase: "grant", groupId: "-1008888000001", people: ["22001"] }),
        platform: "darwin",
        env,
        fstatSync,
        log: () => {},
      }),
    gateway: () => runGatewayPrelaunchHook({ hookPath, platform: "darwin", env, fstatSync }),
  };

  beforeAll(() => {
    fs.writeFileSync(hookPath, `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(marker, { force: true }));
  afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  itOnUnix("Windows has no execute bit, so the hook never runs").each(Object.keys(runners))("runs the %s hook on macOS with AlphaClaw's node and no arguments", async (name) => {
    await runners[name]();
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual([]);
  });

  it("changes nothing on Linux, or for a hook with another first line", () => {
    const { hookCommandOf } = require("../../lib/server/utils/hook-command");
    const other = path.join(hookDir, "shell-hook");
    fs.writeFileSync(other, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    for (const [file, platform] of [[hookPath, "linux"], [other, "darwin"]]) {
      const fd = fs.openSync(file, "r");
      try {
        expect(hookCommandOf({ fd, execPath: file, platform })).toEqual({ file, args: [] });
      } finally {
        fs.closeSync(fd);
      }
    }
  });
});
