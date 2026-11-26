import { existsSync, mkdirSync, readdirSync, statSync, cpSync } from 'node:fs';
import path from 'node:path';

import { skillsDir } from '../paths.js';


export interface SkillSeedReport {
  seeded: string[];
  kept: string[];
}


export function skillsSourceRoot(): string {
  return path.resolve(process.cwd(), 'skills-src');
}


export function seedBuiltinSkills(opts: { sourceRoot?: string; targetRoot?: string } = {}): SkillSeedReport {
  const srcRoot = opts.sourceRoot ?? skillsSourceRoot();
  const targetRoot = opts.targetRoot ?? skillsDir;
  const report: SkillSeedReport = { seeded: [], kept: [] };
  if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) return report;

  for (const entry of readdirSync(srcRoot)) {
    if (entry.startsWith('.') || entry.includes('.bak')) continue;
    const srcDir = path.join(srcRoot, entry);
    if (!statSync(srcDir).isDirectory() || !existsSync(path.join(srcDir, 'SKILL.md'))) continue;
    const targetDir = path.join(targetRoot, entry);
    // Never overwrite an installed skill — the user may have edited it.
    if (existsSync(path.join(targetDir, 'SKILL.md'))) {
      report.kept.push(entry);
      continue;
    }
    mkdirSync(targetDir, { recursive: true });
    cpSync(srcDir, targetDir, { recursive: true });
    report.seeded.push(entry);
  }
  return report;
}
