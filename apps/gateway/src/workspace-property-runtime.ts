import {
  createPropertyConversationThroughRuntime, type NativePropertyConversationInput,
} from './native-property-conversation.js';
import { verifyPropertyWorkContext } from './property-work-context.js';
import { WorkspaceLiveActivityRuntime } from './workspace-live-activity-runtime.js';

export abstract class WorkspacePropertyRuntime extends WorkspaceLiveActivityRuntime {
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
}
