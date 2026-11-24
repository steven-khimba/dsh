import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The container preparation patch is a native JavaScript module.
import { patchOfficeComposer } from '../runtime/patch-office-composer.mjs';

const triggerSource = new URL('../node_modules/@deepseek-ai/dsh-client-ui-input-trigger/lib/client.js', import.meta.url);
const conversationSource = new URL('../node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js', import.meta.url);

describe('native Office composer patch', () => {
  it('allows both Office slash sources, adds direct attachments and exposes the gated voice slot', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-office-composer-'));
    const triggerPath = join(directory, 'input-trigger.js');
    const conversationPath = join(directory, 'conversation.js');
    await Promise.all([cp(triggerSource, triggerPath), cp(conversationSource, conversationPath)]);

    try {
      await patchOfficeComposer(triggerPath, conversationPath);
      const firstTrigger = await readFile(triggerPath, 'utf8');
      const firstConversation = await readFile(conversationPath, 'utf8');

      expect(firstTrigger).toContain('if(src.trigger===`/`&&src.name!==`property-valuation`&&src.name!==`help`)return()=>{};');
      expect(firstTrigger).toContain('live.sources.push(src)');
      expect(firstConversation).not.toContain('if(trimmed.startsWith(`/`)){this.phase=`adjudicating`');
      expect(firstConversation).not.toContain('{id:`fixed.slash`');
      expect(firstConversation).toContain('const plainMessageDraft=!empty&&input?.phase===`plain`;');
      expect(firstConversation).toContain('onClick:()=>fileInputRef.current?.click()');
      expect(firstConversation).not.toContain('onClick:onToggleCommandMenu');
      expect(firstConversation).toContain('"conversation.input.voice":{kind:`single`,scope:`session`}');
      expect(firstConversation).toContain('renderSlot(`conversation.input.activity`,{locked,onActiveChange:setActivity,composerSessionId:sessionId})');
      expect(firstConversation).toContain('renderSlot(`conversation.input.voice`,{disabled:!canAcceptDrop||subagent!==null,onAttach:intakeFiles,composerSessionId:sessionId})');
      expect(firstConversation).toContain('commandUi');
      expect(firstConversation.match(/"input\.commands":/gu)).toHaveLength(8);
      expect(firstConversation).toContain('"input.commands":`Attach files`');
      expect(firstConversation).not.toContain('/ commands, @ files or sessions');

      await patchOfficeComposer(triggerPath, conversationPath);
      expect(await readFile(triggerPath, 'utf8')).toBe(firstTrigger);
      expect(await readFile(conversationPath, 'utf8')).toBe(firstConversation);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('fails closed when an installed bundle carries a partial patch marker', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-office-composer-partial-'));
    const triggerPath = join(directory, 'input-trigger.js');
    const conversationPath = join(directory, 'conversation.js');
    await Promise.all([cp(triggerSource, triggerPath), cp(conversationSource, conversationPath)]);

    try {
      const triggerBefore = await readFile(triggerPath, 'utf8');
      const conversation = await readFile(conversationPath, 'utf8');
      const partial = conversation.includes('DSH_OFFICE_COMPOSER_VOICE_V1')
        ? conversation.replace('"conversation.input.voice":{kind:`single`,scope:`session`},', '')
        : conversation.replace('const InputBar=', 'const DSH_OFFICE_COMPOSER_VOICE_V1=true;const InputBar=');
      await writeFile(
        conversationPath,
        partial,
      );
      await expect(patchOfficeComposer(triggerPath, conversationPath)).rejects.toThrow('conversation patch is incomplete');
      expect(await readFile(triggerPath, 'utf8')).toBe(triggerBefore);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
