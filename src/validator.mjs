import fs from 'node:fs/promises';
import path from 'node:path';

export const STICKY_COMMENT_MARKER = '<!-- opxskills-skill-validator -->';
export const DEFAULT_SCAN_PATHS = ['.claude/skills', '.cursor/skills', '.agents/skills'];

const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VAGUE_DESCRIPTION_PATTERN =
  /^(?:helps?\s+with|assists?\s+with|a\s+skill\s+for|general\s+purpose|useful\s+for)\b/i;
const FIRST_PERSON_PATTERN = /\b(?:i\s+can|i\s+will|i\s+help|my\s+job\s+is)\b/i;
const TRIGGER_CUE_PATTERN =
  /\b(?:use\s+when|when\s+the\s+user|when\s+asked|whenever|trigger(?:s|ed)?|if\s+the\s+user|for\s+creating|for\s+converting|for\s+debugging|\.[a-z0-9]{2,5}\b)/i;

export function estimateTokens(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function normalizeSkillSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function parsePathList(rawPaths) {
  if (!rawPaths || !String(rawPaths).trim()) {
    return [...DEFAULT_SCAN_PATHS];
  }
  return String(rawPaths)
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function walkDirectory(dirPath, depth = 0) {
  if (depth > 8) return [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const found = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.next') {
      continue;
    }
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await walkDirectory(full, depth + 1)));
    } else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
      found.push(full);
    }
  }
  return found;
}

export async function collectSkillFiles(rawPaths, cwd = process.cwd()) {
  const candidates = parsePathList(rawPaths);
  const discovered = new Set();

  for (const candidate of candidates) {
    const resolved = path.resolve(cwd, candidate);
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      continue;
    }
    if (stat.isFile()) {
      discovered.add(resolved);
    } else if (stat.isDirectory()) {
      const nested = await walkDirectory(resolved);
      for (const file of nested) {
        discovered.add(file);
      }
    }
  }

  return Array.from(discovered)
    .map((absPath) => ({
      absPath,
      relPath: path.relative(cwd, absPath).split(path.sep).join('/'),
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function parseYamlFrontmatter(content) {
  const normalized = String(content || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const leadingCommentMatch = normalized.match(/^(?:\s*<!--[\s\S]*?-->\s*)+/);
  const leadingLineOffset = leadingCommentMatch
    ? leadingCommentMatch[0].split('\n').length - 1
    : 0;
  const trimmedStart = leadingCommentMatch
    ? normalized.slice(leadingCommentMatch[0].length)
    : normalized;

  if (!trimmedStart.startsWith('---\n') && trimmedStart !== '---') {
    return {
      hasFrontmatter: false,
      hasClosingFence: false,
      attributes: {},
      attrLines: {},
      tabLines: [],
      unquotedColonEntries: [],
      body: normalized.trim(),
      bodyStartLine: 1,
    };
  }

  const lines = trimmedStart.split('\n');
  let endLine = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endLine = i;
      break;
    }
  }

  if (endLine === -1) {
    const tabLines = [];
    for (let i = 1; i < lines.length; i += 1) {
      if (/^\t/.test(lines[i])) tabLines.push(leadingLineOffset + i + 1);
    }
    return {
      hasFrontmatter: true,
      hasClosingFence: false,
      attributes: {},
      attrLines: {},
      tabLines,
      unquotedColonEntries: [],
      body: '',
      bodyStartLine: leadingLineOffset + lines.length,
    };
  }

  const fmLines = lines.slice(1, endLine);
  const attributes = {};
  const attrLines = {};
  const tabLines = [];
  const unquotedColonEntries = [];

  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i];
    const lineNum = leadingLineOffset + i + 2;
    if (/^\t/.test(line)) tabLines.push(lineNum);
    if (!line.trim() || line.trim().startsWith('#')) continue;

    const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!match) continue;

    const key = match[1].toLowerCase();
    attrLines[key] = lineNum;
    let value = match[2].trim();

    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const folded = value.startsWith('>');
      const block = [];
      while (i + 1 < fmLines.length && (/^\s+/.test(fmLines[i + 1]) || fmLines[i + 1].trim() === '')) {
        const nextLine = fmLines[++i];
        if (/^\t/.test(nextLine)) tabLines.push(leadingLineOffset + i + 2);
        block.push(nextLine.trim());
      }
      value = block.filter(Boolean).join(folded ? ' ' : '\n');
    } else {
      const isQuoted =
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"));
      if (!isQuoted && value.includes(': ')) {
        unquotedColonEntries.push({ key, line: lineNum });
      }
      if (isQuoted && value.length >= 2) {
        value = value.slice(1, -1);
      }
    }

    attributes[key] = value.trim();
  }

  return {
    hasFrontmatter: true,
    hasClosingFence: true,
    attributes,
    attrLines,
    tabLines,
    unquotedColonEntries,
    body: lines.slice(endLine + 1).join('\n').trim(),
    bodyStartLine: leadingLineOffset + endLine + 2,
  };
}

