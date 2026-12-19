import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  STICKY_COMMENT_MARKER,
  buildAuditSummaryMarkdown,
  collectSkillFiles,
  evaluateFileGate,
  validateSkillFile,
} from './validator.mjs';

function escapeCommandValue(value) {
  return String(value || '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function escapeCommandProperty(value) {
  return escapeCommandValue(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function formatAnnotation(level, { file, line = 1, title, message }) {
  const safeFile = escapeCommandProperty(file);
  const safeTitle = escapeCommandProperty(title);
  const safeMessage = escapeCommandValue(message);
  return `::${level} file=${safeFile},line=${line},title=${safeTitle}::${safeMessage}`;
}

export function parseBoolInput(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export function parseMinScoreInput(value) {
  const parsed = Number.parseInt(String(value || '0').trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(100, parsed);
}

async function appendGitHubOutput(outputFile, outputs) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const str = String(value ?? '');
    if (str.includes('\n')) {
      const delimiter = `OPX_${crypto.randomBytes(8).toString('hex')}`;
      lines.push(`${key}<<${delimiter}\n${str}\n${delimiter}`);
    } else {
      lines.push(`${key}=${str}`);
    }
  }
  await fs.appendFile(outputFile, `${lines.join('\n')}\n`, 'utf8');
}

async function readPullRequestContext(eventPath) {
  if (!eventPath) return null;
  try {
    const raw = await fs.readFile(eventPath, 'utf8');
    const payload = JSON.parse(raw);
    const prNumber = payload?.pull_request?.number || payload?.issue?.number || null;
    const headRef = payload?.pull_request?.head?.ref || '';
    if (!prNumber) return null;
    return { prNumber, headRef };
  } catch {
    return null;
  }
}

export async function upsertStickyPrComment({
  apiBase = 'https://api.github.com',
  repository,
  prNumber,
  token,
  body,
  fetchImpl = fetch,
}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': 'opxskills-validate-skill-action/1.0.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const listUrl = `${apiBase.replace(/\/$/, '')}/repos/${repository}/issues/${prNumber}/comments?per_page=100`;
  const listRes = await fetchImpl(listUrl, { headers });
  if (!listRes.ok) {
    return { ok: false, status: listRes.status, action: 'list-failed' };
  }
  const comments = await listRes.json();
  const existing = Array.isArray(comments)
    ? comments.find((comment) => typeof comment?.body === 'string' && comment.body.includes(STICKY_COMMENT_MARKER))
    : null;

  if (existing && existing.id) {
    const patchUrl = `${apiBase.replace(/\/$/, '')}/repos/${repository}/issues/comments/${existing.id}`;
    const patchRes = await fetchImpl(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body }),
    });
    return { ok: patchRes.ok, status: patchRes.status, action: 'updated', commentId: existing.id };
  }

  const createUrl = `${apiBase.replace(/\/$/, '')}/repos/${repository}/issues/${prNumber}/comments`;
  const createRes = await fetchImpl(createUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body }),
  });
  return { ok: createRes.ok, status: createRes.status, action: 'created' };
}

export async function runAction(env = process.env, options = {}) {
  const cwd = options.cwd || process.cwd();
  const log = options.log || ((line) => console.log(line));
  const fetchImpl = options.fetchImpl || fetch;

  const rawPaths = env.INPUT_PATHS ?? '';
  const failOnWarnings = parseBoolInput(env['INPUT_FAIL-ON-WARNINGS'], false);
  const failOnMissing = parseBoolInput(env['INPUT_FAIL-ON-MISSING'], false);
  const minScore = parseMinScoreInput(env['INPUT_MIN-SCORE']);
  const commentPr = parseBoolInput(env['INPUT_COMMENT-PR'], true);
  const githubToken = (env['INPUT_GITHUB-TOKEN'] || '').trim();

  const files = await collectSkillFiles(rawPaths, cwd);
  const reports = [];

  for (const file of files) {
    const raw = await fs.readFile(file.absPath, 'utf8');
    const report = validateSkillFile(file.relPath, raw);
    reports.push(report);

    for (const err of report.errors) {
      log(
        formatAnnotation('error', {
          file: report.file,
          line: err.line,
          title: err.title,
          message: err.detail,
        })
      );
    }
    for (const warn of report.warnings) {
      log(
        formatAnnotation('warning', {
          file: report.file,
          line: warn.line,
          title: warn.title,
          message: warn.detail,
        })
      );
    }
  }

  const prContext = await readPullRequestContext(env.GITHUB_EVENT_PATH);
  const repository = env.GITHUB_REPOSITORY || '';
  const ref = prContext?.headRef || env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || '';

  const summaryMarkdown = buildAuditSummaryMarkdown(reports, {
    failOnWarnings,
    minScore,
    repository,
    ref,
  });

  const passed = reports.filter((r) => evaluateFileGate(r, { failOnWarnings, minScore })).length;
  const failed = reports.length - passed;
  const warnings = reports.reduce((sum, r) => sum + r.warnings.length, 0);
  const averageScore =
    reports.length > 0
      ? Math.round(reports.reduce((sum, r) => sum + r.score, 0) / reports.length)
      : 0;

  if (env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(env.GITHUB_STEP_SUMMARY, `${summaryMarkdown}\n`, 'utf8');
  }

  await appendGitHubOutput(env.GITHUB_OUTPUT, {
    'files-checked': reports.length,
    passed,
    failed,
    warnings,
    'average-score': averageScore,
    'summary-markdown': summaryMarkdown,
  });

  if (commentPr && githubToken && repository && prContext?.prNumber) {
    try {
      const commentResult = await upsertStickyPrComment({
        apiBase: env.GITHUB_API_URL || 'https://api.github.com',
        repository,
        prNumber: prContext.prNumber,
        token: githubToken,
        body: summaryMarkdown,
        fetchImpl,
      });
      if (!commentResult.ok) {
        log(
          `::notice::Skipped PR comment (HTTP ${commentResult.status}). Grant pull-requests: write permission to enable sticky PR audit comments.`
        );
      }
    } catch (err) {
      log(`::notice::Skipped PR comment (${err instanceof Error ? err.message : String(err)}).`);
    }
  }

  let exitCode = 0;
  if (reports.length === 0 && failOnMissing) {
    log('::error::No SKILL.md files matched the configured paths and fail-on-missing is enabled.');
    exitCode = 1;
  } else if (failed > 0) {
    log(
      `::error::SKILL.md validation failed for ${failed} of ${reports.length} file(s) (average score ${averageScore}/100).`
    );
    exitCode = 1;
  } else {
    log(
      `Validated ${reports.length} SKILL.md file(s): ${passed} passed, ${warnings} warning(s), average score ${averageScore}/100.`
    );
  }

  return {
    exitCode,
    filesChecked: reports.length,
    passed,
    failed,
    warnings,
    averageScore,
    reports,
    summaryMarkdown,
  };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isDirectExecution()) {
  runAction()
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .catch((err) => {
      console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
