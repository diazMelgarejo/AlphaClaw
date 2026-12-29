# ECC for Codex CLI

This supplements the root `AGENTS.md` with a repo-local ECC baseline.

## Repo Skill

- Repo-generated Codex skill: `.agents/skills/AlphaClaw/SKILL.md`
- Claude-facing companion skill: `.claude/skills/AlphaClaw/SKILL.md`
- Keep user-specific credentials and private MCPs in `~/.codex/config.toml`, not in this repo.

## MCP Baseline

`.codex/config.toml` lists five MCP servers. All are off by default. Turn one on for one session:

```bash
codex -c mcp_servers.context7.enabled=true
```

Before that, check the package you are about to run: `npm view <package>@<version> dist.integrity`. The version pin does not lock the package's dependencies. Upgrade pins in a reviewed pull request. For GitHub, use the `gh` CLI.

| Server | What it runs or contacts | What it can reach |
|--------|--------------------------|-------------------|
| `context7` | npm package; sends library queries to Context7's service; API key optional | Your files (npx) and Context7's service |
| `exa` | Remote service | The search queries it receives |
| `memory` | Local npm package | Your files (npx); stores what the agent saves in a local file |
| `playwright` | Local npm package, run with `--extension` | Your files (npx) and a browser profile you connect, including signed-in sites |
| `sequential-thinking` | Local npm package; no account | Your files (npx) |

An npx process runs as you and can read what your user account can read, whatever the sandbox setting of the agent roles.

To stop, drop the `-c` override and start a new session. Removing `.codex/config.toml` does not undo past actions or revoke access. Also revoke any API key at the provider, disconnect the browser extension, and delete the memory file if you do not want it.

## Multi-Agent Support

- Explorer: read-only evidence gathering
- Reviewer: correctness, security, and regression review
- Docs researcher: API and release-note verification

## Workflow Files

- `.claude/commands/feature-development.md`
- `.claude/commands/test-driven-development.md`
- `.claude/commands/refactoring.md`

Use these workflow files as reusable task scaffolds when the detected repository workflows recur.