export function validateSkillFile(relPath, rawContent) {
  const checks = [];
  const parsed = parseYamlFrontmatter(rawContent);
  const basename = path.posix.basename(relPath.replace(/\\/g, '/'));
  const parentFolder = path.posix.basename(path.posix.dirname(relPath.replace(/\\/g, '/')));

  const rawName = parsed.attributes.name || '';
  const description = parsed.attributes.description || '';
  const disableModelInvocation = parsed.attributes['disable-model-invocation'] === 'true';

  let penalty = 0;
  let blockingErrors = 0;

  // 0. Exact filename casing
  if (basename !== 'SKILL.md' && basename.toLowerCase() === 'skill.md') {
    blockingErrors += 1;
    penalty += 30;
    checks.push({
      id: 'filename-casing',
      severity: 'error',
      line: 1,
      title: `Filename must be uppercase SKILL.md (found "${basename}")`,
      detail: 'Claude Code, Cursor, and Codex discover skills by exact uppercase filename SKILL.md.',
    });
  }

  // 1. Frontmatter presence & fences
  if (!parsed.hasFrontmatter) {
    blockingErrors += 1;
    penalty += 40;
    checks.push({
      id: 'frontmatter-missing',
      severity: 'error',
      line: 1,
      title: 'Missing YAML frontmatter',
      detail: 'SKILL.md must begin with a --- YAML block containing at least name and description.',
    });
  } else if (!parsed.hasClosingFence) {
    blockingErrors += 1;
    penalty += 40;
    checks.push({
      id: 'frontmatter-unclosed',
      severity: 'error',
      line: 1,
      title: 'Unclosed YAML frontmatter',
      detail: 'Add a closing --- fence after frontmatter keys before Markdown instructions.',
    });
  }

  // 2. YAML syntax hazards
  if (parsed.tabLines.length > 0) {
    blockingErrors += 1;
    penalty += 15;
    checks.push({
      id: 'yaml-tabs',
      severity: 'error',
      line: parsed.tabLines[0],
      title: 'Tab characters detected in YAML frontmatter',
      detail: 'YAML forbids tab indentation. Replace leading tabs inside frontmatter with 2 spaces.',
    });
  }

  if (parsed.unquotedColonEntries.length > 0) {
    penalty += 10;
    const keys = parsed.unquotedColonEntries.map((entry) => entry.key).join(', ');
    checks.push({
      id: 'yaml-unquoted-colon',
      severity: 'warning',
      line: parsed.unquotedColonEntries[0].line,
      title: `Unquoted colon in ${keys}`,
      detail: 'Wrap YAML values containing ": " in double quotes or a folded block (>) so strict parsers never fail.',
    });
  }

  // 3. Name validation
  if (!rawName) {
    blockingErrors += 1;
    penalty += 25;
    checks.push({
      id: 'name-missing',
      severity: 'error',
      line: 1,
      title: 'Missing required "name" field',
      detail: 'Add name: your-skill-slug in YAML frontmatter matching the skill folder name.',
    });
  } else {
    if (!VALID_SKILL_NAME.test(rawName)) {
      penalty += 12;
      checks.push({
        id: 'name-format',
        severity: 'warning',
        line: parsed.attrLines.name || 2,
        title: `Skill name "${rawName}" should be lowercase kebab-case`,
        detail: `Use "${normalizeSkillSlug(rawName) || 'my-skill'}" to match cross-agent folder naming rules.`,
      });
    } else if (
      parentFolder &&
      parentFolder !== '.' &&
      parentFolder !== 'skills' &&
      parentFolder !== rawName
    ) {
      penalty += 5;
      checks.push({
        id: 'folder-name-mismatch',
        severity: 'warning',
        line: parsed.attrLines.name || 2,
        title: `Folder "${parentFolder}" does not match frontmatter name "${rawName}"`,
        detail: `Rename the parent directory to "${rawName}" or align the name field so slash commands stay predictable.`,
      });
    }
  }

  // 4. Description / trigger quality
  if (!description) {
    blockingErrors += 1;
    penalty += 30;
    checks.push({
      id: 'description-missing',
      severity: 'error',
      line: 1,
      title: 'Missing required "description" trigger',
      detail: 'Agents only read name + description up front. Without description, the skill will never auto-trigger.',
    });
  } else {
    const descLine = parsed.attrLines.description || 3;
    if (description.length < 40) {
      penalty += 15;
      checks.push({
        id: 'description-short',
        severity: 'warning',
        line: descLine,
        title: `Description is too short (${description.length} chars)`,
        detail: 'Aim for 80-250 characters explaining both what the skill does and when to trigger it.',
      });
    } else if (description.length > 1024) {
      penalty += 10;
      checks.push({
        id: 'description-long',
        severity: 'warning',
        line: descLine,
        title: `Description is very long (${description.length} chars)`,
        detail: 'Keep frontmatter description concise (<350 chars) and move detailed steps into the Markdown body.',
      });
    }

    if (VAGUE_DESCRIPTION_PATTERN.test(description)) {
      penalty += 12;
      checks.push({
        id: 'description-vague',
        severity: 'warning',
        line: descLine,
        title: 'Description opens with a vague phrase',
        detail: 'Replace generic openers like "Helps with..." with concrete deliverables and user phrasing.',
      });
    } else if (!TRIGGER_CUE_PATTERN.test(description)) {
      penalty += 10;
      checks.push({
        id: 'description-trigger-cue',
        severity: 'warning',
        line: descLine,
        title: 'Add explicit "Use when..." trigger wording',
        detail: 'Include a "Use when the user asks for..." clause or file extensions (e.g., .sql, PR diff) to improve trigger accuracy.',
      });
    }

    if (FIRST_PERSON_PATTERN.test(description)) {
      penalty += 5;
      checks.push({
        id: 'description-person',
        severity: 'warning',
        line: descLine,
        title: 'Prefer third-person wording in description',
        detail: 'Write descriptions in third person ("Audit SQL migrations...") rather than first person ("I can help...").',
      });
    }
  }

  // 5. Body & token budget
  const frontmatterTokens = estimateTokens(`${rawName}\n${description}`);
  const bodyTokens = estimateTokens(parsed.body);
  const totalTokens = frontmatterTokens + bodyTokens;

  if (parsed.body.length < 60) {
    penalty += 15;
    checks.push({
      id: 'body-thin',
      severity: 'warning',
      line: parsed.bodyStartLine,
      title: 'Instruction body is very short',
      detail: 'Add ordered steps, constraints, and verification checks below the YAML frontmatter.',
    });
  } else if (!/^#{1,3}\s+|^\s*(?:\d+\.|[-*])\s+/m.test(parsed.body)) {
    penalty += 8;
    checks.push({
      id: 'body-structure',
      severity: 'warning',
      line: parsed.bodyStartLine,
      title: 'Add headings or numbered steps to the body',
      detail: 'Structured checklists and numbered steps are followed more reliably than a wall of prose.',
    });
  }

  if (bodyTokens > 4500) {
    penalty += 10;
    checks.push({
      id: 'body-token-budget',
      severity: 'warning',
      line: parsed.bodyStartLine,
      title: `Large instruction body (~${bodyTokens} tokens)`,
      detail: 'Move deep reference docs or scripts into sibling files (references/ or scripts/) and link them from SKILL.md.',
    });
  }

  if (/\b(?:TODO|TBD|FIXME|\[insert\s)/i.test(parsed.body)) {
    penalty += 6;
    checks.push({
      id: 'body-placeholders',
      severity: 'warning',
      line: parsed.bodyStartLine,
      title: 'Unfinished placeholder text found in body',
      detail: 'Replace TODO/TBD/FIXME placeholders with concrete instructions before merging.',
    });
  }

  const slug = normalizeSkillSlug(rawName) || 'my-skill';
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const errors = checks.filter((c) => c.severity === 'error');
  const warnings = checks.filter((c) => c.severity === 'warning');
  const status = blockingErrors > 0 ? 'will-not-load' : score >= 80 ? 'ready' : 'needs-fixes';

  return {
    file: relPath,
    name: rawName || slug,
    slug,
    score,
    status,
    disableModelInvocation,
    frontmatterTokens,
    bodyTokens,
    totalTokens,
    errors,
    warnings,
    checks,
  };
}

export function evaluateFileGate(report, { failOnWarnings = false, minScore = 0 } = {}) {
  if (report.errors.length > 0) return false;
  if (failOnWarnings && report.warnings.length > 0) return false;
  if (minScore > 0 && report.score < minScore) return false;
  return true;
}

export function buildAuditSummaryMarkdown(reports, options = {}) {
  const {
    failOnWarnings = false,
    minScore = 0,
    repository = '',
    ref = '',
    validatorUrl = 'https://www.opxskills.com/tools/skill-validator',
  } = options;

  const passedCount = reports.filter((r) => evaluateFileGate(r, { failOnWarnings, minScore })).length;
  const failedCount = reports.length - passedCount;
  const totalWarnings = reports.reduce((sum, r) => sum + r.warnings.length, 0);
  const avgScore =
    reports.length > 0
      ? Math.round(reports.reduce((sum, r) => sum + r.score, 0) / reports.length)
      : 0;

  const lines = [
    STICKY_COMMENT_MARKER,
    `### OpxSkills \`SKILL.md\` Validation Report`,
    '',
  ];

  if (reports.length === 0) {
    lines.push('No `SKILL.md` files matched the configured `paths`.');
  } else {
    const headlineStatus = failedCount === 0 ? 'PASS' : 'FAIL';
    lines.push(
      `**Result:** \`${headlineStatus}\` · **${passedCount}/${reports.length}** passed · **${avgScore}/100** average score · **${totalWarnings}** warning(s)`
    );
    lines.push('');
    lines.push('| File | Status | Score | Tokens | Issues |');
    lines.push('| --- | --- | ---: | ---: | --- |');

    for (const report of reports) {
      const ok = evaluateFileGate(report, { failOnWarnings, minScore });
      const statusLabel =
        report.status === 'will-not-load'
          ? 'Will not load'
          : !ok
            ? 'Failed gate'
            : report.status === 'ready'
              ? 'Ready'
              : 'Needs fixes';
      const issueSummary =
        report.errors.length === 0 && report.warnings.length === 0
          ? 'None'
          : `${report.errors.length} error(s), ${report.warnings.length} warning(s)`;

      let fileCell = `\`${report.file}\``;
      if (repository && ref) {
        const ghBlobUrl = `https://github.com/${repository}/blob/${ref}/${report.file}`;
        const liveAuditUrl = `${validatorUrl}?github=${encodeURIComponent(ghBlobUrl)}`;
        fileCell = `[\`${report.file}\`](${liveAuditUrl})`;
      }

      lines.push(
        `| ${fileCell} | ${statusLabel} | ${report.score}/100 | ~${report.totalTokens} | ${issueSummary} |`
      );
    }

    const filesWithFindings = reports.filter((r) => r.errors.length > 0 || r.warnings.length > 0);
    if (filesWithFindings.length > 0) {
      lines.push('');
      lines.push('<details>');
      lines.push(`<summary>View ${filesWithFindings.length} file(s) with findings</summary>`);
      lines.push('');
      for (const report of filesWithFindings) {
        lines.push(`#### \`${report.file}\` (${report.score}/100)`);
        for (const err of report.errors) {
          lines.push(`- **[ERROR]** (line ${err.line}) ${err.title} — ${err.detail}`);
        }
        for (const warn of report.warnings) {
          lines.push(`- **[WARN]** (line ${warn.line}) ${warn.title} — ${warn.detail}`);
        }
        lines.push('');
      }
      lines.push('</details>');
    }
  }

  lines.push('');
  lines.push(
    `---`
  );
  lines.push(
    `Need 1-click Auto-Fix, a live Prompt Trigger Simulator, or a README score badge? Open [OpxSkills SKILL.md Validator](${validatorUrl}).`
  );

  return lines.join('\n');
}
