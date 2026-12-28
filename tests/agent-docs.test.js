const fs = require("fs");
const path = require("path");

const kRepoRoot = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(kRepoRoot, file), "utf8");

// No TOML or YAML parser is a dependency here, so both checks fail closed: only
// one plain spelling passes and everything else is reported.
const kServerHeader = /^\[mcp_servers\.[\w-]+\]$/;
const kServerLines = {
  enabled: /^enabled = false$/,
  command: /^command = "npx"$/,
  args: /^args = \["-y", "@[\w.-]+\/[\w.-]+@\d+\.\d+\.\d+"(, "--[\w-]+")*\]$/,
  url: /^url = "https:\/\/[^"\\\s]+"$/,
};

const configProblems = (text) => {
  const problems = [];
  const servers = [];
  let server = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    // An escape such as \u005f could spell mcp_servers without showing it.
    if (line.includes("\\")) problems.push(`backslash: ${line}`);
    if (kServerHeader.test(line)) {
      server = { name: line, keys: [] };
      servers.push(server);
    } else if (line.includes("mcp_servers")) {
      problems.push(`server spelling: ${line}`);
    } else if (/^\[.*\]$/.test(line)) {
      server = null;
    } else if (server) {
      const key = Object.keys(kServerLines).find((name) => kServerLines[name].test(line));
      if (key) server.keys.push(key);
      else problems.push(`${server.name} line: ${line}`);
    }
  }
  for (const { name, keys } of servers) {
    const shape = keys.sort().join();
    if (shape !== "args,command,enabled" && shape !== "enabled,url") {
      problems.push(`${name} needs enabled = false and either command+args or url`);
    }
  }
  return problems;
};

const commandProblems = (text) => {
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) return ["no frontmatter block"];
  const problems = [];
  let toolLines = 0;
  for (const line of lines.slice(1, end)) {
    const [, key, value] = line.match(/^(name|description|allowed-tools): (.+)$/) || [];
    if (!key) problems.push(`frontmatter line: ${line}`);
    if (key !== "allowed-tools") continue;
    toolLines += 1;
    for (const tool of value.split(",").map((item) => item.trim())) {
      if (!["Read", "Grep", "Glob"].includes(tool)) problems.push(`tool: ${tool}`);
    }
  }
  if (toolLines !== 1) problems.push("needs exactly one allowed-tools line");
  return problems;
};

const server = (...lines) => ["[mcp_servers.x]", ...lines].join("\n");
const kOff = "enabled = false";
const kNpx = 'command = "npx"';
const kPinned = 'args = ["-y", "@scope/name@1.2.3"]';
const kLatest = 'args = ["-y", "@scope/name@latest"]';
const frontmatter = (...lines) => ["---", "name: x", ...lines, "---", ""].join("\n");

// Agents follow these files literally, so a stale line in them is a bug.
describe("agent instruction files", () => {
  it("keeps every MCP server in .codex/config.toml off and pinned", () => {
    const config = read(".codex/config.toml");
    expect(config).toMatch(/^\[mcp_servers\./m);
    expect(configProblems(config)).toEqual([]);
  });

  it.each([
    ["double-quoted npx, unpinned", server(kOff, 'command="npx"', 'args = ["-y", "name"]')],
    ["single-quoted npx, unpinned", server(kOff, "command = 'npx'", "args = ['-y', 'name']")],
    ["@latest", server(kOff, kNpx, kLatest)],
    ["dotted key", `mcp_servers.x.command = "npx"`],
    ["inline table", `mcp_servers = { x = { command = "npx" } }`],
    ["escaped key", `"mcp\\u005fservers".x.command = "npx"`],
    ["sub-table", `${server(kOff, kNpx, kPinned)}\n[mcp_servers.x.env]`],
    ["enabled = true", server("enabled = true", kNpx, kPinned)],
    ["enabled missing", server(kNpx, kPinned)],
  ])("rejects a server config with %s", (_, text) => {
    expect(configProblems(text)).not.toEqual([]);
  });

  it("pre-approves only read-only tools in .claude/commands", () => {
    const dir = path.join(kRepoRoot, ".claude", "commands");
    for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".md"))) {
      expect(commandProblems(read(`.claude/commands/${file}`)), file).toEqual([]);
    }
  });

  it.each([
    ["list-form Bash", frontmatter("allowed-tools:", "  - Bash")],
    ["inline Bash", frontmatter("allowed-tools: Read, Bash")],
    ["allowed_tools", frontmatter("allowed_tools: Read")],
    ["a quoted key", frontmatter('"allowed-tools": Bash')],
  ])("rejects command frontmatter with %s", (_, text) => {
    expect(commandProblems(text)).not.toEqual([]);
  });

  it("links only to files that exist in this checkout", () => {
    for (const file of ["SKILL.md", ".codex/AGENTS.md"]) {
      const links = [...read(file).matchAll(/\]\(([^)#\s]+)/g)].map((match) => match[1]);
      for (const link of links.filter((target) => !/^https?:/.test(target))) {
        const target = path.resolve(kRepoRoot, path.dirname(file), link);
        expect(target.startsWith(kRepoRoot + path.sep), `${file} -> ${link}`).toBe(true);
        expect(fs.existsSync(target), `${file} -> ${link}`).toBe(true);
      }
    }
  });
});
