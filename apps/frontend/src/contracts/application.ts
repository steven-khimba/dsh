import type { AuthenticatedOfficeProfile } from './account.js';
import type { OfficeClient } from '../adapters/office-client.js';

export interface WorkspaceLaunch {
  readonly sessionId?: string;
  readonly intent?: 'new' | 'schedule' | 'properties' | 'email' | 'property' | 'valuation' | 'account';
  readonly prompt?: string;
  readonly propertyId?: string;
  readonly instructionId?: string;
  readonly valuationId?: string;
  readonly section?: 'today' | 'todo' | 'work' | 'properties' | 'people' | 'email' | 'scheduled' | 'settings' | 'agency-brand' | 'calendar' | 'website';
  readonly destination?: string;
}

/** Application composition contract, independent of the account or workspace shell. */
export interface FeatureProps {
  readonly client: OfficeClient;
  readonly profile: AuthenticatedOfficeProfile;
  /** Exact private workspace owner supplied by the embedding shell. */
  readonly workspaceId?: string;
  readonly hash: string;
  readonly onNavigate: (hash: string) => void;
  readonly onLaunch: (input: WorkspaceLaunch) => Promise<void>;
  readonly onProfileChange: () => Promise<void>;
  readonly onLinkChat: (context: { readonly propertyId: string; readonly instructionId?: string }) => Promise<void>;
  readonly onAddTodo?: (input: { readonly title: string; readonly source: { readonly type: 'property' | 'person' | 'email' | 'calendar' | 'file' | 'message' | 'marketing' | 'enquiry' | 'crm_task'; readonly id: string; readonly parentId?: string } }) => void;
  readonly onOpenTodoEmail?: (id: string, parentId: string) => void;
  readonly onOpenTodoMessage?: (sequence: number, sessionId: string, signal?: AbortSignal) => Promise<void>;
}
