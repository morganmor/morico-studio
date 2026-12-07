import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEMP_HOME = mkdtempSync(path.join(tmpdir(), 'moriko-config-stop-'));
process.env.MORIKO_HOME = TEMP_HOME;

test.after(() => {
  rmSync(TEMP_HOME, { recursive: true, force: true });
});

test('abortConversationStreams stops both preflight controllers and live streams for a conversation', async () => {
  const reg = await import('../server/streamRegistry.js');
  reg._resetForTests();

  const preflight = new AbortController();
  reg.registerPendingConversationAbort('conv-stop-1', preflight);

  let streamAborted = false;
  let stopHookCalled = false;
  reg.createStream(
    'stream-stop-1',
    {
      abortUpstream: () => {
        streamAborted = true;
      },
      onEnded: () => {},
      onStop: () => {
        stopHookCalled = true;
      },
    },
    { conversationId: 'conv-stop-1' },
  );

  const otherPreflight = new AbortController();
  reg.registerPendingConversationAbort('conv-other', otherPreflight);

  const aborted = reg.abortConversationStreams('conv-stop-1');
  assert.equal(aborted, true);
  assert.equal(preflight.signal.aborted, true);
  assert.equal(streamAborted, true);
  assert.equal(stopHookCalled, true);
  assert.equal(otherPreflight.signal.aborted, false);

  reg.unregisterPendingConversationAbort('conv-stop-1', preflight);
  reg.unregisterPendingConversationAbort('conv-other', otherPreflight);
  assert.equal(reg.abortConversationStreams('conv-stop-1'), false);
});

test('patchConversationConfig persists trust + updatedAt monotonically and coalesced async flush writes all bursts', async () => {
  const storeMod = await import('../server/conversationStore.js');

  const initialTime = 10_000;
  const created = storeMod.patchConversationConfig('conv-cfg-burst', {
    initialConversation: {
      id: 'conv-cfg-burst',
      title: 'Config burst',
      createdAt: initialTime,
      updatedAt: initialTime,
      rev: 1,
      providerId: 'openai',
      model: 'gpt-test',
      settings: { systemInstruction: '' },
      turns: [{ id: 'u1', role: 'user', content: 'hello', createdAt: initialTime }],
    },
  });
  assert.ok(created);

  let latestRev = created.rev as number;
  let latestUpdatedAt = created.updatedAt as number;
  for (let i = 1; i <= 15; i += 1) {
    const patched = storeMod.patchConversationConfig('conv-cfg-burst', {
      settings: { systemInstruction: `System text step ${i}` },
      ...(i === 15
        ? {
            hasTrust: true,
            trust: { level: 4, outputFrozen: true, continueCount: 2 },
          }
        : {}),
    });
    assert.ok(patched);
    assert.ok((patched.rev as number) > latestRev);
    assert.ok((patched.updatedAt as number) > latestUpdatedAt);
    latestRev = patched.rev as number;
    latestUpdatedAt = patched.updatedAt as number;
  }

  await storeMod.flushConversationWrites();
  const pathsMod = await import('../server/paths.js');
  const folderMap = JSON.parse(
    readFileSync(pathsMod.conversationManifestFile, 'utf8'),
  ) as { folders: Record<string, string> };
  const folder = folderMap.folders['conv-cfg-burst'];
  assert.ok(folder);
  const diskDataFile = path.join(pathsMod.conversationDir, folder, 'chat-data.json');
  const diskHeaderFile = path.join(pathsMod.conversationDir, folder, 'chat-header.json');
  assert.ok(existsSync(diskDataFile));
  assert.ok(existsSync(diskHeaderFile));
  const disk = JSON.parse(readFileSync(diskHeaderFile, 'utf8')) as {
    rev: number;
    updatedAt: number;
    settings: { systemInstruction: string };
    trust: { level: number; outputFrozen: boolean; continueCount: number };
  };
  assert.equal(disk.rev, latestRev);
  assert.equal(disk.updatedAt, latestUpdatedAt);
  assert.equal(disk.settings.systemInstruction, 'System text step 15');
  assert.deepEqual(disk.trust, { level: 4, outputFrozen: true, continueCount: 2 });
});

test('lowering enforcement.level overrides legacy lockdown.active in computeServerLiveContext', async () => {
  const { computeServerLiveContext } = await import('../server/contextCalculator.js');

  const locked = await computeServerLiveContext(
    {
      id: 'conv-enf-1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      settings: {
        systemInstruction: 'Custom system instruction',
        agentMode: true,
        enforcement: { level: 4, mode: 'manual', message: 'locked' },
        lockdown: { active: true, message: 'locked' },
      },
      turns: [],
    },
    { contextLimitOverride: 128_000 },
  );

  const unlocked = await computeServerLiveContext(
    {
      id: 'conv-enf-1',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      settings: {
        systemInstruction: 'Custom system instruction',
        agentMode: true,
        enforcement: { level: 0, mode: 'manual', message: '' },
        lockdown: { active: true, message: 'stale legacy flag' },
      },
      turns: [],
    },
    { contextLimitOverride: 128_000 },
  );

  // At L0 (even if stale lockdown.active remained true), agent tools are active again.
  assert.ok(unlocked.buckets.toolsTokens >= locked.buckets.toolsTokens);
  assert.ok(unlocked.buckets.toolsTokens > 0);
});
