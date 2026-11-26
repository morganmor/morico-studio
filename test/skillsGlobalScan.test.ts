import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listSkills, loadSkill, skillRoots } from '../server/skills/store.js';

function writeSkill(dir: string, name: string, description: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'SKILL.md'),
    ['---', `name: ${name}`, `description: ${description}`, '---', '', body, ''].join('\n'),
    'utf8',
  );
}

test('skills are discovered from the machine-wide ~/.agents/skills and ~/.claude/skills roots', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'moriko-home-'));
  const workspace = mkdtempSync(path.join(tmpdir(), 'moriko-ws-'));
  try {
    writeSkill(
      path.join(home, '.agents', 'skills', 'home-agents-scan'),
      'home-agents-scan',
      'Director-first motion pipeline from the global agents folder.',
      'GLOBAL AGENTS BODY',
    );
    writeSkill(
      path.join(home, '.claude', 'skills', 'home-claude-scan'),
      'home-claude-scan',
      'Production helpers from the global claude folder.',
      'GLOBAL CLAUDE BODY',
    );

    const roots = skillRoots(workspace, home);
    assert.ok(roots.some((entry) => entry.root === path.join(home, '.agents', 'skills')));
    assert.ok(roots.some((entry) => entry.root === path.join(home, '.claude', 'skills')));

    const skills = listSkills(workspace, home);
    const names = skills.map((entry) => entry.name);
    assert.ok(names.includes('home-agents-scan'), 'the ~/.agents/skills skill must be discovered');
    assert.ok(names.includes('home-claude-scan'), 'the ~/.claude/skills skill must be discovered');

    const loaded = loadSkill('home-agents-scan', workspace, home);
    assert.ok(loaded, 'the global skill must load');
    assert.equal(loaded.scope, 'compat');
    assert.ok(loaded.body.includes('GLOBAL AGENTS BODY'));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('project-scope skills override a same-named global skill', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'moriko-home-'));
  const workspace = mkdtempSync(path.join(tmpdir(), 'moriko-ws-'));
  try {
    writeSkill(
      path.join(home, '.agents', 'skills', 'override-demo'),
      'override-demo',
      'Global copy.',
      'GLOBAL BODY',
    );
    writeSkill(
      path.join(workspace, '.moriko', 'skills', 'override-demo'),
      'override-demo',
      'Workspace copy.',
      'WORKSPACE BODY',
    );
    writeSkill(
      path.join(home, '.agents', 'skills', 'renderer'),
      'renderer',
      'Global renderer.',
      'GLOBAL RENDERER',
    );
    writeSkill(
      path.join(workspace, '.agents', 'skills', 'renderer'),
      'renderer',
      'Workspace renderer.',
      'WORKSPACE RENDERER',
    );

    const skills = listSkills(workspace, home);
    const override = skills.find((entry) => entry.name === 'override-demo');
    assert.ok(override);
    assert.equal(override.scope, 'workspace', 'the workspace .moriko skill wins');
    assert.equal(override.description, 'Workspace copy.');

    const renderer = skills.find((entry) => entry.name === 'renderer');
    assert.ok(renderer);
    assert.equal(renderer.description, 'Workspace renderer.', 'workspace .agents beats the home .agents root');

    const loaded = loadSkill('override-demo', workspace, home);
    assert.ok(loaded);
    assert.ok(loaded.body.includes('WORKSPACE BODY'));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});
