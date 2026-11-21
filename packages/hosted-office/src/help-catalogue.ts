export type HelpLayout = 'phone' | 'tablet' | 'desktop';

// Bundled media is served from /office-assets/help/ and is versioned with the guides.
export interface HelpStepLayout {
  readonly screen: string;
  readonly instruction: string;
  readonly screenshot?: { readonly src: string; readonly alt: string };
}

export interface HelpStep {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly layouts: Readonly<Record<HelpLayout, HelpStepLayout>>;
}

export interface HelpGuide {
  readonly id: string;
  readonly title: string;
  readonly listTitle?: string;
  readonly summary: string;
  readonly keywords: readonly string[];
  readonly sections: readonly string[];
  readonly requiresEstate?: boolean;
  readonly requirement?: string;
  readonly destination?: {
    readonly section: 'properties' | 'agency-brand' | 'settings';
    readonly hash: string;
  };
  readonly videoTitle: string;
  readonly video?: { readonly src: string; readonly captionsSrc: string; readonly posterSrc?: string };
  readonly steps: readonly HelpStep[];
}

const layout = (
  screen: string,
  desktop: string,
  tablet = desktop,
  phone = tablet,
): Readonly<Record<HelpLayout, HelpStepLayout>> => ({
  phone: { screen, instruction: phone },
  tablet: { screen, instruction: tablet },
  desktop: { screen, instruction: desktop },
});

