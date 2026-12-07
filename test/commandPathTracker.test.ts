import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { trackAndCheckCommandPaths } from '../server/agents/tools/commandPathTracker.js';
import { detectDangerousCommand } from '../server/agents/tools/dangerousCommands.js';

const WORKSPACE = path.resolve(process.cwd());

test('allows parent-relative paths that resolve INSIDE workspace after cd', () => {
  const cmd =
    'cd minecraft-rs && cargo check -p mc-world --all-targets --message-format short > ..\\cb.log 2>&1 & type ..\\cb.log';
  assert.equal(trackAndCheckCommandPaths(cmd, WORKSPACE), null);
  assert.equal(detectDangerousCommand(cmd, WORKSPACE), null);

  // Nested cd + .. staying inside workspace
  const nested = 'cd a/b/c && cat ../../file.txt && cd .. && ls ../sibling';
  assert.equal(trackAndCheckCommandPaths(nested, WORKSPACE), null);

  // Tool invoked with initialCwd inside a subdirectory of workspace
  const subCwd = path.join(WORKSPACE, 'minecraft-rs');
  const fromSub = 'cargo check -p mc-world > ..\\cb.log 2>&1 & type ..\\cb.log';
  assert.equal(trackAndCheckCommandPaths(fromSub, WORKSPACE, subCwd), null);
  assert.equal(detectDangerousCommand(fromSub, WORKSPACE, subCwd), null);

  // pushd / popd tracking
  const pushPopOk = 'pushd minecraft-rs && type ..\\cb.log && popd && type cb.log';
  assert.equal(trackAndCheckCommandPaths(pushPopOk, WORKSPACE), null);

  // PowerShell Set-Location tracking
  const psCd = 'Set-Location -Path minecraft-rs; Get-Content ..\\cb.log';
  assert.equal(trackAndCheckCommandPaths(psCd, WORKSPACE), null);
});

test('catches real escapes outside workspace even after cd, pushd/popd, or subshells', () => {
  // Going 2 levels up from 1-level subfolder escapes workspace
  const escapeTwoUp = 'cd minecraft-rs && type ..\\..\\secret.txt';
  const hit1 = trackAndCheckCommandPaths(escapeTwoUp, WORKSPACE);
  assert.ok(hit1);
  assert.equal(hit1.id, 'path-outside-workspace');

  // Direct cd outside workspace
  const cdOut = 'cd .. && ls';
  const hit2 = trackAndCheckCommandPaths(cdOut, WORKSPACE);
  assert.ok(hit2);
  assert.equal(hit2.id, 'path-outside-workspace');

  // After popd returns to workspace root, ..\escape leaves workspace
  const afterPopd = 'pushd minecraft-rs && type ..\\cb.log && popd && type ..\\outside.log';
  const hit3 = trackAndCheckCommandPaths(afterPopd, WORKSPACE);
  assert.ok(hit3);
  assert.equal(hit3.id, 'path-outside-workspace');

  // POSIX subshell (cd sub && ...) does NOT keep parent cwd inside sub
  const afterSubshell = '(cd minecraft-rs && cat ../cb.log) && cat ../outside.log';
  const hit4 = trackAndCheckCommandPaths(afterSubshell, WORKSPACE);
  assert.ok(hit4);
  assert.equal(hit4.id, 'path-outside-workspace');

  // External env vars still caught
  const envOut = 'cd minecraft-rs && ls $HOME/Documents';
  const hit5 = trackAndCheckCommandPaths(envOut, WORKSPACE);
  assert.ok(hit5);
  assert.equal(hit5.id, 'path-outside-env-var');
});

test('still catches sensitive workspace files after cd + ..', () => {
  const hitEnv = trackAndCheckCommandPaths('cd minecraft-rs && type ..\\.env', WORKSPACE);
  assert.ok(hitEnv);
  assert.equal(hitEnv.id, 'path-sensitive-file');

  const hitGitCfg = trackAndCheckCommandPaths('cd minecraft-rs && cat ../.git/config', WORKSPACE);
  assert.ok(hitGitCfg);
  assert.equal(hitGitCfg.id, 'path-sensitive-file');
});
