# OpxSkills `SKILL.md` Validator — GitHub Action

[![CI](https://github.com/alvintclam/validate-skill-action/actions/workflows/ci.yml/badge.svg)](https://github.com/alvintclam/validate-skill-action/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Web Validator](https://img.shields.io/badge/Browser%20Validator-opxskills.com-2563eb)](https://www.opxskills.com/tools/skill-validator)

Zero-dependency GitHub Action that lints `SKILL.md` agent skill files on every pull request for **Claude Code**, **Cursor**, **GitHub Copilot**, **OpenAI Codex CLI**, and **Gemini CLI**.

Catches the exact mechanical bugs that silently prevent skills from loading or triggering — with native PR diff annotations, a GitHub Job Summary table, and an optional sticky PR comment linking directly to [OpxSkills SKILL.md Validator](https://www.opxskills.com/tools/skill-validator).

## What it checks

- **Exact filename casing** — fails on lowercase `skill.md` or `Skill.md`
- **YAML frontmatter fences & syntax** — catches missing/unclosed `---`, tab indentation, and unquoted colons (`: `)
- **Required schema & folder alignment** — validates lowercase kebab-case `name`, parent folder match, and `description`
- **Trigger quality** — flags vague openers (`"Helps with..."`), first-person phrasing, short/oversized descriptions, and missing `"Use when..."` / file-type trigger cues
- **Progressive-disclosure token budget** — estimates frontmatter + body tokens and flags oversized (>4,500 token) bodies or unfinished `TODO`/`TBD` placeholders

## Quick start

Save as `.github/workflows/lint-skills.yml`:

```yaml
name: Validate SKILL.md

on:
  pull_request:
    paths:
      - '.claude/skills/**'
      - '.cursor/skills/**'
      - '.agents/skills/**'
  push:
    branches: [main]
    paths:
      - '.claude/skills/**'
      - '.cursor/skills/**'
      - '.agents/skills/**'

permissions:
  contents: read
  pull-requests: write # Optional: enables sticky PR audit summary comments

jobs:
  validate-skills:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: alvintclam/validate-skill-action@v1
        with:
          paths: '.claude/skills,.cursor/skills,.agents/skills'
          min-score: '80'
          github-token: ${{ github.token }}
```

> **Note on fork PRs:** If a pull request comes from a fork with read-only `github.token`, the action still emits PR file annotations and writes the full report to the GitHub Job Summary without failing on comment permissions.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `paths` | `.claude/skills,.cursor/skills,.agents/skills` | Comma- or newline-separated list of files or directories to scan recursively. |
| `fail-on-warnings` | `false` | Fail the workflow if any warning is found (not just blocking errors). |
| `fail-on-missing` | `false` | Fail if no `SKILL.md` files match `paths`. |
| `min-score` | `0` | Minimum required 0–100 score per file (set `80` for strict team quality gates). |
| `comment-pr` | `true` | Create or update a single sticky PR comment (`<!-- opxskills-skill-validator -->`). |
| `github-token` | `''` | Pass `${{ github.token }}` to enable sticky PR comments. |

## Outputs

| Output | Description |
| --- | --- |
| `files-checked` | Total number of `SKILL.md` files scanned. |
| `passed` | Number of files that passed all enabled gates. |
| `failed` | Number of files that failed. |
| `warnings` | Total warning count across all scanned files. |
| `average-score` | Average 0–100 quality score across scanned files. |
| `summary-markdown` | Full GitHub-flavored Markdown report. |

## Live README Score Badge & Browser Validator

- **1-Click Browser Auto-Fix, Trigger Simulator & `.cursorrules`/`.mdc`/`CLAUDE.md` Converter** (100% client-side): https://www.opxskills.com/tools/skill-validator
- **Live GitHub `SKILL.md` Audit Badge** (paste into any public repo README):
  ```markdown
  [![SKILL.md Audit](https://www.opxskills.com/badge/github.svg?url=https%3A%2F%2Fgithub.com%2FOWNER%2FREPO%2Fblob%2Fmain%2F.claude%2Fskills%2Fmy-skill%2FSKILL.md)](https://www.opxskills.com/tools/skill-validator?github=https%3A%2F%2Fgithub.com%2FOWNER%2FREPO%2Fblob%2Fmain%2F.claude%2Fskills%2Fmy-skill%2FSKILL.md)
  ```
- **Local Zero-Dependency CLI**: `npx -y opxskills validate .claude/skills`
- **Curated Developer Skill Stacks**: https://www.opxskills.com/stacks

## Development

```bash
npm test
```

## License

MIT