export const helpGuides: readonly HelpGuide[] = [
  {
    id: 'prepare-approve-marketing-pack',
    title: 'Prepare and approve a brochure',
    summary: 'Generate a brochure as part of a property marketing pack, then review and approve that version.',
    keywords: ['brochure', 'campaign', 'marketing', 'pack', 'approve', 'approval', 'generate', 'preview', 'property details', 'facts'],
    sections: ['properties'],
    requiresEstate: true,
    requirement: 'The Estate Agents plugin must be enabled. An active brand and confirmed property details are required before generation.',
    destination: { section: 'properties', hash: '#properties' },
    videoTitle: 'Preparing and approving a property marketing pack',
    steps: [
      {
        id: 'open-marketing',
        title: 'Open the property marketing workspace',
        body: 'Start from the property. The Marketing tab contains its source files, fact review and campaign.',
        layouts: layout(
          'Property · Marketing',
          'Open Properties from the sidebar, choose the property, then select Marketing.',
          'Open Properties, choose the property, then select Marketing in the property navigation.',
          'Tap Properties, open the property, then choose Marketing from its navigation.',
        ),
      },
      {
        id: 'confirm-facts',
        title: 'Confirm the property details',
        body: 'Review every supplied value and resolve any source conflicts. Select Reviewed for the values you have checked, then save the confirmed set.',
        layouts: layout(
          'Marketing · Fact review',
          'Select Fact review, check the fields and choose Confirm reviewed facts.',
          'Open Fact review, check the fields and choose Confirm reviewed facts.',
          'Swipe or scroll to Fact review, check each field and tap Confirm reviewed facts.',
        ),
      },
      {
        id: 'check-brand',
        title: 'Check the active agency brand',
        body: 'A brand specification must be active before DSH can generate the pack. Only an agency owner or administrator can activate one.',
        layouts: layout(
          'Agency brand',
          'From Campaign, choose Review agency brand. An owner or administrator can review the draft and choose Activate specification.',
          'In Campaign, choose Review agency brand and check for Active brand.',
          'In Campaign, tap Review agency brand and look for Active brand.',
        ),
      },
      {
        id: 'generate-campaign',
        title: 'Generate the campaign pack',
        body: 'Choose the property files to include in Campaign sources. DSH adds the active brand files and generates draft previews, including the brochure.',
        layouts: layout(
          'Marketing · Campaign',
          'Open Campaign, check Campaign sources, then choose Generate campaign pack.',
          'Open Campaign, choose the sources, then select Generate campaign pack.',
          'Tap Campaign, choose the sources, then tap Generate campaign pack.',
        ),
      },
      {
        id: 'review-approve',
        title: 'Review and approve the version',
        body: 'Review the copy, photos and previews, then save any changes. If approval is blocked, wait for generation to finish, check Generation checks for blocking issues, and regenerate if the version is out of date.',
        layouts: layout(
          'Marketing · Campaign',
          'Open Campaign, review the previews and choose Approve marketing pack.',
          'Open Campaign, review the previews and choose Approve marketing pack.',
          'Open Campaign, review each preview, then tap Approve marketing pack.',
        ),
      },
    ],
  },
  {
    id: 'start-property-valuation',
    title: 'Start a valuation from a property',
    listTitle: 'Start a property valuation',
    summary: 'Open the CRM property and prepare a private valuation conversation with its current authorised facts.',
    keywords: ['valuation', 'valuer', 'report', 'appraisal', 'property valuation', 'start valuation'],
    sections: ['properties'],
    requiresEstate: true,
    requirement: 'The property must be available from CRM. The valuer remains responsible for the evidence, methodology, assumptions and final conclusion.',
    destination: { section: 'properties', hash: '#properties' },
    videoTitle: 'Starting a valuation from a CRM property',
    steps: [
      {
        id: 'open-property',
        title: 'Open the property',
        body: 'Find the property by its address, Eircode or reference and open its overview. Check that it is the intended instruction before continuing.',
        layouts: layout(
          'Properties · Property overview',
          'Open Properties from the sidebar, search for the property and open it.',
          'Open Properties, search for the property and open it.',
          'Tap Properties, search for the property and open it.',
        ),
      },
      {
        id: 'start-valuation',
        title: 'Choose Start valuation',
        body: 'DSH prepares the property-valuation command in the private property conversation. Review the prepared draft before sending it.',
        layouts: layout(
          'Property · Start valuation',
          'Expand All property work or the selected instruction, then choose Start valuation. Review and send the prepared draft.',
          'Expand All property work or the instruction and choose Start valuation. Review and send the prepared draft.',
          'Expand All property work or the instruction, then tap Start valuation. Review and send the prepared draft.',
        ),
      },
      {
        id: 'answer-intake',
        title: 'Complete the valuation intake',
        body: 'Resolve the material facts and scope questions. Attach the instruction, inspection evidence and any existing report that should be considered.',
        layouts: layout(
          'Private valuation conversation',
          'Answer the questions in chat and attach the relevant evidence with the composer attachment control.',
          'Answer the questions in chat and use the attachment control for evidence.',
          'Answer the questions in chat and tap the attachment control to add evidence.',
        ),
      },
    ],
  },
  {
    id: 'set-up-agency-brand',
    title: 'Set up the agency brand',
    summary: 'Add representative source material, review the proposed specification and activate an approved version.',
    keywords: ['agency brand', 'brand', 'logo', 'font', 'guideline', 'brochure examples', 'specification', 'activate'],
    sections: ['agency-brand'],
    requiresEstate: true,
    requirement: 'An agency owner or administrator must activate a specification. Source files should be material the agency is authorised to use.',
    destination: { section: 'agency-brand', hash: '#agency-brand' },
    videoTitle: 'Setting up an agency brand',
    steps: [
      {
        id: 'add-sources',
        title: 'Add representative brand files',
        body: 'Choose the file type and upload the logo, fonts, guidelines and representative brochures. Select the files to include and choose Analyse selected assets to generate a draft specification.',
        layouts: layout(
          'Agency brand · Brand sources',
          'In Account settings, select Agency, then Open agency brand. In Brand sources, choose Add brand files.',
          'In Account settings, choose Agency and Open agency brand, then choose Add brand files.',
          'Tap More, then Account settings. Select Agency, tap Open agency brand, then Add brand files.',
        ),
      },
      {
        id: 'review-specification',
        title: 'Review the proposed specification',
        body: 'Check the proposed colours, typography, spacing and logo rules against the uploaded evidence. Save any corrections before activation.',
        layouts: layout(
          'Agency brand · Specification review',
          'Select the newest draft in Specification history and review its rules and rendered samples.',
          'Select the newest draft and review its rules and samples.',
          'Open the newest draft, then review its rules and samples section by section.',
        ),
      },
      {
        id: 'activate-specification',
        title: 'Activate the specification',
        body: 'Activation makes the version available to new campaign packs. Existing generated versions remain unchanged.',
        layouts: layout(
          'Agency brand · Activate',
          'Choose Activate specification and confirm after completing the review.',
          'Choose Activate specification and confirm.',
          'Tap Activate specification, read the confirmation and confirm.',
        ),
      },
    ],
  },
  {
    id: 'connect-work-email',
    title: 'Connect work email',
    summary: 'Choose Google Workspace or Microsoft 365, request the capabilities you need and complete the provider sign-in.',
    keywords: ['email', 'gmail', 'outlook', 'google workspace', 'microsoft 365', 'connect', 'connection', 'calendar', 'drive', 'onedrive'],
    sections: ['settings', 'email'],
    requirement: 'The organisation administrator must have enabled the provider. DSH only requests the capabilities selected in the consent dialog.',
    destination: { section: 'settings', hash: '#settings/connections' },
    videoTitle: 'Connecting a work account',
    steps: [
      {
        id: 'open-connections',
        title: 'Open Connections',
        body: 'Open Account settings and select Connections. The provider card shows whether sign-in is available, connected or needs attention.',
        layouts: layout(
          'Account settings · Connections',
          'Open Account settings from the sidebar footer, then select Connections.',
          'Open Account settings and select Connections.',
          'Open More, choose Account settings, then select Connections.',
        ),
      },
      {
        id: 'choose-access',
        title: 'Choose the access to request',
        body: 'Choose Connect for the provider and select only the capabilities needed for your work. Previously granted access remains connected.',
        layouts: layout(
          'Connections · Access',
          'Choose Connect, select the required access and choose Continue to sign in.',
          'Choose Connect, select the access and continue to sign in.',
          'Tap Connect, select the access and tap Continue to sign in.',
        ),
      },
      {
        id: 'complete-sign-in',
        title: 'Complete provider sign-in',
        body: 'Review the provider consent screen, sign in with the intended work account and return to DSH. The connection card will show Connected when complete.',
        layouts: layout(
          'Provider sign-in',
          'Complete the provider window, then return to Connections and check for Connected.',
          'Complete the provider window and return to Connections.',
          'Complete sign-in in the provider window, then return to DSH and check the connection status.',
        ),
      },
    ],
  },
] as const;

