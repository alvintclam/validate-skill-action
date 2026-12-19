import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { formatAnnotation, runAction, upsertStickyPrComment } from './index.mjs';
import {
  STICKY_COMMENT_MARKER,
  buildAuditSummaryMarkdown,
  collectSkillFiles,
  validateSkillFile,
} from './validator.mjs';

const VALID_SKILL = `---
name: release-notes
description: "Draft user-facing release notes from merged pull requests or git commits. Use when the user asks for a changelog or release notes."
---

# Release Notes

## Workflow

1. Collect the merged PR titles or git log range requested by the user.
2. Group entries under Added, Changed, Fixed, and Removed.
3. Verify every bullet maps to a real commit before publishing.
`;

const BROKEN_SKILL = `---
name: My Broken Skill
description: Helps with Excel: formulas
\tdisable-model-invocation: true
---

TODO add steps later.
`;

describe('OpxSkills validate-skill-action', () => {
  it('scores a valid SKILL.md at 100/100 with zero errors or warnings', () => {
    const report = validateSkillFile('.claude/skills/release-notes/SKILL.md', VALID_SKILL);
    assert.equal(report.status, 'ready');
    assert.equal(report.score, 100);
    assert.equal(report.errors.length, 0);
    assert.equal(report.warnings.length, 0);
  });

  it('catches lowercase skill.md, tab indentation, unquoted colons, vague descriptions, and placeholders with line numbers', () => {
    const report = validateSkillFile('.claude/skills/bad-folder/skill.md', BROKEN_SKILL);
    assert.equal(report.status, 'will-not-load');
    assert.ok(report.errors.some((e) => e.id === 'filename-casing' && e.line === 1));
    assert.ok(report.errors.some((e) => e.id === 'yaml-tabs' && e.line === 4));
    assert.ok(report.warnings.some((w) => w.id === 'yaml-unquoted-colon' && w.line === 3));
    assert.ok(report.warnings.some((w) => w.id === 'name-format' && w.line === 2));
    assert.ok(report.warnings.some((w) => w.id === 'description-vague' && w.line === 3));
    assert.ok(report.warnings.some((w) => w.id === 'body-placeholders'));
  });

  it('flags folder slug mismatch when folder name differs from valid kebab-case frontmatter name', () => {
    const report = validateSkillFile('.agents/skills/wrong-folder/SKILL.md', VALID_SKILL);
    assert.equal(report.errors.length, 0);
    assert.ok(report.warnings.some((w) => w.id === 'folder-name-mismatch'));
  });

  it('runs end-to-end across nested directories, writes GITHUB_STEP_SUMMARY and GITHUB_OUTPUT, and enforces gates', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opx-action-'));
    try {
      await fs.mkdir(path.join(tmpDir, '.claude', 'skills', 'release-notes'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, '.claude', 'skills', 'release-notes', 'SKILL.md'),
        VALID_SKILL,
        'utf8'
      );

      const summaryFile = path.join(tmpDir, 'summary.md');
      const outputFile = path.join(tmpDir, 'output.txt');
      await fs.writeFile(summaryFile, '', 'utf8');
      await fs.writeFile(outputFile, '', 'utf8');

      const logs = [];
      const passRun = await runAction(
        {
          INPUT_PATHS: '.claude/skills,.cursor/skills',
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_OUTPUT: outputFile,
          GITHUB_REPOSITORY: 'alvintclam/example-repo',
          GITHUB_HEAD_REF: 'feat/add-skill',
        },
        { cwd: tmpDir, log: (line) => logs.push(line) }
      );

      assert.equal(passRun.exitCode, 0);
      assert.equal(passRun.filesChecked, 1);
      assert.equal(passRun.passed, 1);
      assert.equal(passRun.failed, 0);
      assert.equal(passRun.averageScore, 100);

      const summaryText = await fs.readFile(summaryFile, 'utf8');
      assert.match(summaryText, /OpxSkills `SKILL\.md` Validation Report/);
      assert.match(summaryText, /https:\/\/www\.opxskills\.com\/tools\/skill-validator\?github=/);

      const outputText = await fs.readFile(outputFile, 'utf8');
      assert.match(outputText, /^files-checked=1$/m);
      assert.match(outputText, /^average-score=100$/m);
      assert.match(outputText, /summary-markdown<<OPX_/);

      // Now add a broken lowercase skill.md under .cursor/skills and confirm failure + annotations
      await fs.mkdir(path.join(tmpDir, '.cursor', 'skills', 'broken'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, '.cursor', 'skills', 'broken', 'skill.md'),
        BROKEN_SKILL,
        'utf8'
      );

      const failLogs = [];
      const failRun = await runAction(
        { INPUT_PATHS: '.claude/skills,.cursor/skills' },
        { cwd: tmpDir, log: (line) => failLogs.push(line) }
      );

      assert.equal(failRun.exitCode, 1);
      assert.equal(failRun.filesChecked, 2);
      assert.equal(failRun.passed, 1);
      assert.equal(failRun.failed, 1);
      assert.ok(failLogs.some((line) => line.startsWith('::error file=.cursor/skills/broken/skill.md,line=1')));
      assert.ok(failLogs.some((line) => line.startsWith('::warning file=.cursor/skills/broken/skill.md,line=3')));

      // Verify min-score gate and fail-on-missing gate
      const emptyRun = await runAction(
        { INPUT_PATHS: 'does-not-exist', 'INPUT_FAIL-ON-MISSING': 'true' },
        { cwd: tmpDir, log: () => {} }
      );
      assert.equal(emptyRun.exitCode, 1);

      const collected = await collectSkillFiles('.claude/skills,.cursor/skills', tmpDir);
      assert.equal(collected.length, 2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('creates and updates sticky PR comments and handles fork 403 permissions gracefully', async () => {
    const calls = [];
    const mockFetchCreate = async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body });
      if ((init.method || 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: true, status: 201, json: async () => ({ id: 99 }) };
    };

    const created = await upsertStickyPrComment({
      repository: 'alvintclam/demo',
      prNumber: 12,
      token: 'ghs_test',
      body: `${STICKY_COMMENT_MARKER}\nHello`,
      fetchImpl: mockFetchCreate,
    });
    assert.equal(created.ok, true);
    assert.equal(created.action, 'created');
    assert.equal(calls[1].method, 'POST');

    const updateCalls = [];
    const mockFetchUpdate = async (url, init = {}) => {
      updateCalls.push({ url, method: init.method || 'GET' });
      if ((init.method || 'GET') === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 42, body: `${STICKY_COMMENT_MARKER}\nOld report` }],
        };
      }
      return { ok: true, status: 200, json: async () => ({ id: 42 }) };
    };

    const updated = await upsertStickyPrComment({
      repository: 'alvintclam/demo',
      prNumber: 12,
      token: 'ghs_test',
      body: `${STICKY_COMMENT_MARKER}\nUpdated report`,
      fetchImpl: mockFetchUpdate,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.action, 'updated');
    assert.equal(updated.commentId, 42);
    assert.match(updateCalls[1].url, /\/issues\/comments\/42$/);

    // Verify 403 on fork PR emits notice instead of throwing
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opx-action-pr-'));
    try {
      await fs.mkdir(path.join(tmpDir, '.claude', 'skills', 'release-notes'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, '.claude', 'skills', 'release-notes', 'SKILL.md'),
        VALID_SKILL,
        'utf8'
      );
      const eventFile = path.join(tmpDir, 'event.json');
      await fs.writeFile(
        eventFile,
        JSON.stringify({ pull_request: { number: 7, head: { ref: 'fork-branch' } } }),
        'utf8'
      );
      const logs = [];
      const res = await runAction(
        {
          INPUT_PATHS: '.claude/skills',
          'INPUT_COMMENT-PR': 'true',
          'INPUT_GITHUB-TOKEN': 'ghs_readonly',
          GITHUB_REPOSITORY: 'alvintclam/demo',
          GITHUB_EVENT_PATH: eventFile,
        },
        {
          cwd: tmpDir,
          log: (line) => logs.push(line),
          fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
        }
      );
      assert.equal(res.exitCode, 0);
      assert.ok(logs.some((line) => line.startsWith('::notice::Skipped PR comment (HTTP 403)')));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('escapes workflow command annotations and renders clean summary markdown', () => {
    const annotated = formatAnnotation('error', {
      file: '.claude/skills/a,b/SKILL.md',
      line: 3,
      title: 'Bad: key',
      message: 'Line 1\nLine 2 100%',
    });
    assert.equal(
      annotated,
      '::error file=.claude/skills/a%2Cb/SKILL.md,line=3,title=Bad%3A key::Line 1%0ALine 2 100%25'
    );

    const summary = buildAuditSummaryMarkdown([]);
    assert.match(summary, /No `SKILL\.md` files matched/);
    assert.match(summary, /https:\/\/www\.opxskills\.com\/tools\/skill-validator/);
  });
});
