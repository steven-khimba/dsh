import { Service, type Context } from '@deepseek-ai/cordis';
import { installEmailApplication, type Config as EmailConfig } from 'dsh-email';
import { createEstateDemoFetch, estateDemoTransport } from '../../../runtime/email-demo-transport.mjs';

const READ_ONLY_MESSAGE = 'The hosted estate email demo is read-only.';

/** A service isolated to dsh-email; the rest of the hosted profile has no settings writer. */
export class HostedEmailSettings extends Service {
  readonly writable = false;

  constructor(ctx: Context) { super(ctx, 'settings'); }

  describe(): [] { return []; }
  update(): never { throw new Error(READ_ONLY_MESSAGE); }
  replace(): never { throw new Error(READ_ONLY_MESSAGE); }
}

export const hostedEmailConfig: EmailConfig = {
  accounts: {
    'Estate agency demo': {
      provider: 'agentmail',
      user: estateDemoTransport.user,
      password: estateDemoTransport.token,
      inboxFolder: 'INBOX',
    },
  },
  defaultAccount: 'Estate agency demo',
  markReadOnOpen: false,
  sendApproval: true,
  allowTrustedReply: false,
};

/** Install the stock dsh-email application with one fixed, fictional account. */
export async function installHostedEmail(ctx: Context): Promise<void> {
  const emailContext = ctx.isolate('settings');
  await emailContext.plugin(HostedEmailSettings);
  await emailContext.inject(['settings', 'tools'], scoped => {
    installEmailApplication(scoped, hostedEmailConfig, {
      fetch: createEstateDemoFetch(globalThis.fetch.bind(globalThis), process.env.OFFICE_GATEWAY ?? 'http://office.internal'),
    });
  });
}
