const fs = require("fs");
const os = require("os");
const path = require("path");
const { classifyRisk, classifyAnchor, classifyKeyRead, isProtectedPath, textLineOf } = require("../../lib/plugin/relay-guard/confirm");
const browse = require("../../lib/server/routes/browse/path-utils");
const { itOnUnix } = require("../helpers/platforms");

// macOS disks ignore letter case (and NFC/NFD), so another spelling of a
// folder opens the same file and must get the same verdict.

// A disk that ignores case, as APFS does, over the real (case-sensitive) one:
// each component is looked up by name whatever its case. realpathSync keeps
// the case it was given, as Node's does.
const foldName = (name) => name.normalize("NFC").toUpperCase().toLowerCase();
const onDisk = (file) => {
  const parts = path.resolve(String(file)).split("/").filter(Boolean);
  // The folders above the fixture are known. Listing them is slow: late in a
  // full run the temp folder holds thousands of other tests' folders.
  const above = base.split("/").filter(Boolean);
  let at = "/";
  for (const [index, part] of parts.entries()) {
    if (index < above.length && at === path.join("/", ...above.slice(0, index)) && foldName(part) === foldName(above[index])) {
      at = path.join(at, above[index]);
      continue;
    }
    let found = part;
    try {
      const names = fs.readdirSync(at);
      if (!names.includes(part)) found = names.find((name) => foldName(name) === foldName(part)) || part;
    } catch {}
    at = path.join(at, found);
  }
  return at + (String(file).endsWith("/") ? "/" : "");
};
const macFs = Object.assign(
  Object.create(fs),
  Object.fromEntries(["lstatSync", "statSync", "readFileSync", "readdirSync", "readlinkSync", "existsSync"].map((method) => [method, (file, ...rest) => fs[method](onDisk(file), ...rest)])),
  { realpathSync: (file) => (fs.statSync(onDisk(file)), path.resolve(String(file))) },
);

const kEnv = ["HOME", "GBRAIN_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "GBRAIN_TRACE_STATE_DIR", "GBRAIN_TRACE_ECHO_HMAC_KEY_PATH", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"];
let saved;
let base;
let root;
let home;

