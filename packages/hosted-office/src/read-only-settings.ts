import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';

export interface ReadOnlySettingsSnapshot {
  writable: false;
  hasDocument: false;
  namespaces: [];
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    settingsController: ReadOnlySettingsController;
  }
}

/**
 * Supplies the browser settings foundation with its required read channel.
 * No mutation, document-opening, or credential methods are registered.
 */
export class ReadOnlySettingsController extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'settingsController', { namespace: 'settings' });
  }

  @Remote
  describe(): ReadOnlySettingsSnapshot {
    return { writable: false, hasDocument: false, namespaces: [] };
  }
}
