import {
  createPropertyConversationThroughRuntime, type NativePropertyConversationInput,
} from './native-property-conversation.js';
import { verifyPropertyWorkContext } from './property-work-context.js';
import { z } from 'zod';
import type { PropertySessionBinding, PropertySessionBindingInput } from './workspace-store.js';
import { WorkspaceSigningRuntime } from './workspace-signing-runtime.js';

export interface ValuationConfirmationRecord {
  receiptId: string; conversationId: string; userId: string;
  payloadDigest: string; summary: string; createdAt: number; expiresAt: number;
}

import { now } from './security.js';

export abstract class WorkspacePropertyRuntime extends WorkspaceSigningRuntime {
  /** Record a valuer's final-report confirmation receipt (90-day retention). */
  async recordValuationConfirmation(record: ValuationConfirmationRecord): Promise<void> {
    await this.record();
    await this.ctx.storage.put(`valuation-confirmation:${record.receiptId}`, record);
  }

  async valuationConfirmation(receiptId: string): Promise<ValuationConfirmationRecord | null> {
    await this.record();
    const record = await this.ctx.storage.get<ValuationConfirmationRecord>(`valuation-confirmation:${receiptId}`);
    if (!record) return null;
    if (record.expiresAt <= now()) {
      await this.ctx.storage.delete(`valuation-confirmation:${receiptId}`);
      return null;
    }
    return record;
  }

  async createNativePropertyConversation(
    input: NativePropertyConversationInput, sessionHash: string, accessHash: string, prepared: boolean,
  ): Promise<Response> {
    return createPropertyConversationThroughRuntime(
      this, this.store, input, prepared,
      async () => {
        const workspace = await this.record();
        const verified = await verifyPropertyWorkContext(this.env, {
          userId: workspace.user_id, organisationId: workspace.organisation_id,
        }, { propertyId: input.propertyId });
        return verified.propertyRevision === input.expectedPropertyRevision;
      },
      ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash),
    );
  }
  async hasSession(sessionId: string): Promise<boolean> {
    try { await this.record(); } catch { return false; }
    return this.store.session(sessionId) !== null;
  }
  async valuationDraftSession(valuationId: string, subjectKey: string): Promise<string | null> {
    await this.record();
    const key = `valuation-draft:${z.uuid().parse(valuationId)}`;
    const draft = await this.ctx.storage.get<{ sessionId: string; subjectKey: string }>(key);
    return draft?.subjectKey === subjectKey && await this.hasSession(draft.sessionId) ? draft.sessionId : null;
  }
  async canStartValuationEnquiry(sessionId: string): Promise<boolean> {
    await this.record();
    return await this.hasSession(sessionId) && (Boolean(await this.ctx.storage.get(`valuation-draft-session:${sessionId}`))
      || this.store.hasValuationCommand(sessionId));
  }
  async startValuationEnquiryHandoff(sessionId: string): Promise<string | null> {
    if (!await this.canStartValuationEnquiry(sessionId)) return null;
    const token = crypto.randomUUID();
    return this.ctx.storage.transaction(async tx => {
      if (this.deleting || !await this.hasSession(sessionId)) return null;
      const key = 'valuation-enquiry-handoffs';
      const current = await tx.get<Array<{ token: string; sessionId: string; expiresAt: number }>>(key) ?? [];
      const timestamp = Date.now();
      const pending = current.filter(value => value.expiresAt > timestamp).slice(-7);
      await tx.put(key, [...pending, { token, sessionId, expiresAt: timestamp + 10 * 60 * 1000 }]);
      return token;
    });
  }
  async valuationEnquiryHandoff(token: string): Promise<{ valuationId: string | null; propertyId: string | null } | null> {
    await this.record();
    const handoffs = await this.ctx.storage.get<Array<{ token: string; sessionId: string; expiresAt: number }>>('valuation-enquiry-handoffs');
    const handoff = handoffs?.find(value => value.token === token && value.expiresAt > Date.now());
    if (!handoff || !await this.hasSession(handoff.sessionId)) return null;
    return {
      valuationId: await this.ctx.storage.get<string>(`valuation-draft-session:${handoff.sessionId}`) ?? null,
      propertyId: this.store.sessionBinding(handoff.sessionId)?.propertyId ?? null,
    };
  }
  async bindValuationDraftSession(valuationId: string, subjectKey: string, sessionId: string,
    property?: PropertySessionBindingInput): Promise<string | null> {
    await this.record();
    const key = `valuation-draft:${z.uuid().parse(valuationId)}`;
    const reverseKey = `valuation-draft-session:${sessionId}`;
    if (this.bindingSessions.has(sessionId)) return null;
    this.bindingSessions.add(sessionId);
    try {
      return await this.ctx.storage.transaction(async tx => {
        if (this.deleting) return null;
        const previous = await tx.get<{ sessionId: string; subjectKey: string }>(key);
        if (previous?.subjectKey === subjectKey && await this.hasSession(previous.sessionId)) return previous.sessionId;
        const active = await tx.get<{ sessionId: string }>('run');
        if (await tx.get(reverseKey) || this.store.sessionBinding(sessionId)
          || !this.store.isFreshValuationDraftSession(sessionId, active?.sessionId)) return null;
        if (property) this.store.bindPropertySession(property, active?.sessionId);
        await tx.put(key, { sessionId, subjectKey });
        await tx.put(reverseKey, valuationId);
        if (previous) await tx.delete(`valuation-draft-session:${previous.sessionId}`);
        return sessionId;
      });
    } finally {
      this.bindingSessions.delete(sessionId);
    }
  }
  async propertySessionContext(sessionId: string): Promise<PropertySessionBinding | null> {
    await this.record();
    return this.store.sessionBinding(sessionId);
  }
  async activePropertySessionContext(claimedSessionId: string): Promise<PropertySessionBinding | null> {
    await this.record();
    const sessionId = z.string().min(1).max(256).parse(claimedSessionId);
    return this.ctx.storage.transaction(async tx => {
      const active = await tx.get<{ sessionId: string }>('run');
      if (!active) throw new Error('There is no active workspace task');
      return this.store.activeSessionBinding(active.sessionId, sessionId);
    });
  }
  async listPropertySessions(propertyId: string, instructionId?: string) {
    await this.record();
    return this.store.listPropertySessions(propertyId, instructionId);
  }
  async bindPropertySession(input: PropertySessionBindingInput): Promise<PropertySessionBinding> {
    await this.record();
    const sessionId = z.string().min(1).max(256).parse(input?.sessionId);
    if (this.bindingSessions.has(sessionId)) throw new Error('This conversation is already being linked');
    this.bindingSessions.add(sessionId);
    try {
      return await this.ctx.storage.transaction(async tx => {
        const active = await tx.get<{ sessionId: string }>('run');
        return this.store.bindPropertySession(input, active?.sessionId);
      });
    } finally {
      this.bindingSessions.delete(sessionId);
    }
  }

}