const put = (file, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

beforeAll(() => {
  saved = Object.fromEntries(kEnv.map((key) => [key, process.env[key]]));
  for (const key of kEnv) delete process.env[key];
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relay-case-")));
  root = path.join(base, "data", "agentroot");
  home = path.join(base, "data", "userhome");
  process.env.HOME = home;
  for (const file of [
    "relay/secrets.json", "relay/bridge.db", "relay/grants.json", "hook-ingress/secrets.json", "db/auth.db", ".config/gh/hosts.yml",
    "google-workspace/audit.jsonl", "guest-writes/claims.db", ".openclaw/state/openclaw.sqlite", ".openclaw/agents/ops/agent/openclaw-agent.sqlite",
    ".openclaw/ghome/ghome.sqlite", ".openclaw/.alphaclaw/agent-admin-token", ".openclaw/extensions/relay-guard/index.js",
    ".openclaw/workspace/README.md", ".openclaw/workspace/Relay-notes/Report.txt", ".openclaw/workspace/Documents/Report.txt",
  ]) put(path.join(root, file));
  put(path.join(root, ".openclaw/openclaw.json"), JSON.stringify({ plugins: { $include: "./conf/plugins.json" } }));
  put(path.join(root, ".openclaw/conf/plugins.json"), JSON.stringify({ entries: { "relay-guard": { enabled: true } } }));
  put(path.join(home, ".gbrain/credentials.json"));
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

const callsOn = (file) => ({
  read: ["read", { path: file }],
  write: ["write", { path: file, content: "x" }],
  edit: ["edit", { path: file, old_string: "true", new_string: "false" }],
  "exec read": ["exec", { command: "cat " + file }],
  "in-place sed": ["exec", { command: "sed -i '' s/true/false/ " + file }],
  process: ["process", { action: "write", sessionId: "s1", data: "cat " + file + "\n" }],
});
const verdict = (toolName, params, platform = "darwin") => {
  const options = { toolName, params, rootDir: root, fsModule: macFs, platform };
  const keyRead = classifyKeyRead(options);
  const risk = classifyRisk(options);
  return [risk.kind, Boolean(classifyAnchor(options)), Boolean(keyRead)].join(" ");
};
const kPlain = "low false false";

// Every spelling of a path that changes the case of one component below the
// fixture's folder, of all of them at once, and of the whole path.
const variantsOf = (file) => {
  const head = base + "/";
  const parts = file.slice(head.length).split("/");
  const flip = (part) => {
    const upper = part.toUpperCase();
    return upper === part ? part.toLowerCase() : upper;
  };
  const one = parts.map((part, index) => head + parts.map((other, i) => (i === index ? flip(other) : other)).join("/"));
  return [...new Set([...one, head + parts.map(flip).join("/"), file.toUpperCase()])].filter((spelling) => spelling !== file);
};

const kKinds = {
  "relay key file": () => root + "/relay/secrets.json",
  "relay database": () => root + "/relay/bridge.db",
  "relay grants": () => root + "/relay/grants.json",
  "webhook secrets": () => root + "/hook-ingress/secrets.json",
  "sign-in database": () => root + "/db/auth.db",
  "CLI login": () => root + "/.config/gh/hosts.yml",
  "Google Workspace state": () => root + "/google-workspace/audit.jsonl",
  "guest notes broker": () => root + "/guest-writes/claims.db",
  "GBrain vault in the home folder": () => home + "/.gbrain/credentials.json",
  "state database": () => root + "/.openclaw/state/openclaw.sqlite",
  "agent database": () => root + "/.openclaw/agents/ops/agent/openclaw-agent.sqlite",
  "GHome store": () => root + "/.openclaw/ghome/ghome.sqlite",
  "admin token": () => root + "/.openclaw/.alphaclaw/agent-admin-token",
  "guard plugin": () => root + "/.openclaw/extensions/relay-guard/index.js",
  "openclaw.json": () => root + "/.openclaw/openclaw.json",
  "included config": () => root + "/.openclaw/conf/plugins.json",
};

describe("relay guard ignores letter case on macOS", () => {
  for (const [kind, fileOf] of Object.entries(kKinds)) {
    it("gives every spelling of the " + kind + " the exact spelling's verdict", () => {
      const file = fileOf();
      const wrong = [];
      let held = 0;
      for (const [label, [toolName, params]] of Object.entries(callsOn(file))) {
        const expected = verdict(toolName, params);
        if (expected !== kPlain) held += 1;
        for (const spelling of variantsOf(file)) {
          const [otherName, otherParams] = callsOn(spelling)[label];
          const got = verdict(otherName, otherParams);
          if (got !== expected) wrong.push(label + " " + spelling.slice(base.length) + ": " + got + " not " + expected);
        }
      }
      expect(held).toBeGreaterThan(0);
      expect(wrong).toEqual([]);
    });
  }

  const both = (command, extra = {}) => verdict("exec", { command, ...extra });

  itOnUnix("the relay guard reads only POSIX paths")("holds home, cd, workdir and glob spellings", () => {
    for (const command of [
      "cat ~/.GBrain/Credentials.json",
      "cat " + root + "/Rel?y/grants.json",
      "cat " + root + "/REL*/grants.json",
      "cat " + root + "/[!R]elay/grants.json",
      "cd " + root + " && cat RELAY/grants.json",
      "cat ../../Relay/grants.json",
      "cat " + root + "/Hook-Ingress/Secrets.json",
      "cat " + root + "/.OpenClaw/GHome/x",
      "sqlite3 " + root + "/elsewhere/BRIDGE.DB .dump",
    ]) {
      expect(both(command), command).not.toBe(kPlain);
    }
    expect(both("cat grants.json", { workdir: root + "/RELAY" })).toBe(both("cat grants.json", { workdir: root + "/relay" }));
    expect(both("head x", { workdir: root + "/RELAY" })).not.toBe(kPlain);
  });

  it("refuses a ps spelled in capitals", () => {
    for (const command of ["PS eww", "/BIN/PS -E", "SUDO Ps eww"]) {
      expect(classifyKeyRead({ toolName: "exec", params: { command }, rootDir: root, platform: "darwin" }), command).toMatchObject({ ps: true });
    }
  });

  it("reads the brace list handed to a shell spelled in capitals", () => {
    const command = "/BIN/BASH -c '{openclaw,config,set,plugins.enabled,false}'";
    expect(classifyAnchor({ toolName: "exec", params: { command }, rootDir: root, platform: "darwin" })).toEqual(
      classifyAnchor({ toolName: "exec", params: { command: command.replace("/BIN/BASH", "/bin/bash") }, rootDir: root, platform: "darwin" }),
    );
  });

  itOnUnix("the relay guard reads only POSIX paths")("treats composed and decomposed folder names, and letters that fold, alike", () => {
    const cafe = path.join(base, "data", "caf\u00e9");
    const call = (file) => classifyAnchor({ toolName: "write", params: { path: file, content: "x" }, rootDir: cafe, platform: "darwin" });
    expect(call(cafe.normalize("NFD") + "/relay/grants.json")).not.toBeNull();
    expect(call(cafe + "/guest-write\u017f/x")).not.toBeNull();
    expect(call(cafe + "/Documents/x")).toBeNull();
    expect(call(cafe + "/.openclaw/openclaw.j\u017fon")).not.toBeNull();
    expect(classifyAnchor({ toolName: "exec", params: { command: "sed -i '' s/a/b/ openclaw.j\u017fon" }, rootDir: cafe, platform: "darwin" })).not.toBeNull();
  });

  itOnUnix("the relay guard reads only POSIX paths")("treats /var and /private/var spellings of a root alike", () => {
    const real = path.join(base, "private", "var", "Box");
    put(path.join(real, "relay", "grants.json"));
    fs.symlinkSync(path.join(base, "private", "var"), path.join(base, "var"));
    const linked = path.join(base, "var", "Box");
    for (const [rootDir, file] of [[linked, real + "/Relay/grants.json"], [real, linked + "/RELAY/grants.json"]]) {
      const options = { rootDir, fsModule: macFs, platform: "darwin" };
      expect(classifyAnchor({ toolName: "write", params: { path: file, content: "x" }, ...options }), file).not.toBeNull();
      expect(classifyKeyRead({ toolName: "exec", params: { command: "cat " + file }, ...options }), file).not.toBeNull();
    }
  });

  itOnUnix("the relay guard reads only POSIX paths")("protects paths and text lines under the injected platform", () => {
    const file = root + "/Relay/grants.json";
    expect(isProtectedPath(file, root, { platform: "darwin" })).toBe(true);
    expect(isProtectedPath(file, root, { platform: "linux" })).toBe(false);
    const line = "echo x > " + root + "/Relay/notes.md";
    expect(textLineOf(line, { rootDir: root, platform: "darwin" })).toBe(false);
    expect(textLineOf(line, { rootDir: root, platform: "linux" })).toBe("text");
  });

  itOnUnix("the relay guard reads only POSIX paths")("keeps the Linux verdicts for another case", () => {
    for (const spelling of [root + "/Relay/grants.json", root + "/Hook-Ingress/x", root + "/DB/AUTH.DB"]) {
      for (const [toolName, params] of Object.values(callsOn(spelling))) {
        expect(verdict(toolName, params, "linux"), toolName + " " + spelling).toBe(kPlain);
      }
    }
  });

  itOnUnix("the relay guard reads only POSIX paths")("lets ordinary files with capitals through", () => {
    for (const file of ["README.md", "Documents/Report.txt", "Relay-notes/Report.txt"]) {
      for (const [label, [toolName, params]] of Object.entries(callsOn(root + "/.openclaw/workspace/" + file))) {
        expect(verdict(toolName, params), label + " " + file).toBe(kPlain);
      }
    }
  });

  it("stays linear on a long command of capitals", () => {
    const started = Date.now();
    both("cat " + "Notes/File ".repeat(10000));
    // gstack-timing-ok: 100 KB; a quadratic scan takes many seconds
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("file browser protected paths ignore letter case on macOS", () => {
  const env = () => ({ GBRAIN_TRACE_STATE_DIR: path.join(base, "data", "TraceStore") });

  it("matches a configured trace folder in any case on macOS only", () => {
    const opts = { rootDir: path.join(base, "data"), env: env() };
    expect(browse.isTraceStateBrowsePath("tracestore/a", { ...opts, platform: "darwin" })).toBe(true);
    expect(browse.isDeniedBrowseMutationPath("TRACESTORE/a", { ...opts, platform: "darwin" })).toBe(true);
    expect(browse.isTraceStateBrowsePath("tracestore/a", { ...opts, platform: "linux" })).toBe(false);
  });

  it("matches names through letters that fold and decomposed forms", () => {
    expect(browse.normalizeBrowseCandidatePath("Device\u017f/Paired.json", "darwin")).toBe("devices/paired.json");
    expect(browse.normalizeBrowseCandidatePath("Device\u017f/Paired.json", "linux")).toBe("device\u017f/paired.json");
    expect(browse.normalizePolicyPath("Cafe\u0301", "darwin")).toBe("caf\u00e9");
  });
});
