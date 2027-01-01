const fs = require("fs");

// Hosts that put their own proxy in front of the container. Some of them run it
// without /.dockerenv (the same list as restartProcess in alphaclaw-version.js).
const kPlatformEnvKeys = ["RAILWAY_ENVIRONMENT", "RENDER", "FLY_APP_NAME"];

// The Setup UI is an admin page, so on a plain Mac or Linux host it listens on
// loopback only. In a container the platform decides who can reach the port.
// A data folder such as /data is no evidence of a container.
const resolveListenHost = ({ env = process.env, fsModule = fs } = {}) => {
  const override = String(env.ALPHACLAW_BIND_HOST || "").trim();
  if (override) return override;
  const inContainer =
    fsModule.existsSync("/.dockerenv") ||
    kPlatformEnvKeys.some((key) => String(env[key] || "").trim());
  return inContainer ? "0.0.0.0" : "127.0.0.1";
};

module.exports = { resolveListenHost };
