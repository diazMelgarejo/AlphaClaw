// Compare the test inventories (scripts/ci/test-inventory.mjs) of one commit on
// Linux, macOS and Windows, so a test marked "not on Windows" is known to run
// on the other two and no test quietly runs nowhere.
//
// Every test must run on Linux and on macOS. A test that runs on one of them,
// or on neither, counts as an exception of its file, and tests/platform-only.json
// holds the number and the reason:
//   { "tests/server/x.test.js": { "linux": 3, "why": "reads /proc" } }
// The keys "linux", "macos" and "none" say where such tests run. The numbers
// are exact: a new exception has to be written down, and an old one removed.
// A failed test did run; its own job reports the failure.
//
// Usage: node scripts/ci/platform-coverage.mjs <inventories dir> <platform-only.json>
//   <dir>/platform-inventory-<linux|macos|windows>/inventory.json
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { testKey } from "./inventory-diff.mjs";

const kPlaces = ["linux", "macos", "none"];
const ran = (test) => test !== undefined && test.status !== "skipped" && test.status !== "todo";
const byKey = (inventory) => new Map(inventory.tests.map((test) => [testKey(test), test]));

export const findExceptions = ({ linux, macos }) => {
  const maps = { linux: byKey(linux), macos: byKey(macos) };
  const exceptions = {};
  for (const key of new Set([...maps.linux.keys(), ...maps.macos.keys()])) {
    const onLinux = ran(maps.linux.get(key));
    const onMacos = ran(maps.macos.get(key));
    if (onLinux && onMacos) continue;
    const place = onLinux ? "linux" : onMacos ? "macos" : "none";
    const { file } = maps.linux.get(key) ?? maps.macos.get(key);
    const entry = (exceptions[file] ??= {});
    (entry[place] ??= []).push(key);
  }
  return exceptions;
};

export const checkPlatformCoverage = ({ linux, macos, windows = null, allowed }) => {
  const found = findExceptions({ linux, macos });
  const problems = [];
  for (const file of [...new Set([...Object.keys(found), ...Object.keys(allowed)])].sort()) {
    for (const place of kPlaces) {
      const keys = found[file]?.[place] ?? [];
      const expected = allowed[file]?.[place] ?? 0;
      if (keys.length !== expected) problems.push({ file, place, expected, actual: keys.length, keys });
    }
    if (allowed[file] && !String(allowed[file].why ?? "").trim()) problems.push({ file, place: "why", expected: "a reason", actual: "nothing", keys: [] });
  }
  const counts = (inventory) => ({
    ran: inventory.tests.filter(ran).length,
    skipped: inventory.tests.filter((test) => !ran(test)).length,
  });
  return { problems, found, counts: { linux: counts(linux), macos: counts(macos), ...(windows ? { windows: counts(windows) } : {}) } };
};

const kPlaceText = { linux: "run only on Linux", macos: "run only on macOS", none: "run on neither", why: "reason" };

export const renderCoverage = ({ problems, counts }) => {
  const lines = ["### Platform coverage", "", "| System | ran | skipped |", "|---|---|---|"];
  for (const [name, count] of Object.entries(counts)) lines.push(`| ${name} | ${count.ran} | ${count.skipped} |`);
  lines.push("");
  if (problems.length === 0) {
    lines.push("Every test runs on Linux and macOS, except those listed in tests/platform-only.json.");
    return lines.join("\n");
  }
  lines.push(`**${problems.length} difference(s) from tests/platform-only.json:**`, "");
  for (const { file, place, expected, actual, keys } of problems) {
    lines.push(`- \`${file}\`, ${kPlaceText[place]}: ${actual}, listed: ${expected}`);
    for (const key of keys.slice(0, 20)) lines.push(`  - \`${key}\``);
  }
  return lines.join("\n");
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const [dir, allowedFile] = process.argv.slice(2);
  if (!dir || !allowedFile) {
    console.error("usage: platform-coverage.mjs <inventories dir> <platform-only.json>");
    process.exit(2);
  }
  const read = (name) => {
    const file = path.join(dir, `platform-inventory-${name}`, "inventory.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  };
  const [linux, macos, windows] = ["linux", "macos", "windows"].map(read);
  for (const [name, inventory] of Object.entries({ linux, macos })) {
    if (inventory) continue;
    console.error(`::error::No test inventory from ${name}: its job did not get as far as running the tests.`);
    process.exit(1);
  }
  const result = checkPlatformCoverage({ linux, macos, windows, allowed: JSON.parse(readFileSync(allowedFile, "utf8")) });
  const text = renderCoverage(result);
  console.log(text);
  if (!windows) console.log("::warning::No test inventory from Windows.");
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
  if (result.problems.length > 0) process.exit(1);
}
