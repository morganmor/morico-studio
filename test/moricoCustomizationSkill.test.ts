import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseSkillMd } from '../server/skills/parse.js';
import { seedBuiltinSkills } from '../server/skills/seed.js';
import { listSkills } from '../server/skills/store.js';

const SOURCE = path.resolve(process.cwd(), 'skills-src', 'morico-customization', 'SKILL.md');

test('the shipped Morico Customization skill has a valid displayName and body', () => {
  const raw = readFileSync(SOURCE, 'utf8');
  const parsed = parseSkillMd(raw);
  assert.equal(parsed.valid, true, parsed.problem);
  assert.equal(parsed.frontmatter?.name, 'morico-customization');
  assert.equal(parsed.frontmatter?.displayName, 'Morico Customization');
  assert.ok((parsed.frontmatter?.description ?? '').length > 20);
  assert.ok(parsed.body.includes('agent__mcp_manage'), 'body documents the MCP tool');
  assert.ok(parsed.body.includes('agent__moriko_customize'), 'body documents the addon tool');
  assert.ok(parsed.body.includes('mcp.json'), 'body states the mcp.json rule');
});

test('the skill store exposes displayName for the /skills menu', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'moriko-skill-home-'));
  const workspace = mkdtempSync(path.join(tmpdir(), 'moriko-skill-ws-'));
  try {
    const target = path.join(workspace, '.moriko', 'skills', 'morico-customization');
    mkdirSync(target, { recursive: true });
    cpSync(SOURCE, path.join(target, 'SKILL.md'));

    const skills = listSkills(workspace, home);
    const entry = skills.find((skill) => skill.name === 'morico-customization');
    assert.ok(entry, 'the skill must be discovered');
    assert.equal(entry.displayName, 'Morico Customization');
    assert.equal(entry.scope, 'workspace');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('seedBuiltinSkills installs the shipped skill once and keeps user edits', () => {
  const target = mkdtempSync(path.join(tmpdir(), 'moriko-skill-seed-'));
  try {
    const first = seedBuiltinSkills({ targetRoot: target });
    assert.ok(first.seeded.includes('morico-customization'));
    const installed = path.join(target, 'morico-customization', 'SKILL.md');
    assert.ok(existsSync(installed));

    const second = seedBuiltinSkills({ targetRoot: target });
    assert.ok(second.kept.includes('morico-customization'));
    assert.equal(second.seeded.includes('morico-customization'), false);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});
