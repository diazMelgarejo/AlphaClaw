const path = require("node:path");
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const { pathToFileURL } = require("node:url");

const kScript = path.join(__dirname, "..", "..", "scripts", "ci", "platform-coverage.mjs");
const load = () => import(pathToFileURL(kScript).href);

const inventory = (statuses, file = "tests/a.test.js") => ({
  schema: 1,
  files: [{ file, status: "passed" }],
  tests: Object.entries(statuses).map(([name, status]) => ({ file, name, occurrence: 0, status })),
});

describe("ci/platform-coverage", () => {
  it("accepts a test that is skipped on Windows and runs on Linux and macOS", async () => {
    const { checkPlatformCoverage } = await load();
    const both = inventory({ modes: "passed" });
    const result = checkPlatformCoverage({ linux: both, macos: both, windows: inventory({ modes: "skipped" }), allowed: {} });
    expect(result.problems).toEqual([]);
    expect(result.counts.windows).toEqual({ ran: 0, skipped: 1 });
  });

  it("reports a test that stops running on macOS, on Linux or on both", async () => {
    const { checkPlatformCoverage } = await load();
    const result = checkPlatformCoverage({
      linux: inventory({ a: "passed", b: "skipped", c: "skipped" }),
      macos: inventory({ a: "skipped", b: "passed", c: "todo" }),
      allowed: {},
    });
    expect(result.problems.map(({ place, actual, keys }) => [place, actual, keys])).toEqual([
      ["linux", 1, ["tests/a.test.js :: a"]],
      ["macos", 1, ["tests/a.test.js :: b"]],
      ["none", 1, ["tests/a.test.js :: c"]],
    ]);
  });

  it("counts a test that is missing on one system, and a failed test as one that ran", async () => {
    const { checkPlatformCoverage } = await load();
    const result = checkPlatformCoverage({
      linux: inventory({ a: "passed", b: "failed" }),
      macos: inventory({ b: "passed" }),
      allowed: {},
    });
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatchObject({ place: "linux", keys: ["tests/a.test.js :: a"] });
  });

  it("wants the exact number and a reason for each exception", async () => {
    const { checkPlatformCoverage } = await load();
    const linux = inventory({ a: "passed" });
    const macos = inventory({ a: "skipped" });
    const problems = (allowed) => checkPlatformCoverage({ linux, macos, allowed }).problems.map(({ place }) => place);
    expect(problems({ "tests/a.test.js": { linux: 1, why: "reads /proc" } })).toEqual([]);
    expect(problems({ "tests/a.test.js": { linux: 2, why: "reads /proc" } })).toEqual(["linux"]);
    expect(problems({ "tests/a.test.js": { linux: 1 } })).toEqual(["why"]);
    expect(problems({ "tests/a.test.js": { linux: 1, why: "x" }, "tests/gone.test.js": { macos: 1, why: "x" } })).toEqual(["macos"]);
  });

  it("fails the job when the list is out of date or a system sent nothing", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "platform-coverage-"));
    try {
      const allowed = path.join(dir, "allowed.json");
      writeFileSync(allowed, "{}");
      const send = (name, statuses) => {
        mkdirSync(path.join(dir, `platform-inventory-${name}`), { recursive: true });
        writeFileSync(path.join(dir, `platform-inventory-${name}`, "inventory.json"), JSON.stringify(inventory(statuses)));
      };
      const run = () => spawnSync(process.execPath, [kScript, dir, allowed], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
      send("linux", { a: "passed" });
      expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining("No test inventory from macos") });
      send("macos", { a: "passed" });
      expect(run().status).toBe(0);
      send("macos", { a: "skipped" });
      expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("run only on Linux: 1, listed: 0") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is wired to the three systems in ci.yml", () => {
    const ci = readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("name: platform-inventory-linux");
    expect(ci).toContain("'macos' || 'windows'");
    expect(ci).toMatch(/platform-coverage:[\s\S]*needs: \[test, platforms\][\s\S]*platform-coverage\.mjs platform-inventories tests\/platform-only\.json/);
  });
});
