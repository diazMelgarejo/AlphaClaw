---
name: test-driven-development
description: Workflow command scaffold for test-driven-development in AlphaClaw.
allowed-tools: Read, Grep, Glob
---

# /test-driven-development

Use this workflow when working on **test-driven-development** in `AlphaClaw`.

## Goal

Test-first development workflow (TDD)

## Common Files

- `**/*.test.*`
- `**/*.spec.*`
- `lib/**/*`
- `bin/**/*`

## Suggested Sequence

1. Understand the current state and failure mode before editing.
2. Write a test for the wanted behavior, run it, and check that it fails for the expected reason.
3. Make the smallest coherent change that passes the test.
4. Run the test again, then the most relevant verification for touched files.
5. Summarize what changed and what still needs review.

## Typical Commit Signals

- Write failing test
- Implement code to pass test
- Refactor if needed

## Notes

- Treat this as a scaffold, not a hard-coded script.
- Update the command if the workflow evolves materially.