export function getHelpGuide(id: string): HelpGuide | undefined {
  return helpGuides.find(guide => guide.id === id);
}

function searchableText(guide: HelpGuide): string {
  return [guide.title, guide.summary, ...guide.keywords, ...guide.sections, ...guide.steps.flatMap(step => [step.title, step.body])]
    .join(' ').toLocaleLowerCase('en-GB');
}

const searchStopWords = new Set(['a', 'an', 'and', 'can', 'cant', 'do', 'for', 'help', 'how', 'i', 'in', 'is', 'me', 'my', 'on', 't', 'the', 'to', 'with', 'why', 'you']);

export function searchHelpGuides(query: string, guides: readonly HelpGuide[] = helpGuides): readonly HelpGuide[] {
  if (!query.trim()) return guides;
  const words = query.toLocaleLowerCase('en-GB').match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = Array.from(new Set(words.filter(word => !searchStopWords.has(word))));
  return guides
    .map((guide, index) => {
      const text = searchableText(guide);
      const title = guide.title.toLocaleLowerCase('en-GB');
      const score = terms.reduce((total, term) => total + (title.includes(term) ? 3 : text.includes(term) ? 1 : 0), 0);
      return { guide, index, score };
    })
    .filter(result => result.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(result => result.guide);
}

export interface HelpResult {
  readonly guideIds: readonly string[];
  readonly stepId?: string;
  readonly layout?: HelpLayout;
}

const layouts = new Set<HelpLayout>(['phone', 'tablet', 'desktop']);

export function parseHelpResult(value: unknown): HelpResult | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.guideIds) || record.guideIds.some(id => typeof id !== 'string')) return undefined;
  const guideIds = record.guideIds.filter((id): id is string => typeof id === 'string' && getHelpGuide(id) !== undefined);
  if (!guideIds.length && record.guideIds.length) return undefined;
  const stepId = typeof record.stepId === 'string' ? record.stepId : undefined;
  const layout = typeof record.layout === 'string' && layouts.has(record.layout as HelpLayout) ? record.layout as HelpLayout : undefined;
  return { guideIds, ...(stepId ? { stepId } : {}), ...(layout ? { layout } : {}) };
}
