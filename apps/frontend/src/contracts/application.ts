import type { AuthenticatedOfficeProfile } from './account.js';
import type { OfficeClient } from '../adapters/office-client.js';

export interface WorkspaceLaunch {
  readonly sessionId?: string;
  readonly intent?: 'new' | 'schedule' | 'properties' | 'email' | 'property';
  readonly prompt?: string;
  readonly propertyId?: string;
  readonly instructionId?: string;
}

/** Application composition contract, independent of the account or workspace shell. */
export interface FeatureProps {
  readonly client: OfficeClient;
  readonly profile: AuthenticatedOfficeProfile;
  readonly hash: string;
  readonly onNavigate: (hash: string) => void;
  readonly onLaunch: (input: WorkspaceLaunch) => Promise<void>;
  readonly onProfileChange: () => Promise<void>;
  readonly onLinkChat: (context: { readonly propertyId: string; readonly instructionId?: string }) => Promise<void>;
}
