import type { HelpGuide, HelpLayout, HelpResult } from '../help-catalogue.js';
import { getHelpGuide, helpGuides, searchHelpGuides } from '../help-catalogue.js';
import type { ReactModule } from './index.js';

export type HelpDestination = NonNullable<HelpGuide['destination']>;
export interface HelpCardProps {
  readonly result: HelpResult;
  readonly canUseEstate: boolean;
  onOpenGuide(guideId: string): void;
  guideHref?(guideId: string): string;
  onNavigate?(destination: HelpDestination): Promise<void>;
}
export interface HelpPanelProps {
  readonly open: boolean;
  readonly initialGuideId?: string;
  readonly section?: string;
  readonly canUseEstate: boolean;
  onClose(): void;
  onNavigate?(destination: HelpDestination): Promise<void>;
}

type HelpSelectionProps = {
  readonly guide: HelpGuide;
  readonly available: boolean;
  readonly initialStepId?: string;
  readonly fixedLayout?: HelpLayout;
  readonly compact?: boolean;
  readonly onOpenGuide?: (guideId: string) => void;
  readonly guideHref?: (guideId: string) => string;
  readonly onNavigate?: (destination: HelpDestination) => Promise<void>;
};
type ChangeEvent = { readonly currentTarget: { readonly value: string } };
type ClickEvent = {
  readonly currentTarget: HTMLAnchorElement;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  preventDefault(): void;
};
type Focusable = { focus(options?: { preventScroll?: boolean }): void; readonly isConnected?: boolean };
const layouts: ReadonlyArray<{ readonly id: 'auto' | HelpLayout; readonly label: string }> = [
  { id: 'auto', label: 'Auto' }, { id: 'phone', label: 'Phone' }, { id: 'tablet', label: 'Tablet' }, { id: 'desktop', label: 'Desktop' },
];

function viewportLayout(): HelpLayout {
  if (typeof window === 'undefined') return 'desktop';
  if (window.innerWidth < 768) return 'phone';
  if (window.innerWidth < 1024) return 'tablet';
  return 'desktop';
}
function subscribeViewport(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('resize', listener);
  window.addEventListener('orientationchange', listener);
  return () => { window.removeEventListener('resize', listener); window.removeEventListener('orientationchange', listener); };
}
function guideAvailable(guide: HelpGuide, canUseEstate: boolean): boolean { return guide.requiresEstate !== true || canUseEstate; }
function orderedGuides(section: string | undefined, canUseEstate: boolean): readonly HelpGuide[] {
  const priority = (guide: HelpGuide) => Number(guideAvailable(guide, canUseEstate)) * 2 + Number(section !== undefined && guide.sections.includes(section));
  return helpGuides.toSorted((left, right) => priority(right) - priority(left));
}
function screenLabel(layout: HelpLayout): string { return layout === 'phone' ? 'Phone screen' : layout === 'tablet' ? 'Tablet screen' : 'Desktop screen'; }

export function createOfficeHelp(React: ReactModule) {
  const h = React.createElement;
  function useHelpLayout(): HelpLayout { return React.useSyncExternalStore(subscribeViewport, viewportLayout, () => 'desktop'); }

  function LayoutControl({ value, onChange }: { readonly value: 'auto' | HelpLayout; readonly onChange: (value: 'auto' | HelpLayout) => void }): unknown {
    return h('fieldset', { className: 'dsh-help-layout', 'data-help-layout-selector': '' },
      h('legend', null, 'Show instructions for'),
      ...layouts.map(layout => h('button', { key: layout.id, type: 'button', className: 'dsh-help-layout__option', 'aria-pressed': value === layout.id, onClick: () => { onChange(layout.id); } }, layout.label)),
    );
  }

  function PlaceholderScreen({ guide, layout, stepIndex }: { readonly guide: HelpGuide; readonly layout: HelpLayout; readonly stepIndex: number }): unknown {
    const step = guide.steps[stepIndex] ?? guide.steps[0];
    const [mediaFailed, setMediaFailed] = React.useState(false);
    React.useEffect(() => { setMediaFailed(false); }, [guide.id, layout, stepIndex]);
    if (!step) return null;
    const copy = step.layouts[layout];
    const screenshot = mediaFailed ? undefined : copy.screenshot;
    const showScreenshot = screenshot !== undefined;
    return h('div', { className: `dsh-help-screen dsh-help-screen--${layout}`, 'data-help-screen': layout, ...(showScreenshot ? {} : { role: 'img', 'aria-label': `${screenLabel(layout)} placeholder showing ${copy.screen}. The highlighted area is ${step.title}.` }) },
      screenshot ? h('img', { className: 'dsh-help-screen__image', src: screenshot.src, alt: screenshot.alt, onError: () => { setMediaFailed(true); } }) : h(React.Fragment, null,
      h('span', { className: 'dsh-help-screen__placeholder-label' }, 'Screenshot placeholder'),
      h('div', { className: 'dsh-help-screen__chrome', 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
      h('div', { className: 'dsh-help-screen__shell', 'aria-hidden': 'true' },
        h('div', { className: 'dsh-help-screen__rail' }, h('span', null, 'DSH'), h('i'), h('i'), h('i')),
        h('div', { className: 'dsh-help-screen__page' }, h('small', null, copy.screen), h('b', null, guide.title), h('div', { className: 'dsh-help-screen__lines' }, h('i'), h('i')), h('div', { className: 'dsh-help-screen__target' }, step.title)),
      )),
    );
  }

  function GuideSelection({ guide, available, initialStepId, fixedLayout, compact = false, onOpenGuide, guideHref, onNavigate }: HelpSelectionProps): unknown {
    const liveLayout = useHelpLayout();
    const [layoutChoice, setLayoutChoice] = React.useState<'auto' | HelpLayout>(fixedLayout ?? 'auto');
    const [stepIndex, setStepIndex] = React.useState(Math.max(0, guide.steps.findIndex(step => step.id === initialStepId)));
    const [navigationError, setNavigationError] = React.useState('');
    const [videoFailed, setVideoFailed] = React.useState(false);
    const step = guide.steps[stepIndex] ?? guide.steps[0];
    const shownLayout = layoutChoice === 'auto' ? liveLayout : layoutChoice;
    React.useEffect(() => { setStepIndex(Math.max(0, guide.steps.findIndex(candidate => candidate.id === initialStepId))); }, [guide.id, initialStepId]);
    React.useEffect(() => { setLayoutChoice(fixedLayout ?? 'auto'); }, [fixedLayout]);
    React.useEffect(() => { setNavigationError(''); }, [guide.id, stepIndex]);
    React.useEffect(() => { setVideoFailed(false); }, [guide.id]);
    if (!step) return null;
    const copy = step.layouts[shownLayout];
    const navigate = () => {
      if (!guide.destination || !onNavigate) return;
      setNavigationError('');
      onNavigate(guide.destination).catch(() => { setNavigationError('That screen could not be opened. Try again from the DSH navigation.'); });
    };
    const href = guideHref?.(guide.id) ?? `?help=${encodeURIComponent(guide.id)}`;
    const openGuide = (event: ClickEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !onOpenGuide) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      onOpenGuide(guide.id);
    };
    return h('article', { className: 'dsh-help-guide', 'data-help-guide': guide.id },
      h('header', { className: 'dsh-help-guide__header' },
        h('div', null, h('p', { className: 'dsh-help-eyebrow dsh-help-guide__eyebrow' }, 'DSH Help'), h('h2', null, guide.title), h('p', null, guide.summary)),
        guide.requirement ? h('p', { className: 'dsh-help-requirement' }, guide.requirement) : null),
      h(LayoutControl, { value: layoutChoice, onChange: setLayoutChoice }),
      h('nav', { className: 'dsh-help-flow', 'aria-label': `${guide.title} steps`, 'data-help-flow': '' },
        ...guide.steps.map((candidate, index) => h(React.Fragment, { key: candidate.id }, index ? h('span', { className: 'dsh-help-flow__line', 'aria-hidden': 'true' }) : null,
          h('button', { type: 'button', className: 'dsh-help-flow__step', 'aria-current': index === stepIndex ? 'step' : undefined, onClick: () => { setStepIndex(index); } }, h('span', { 'aria-hidden': 'true' }, String(index + 1)), candidate.title)))),
      h('div', { className: 'dsh-help-guide__workspace' },
        h(PlaceholderScreen, { guide, layout: shownLayout, stepIndex }),
        h('section', { className: 'dsh-help-step', 'aria-live': 'polite', 'data-help-step': step.id },
          h('p', { className: 'dsh-help-step__count' }, `Step ${String(stepIndex + 1)} of ${String(guide.steps.length)} · ${screenLabel(shownLayout)}`), h('h3', null, step.title), h('p', null, step.body), h('p', { className: 'dsh-help-step__instruction' }, copy.instruction),
          h('div', { className: 'dsh-help-step__actions' },
            stepIndex ? h('button', { type: 'button', onClick: () => { setStepIndex(stepIndex - 1); } }, 'Previous step') : null,
            stepIndex < guide.steps.length - 1 ? h('button', { type: 'button', onClick: () => { setStepIndex(stepIndex + 1); } }, 'Next step') : null,
            available && guide.destination && onNavigate ? h('button', { type: 'button', className: 'dsh-help-primary', onClick: navigate }, 'Open in DSH') : null),
          navigationError ? h('p', { className: 'dsh-help-error', role: 'alert' }, navigationError) : null)),
      h('section', { className: 'dsh-help-video', 'aria-label': guide.video && !videoFailed ? guide.videoTitle : `${guide.videoTitle}. Video coming soon.`, 'data-help-video-placeholder': guide.video && !videoFailed ? undefined : '' },
        guide.video && !videoFailed ? h('video', {
          className: 'dsh-help-video__media', controls: true, preload: 'metadata', src: guide.video.src, poster: guide.video.posterSrc,
          onError: () => { setVideoFailed(true); }, 'aria-label': guide.videoTitle,
        }, h('track', { kind: 'captions', src: guide.video.captionsSrc, srcLang: 'en', label: 'English', default: true })) : h('div', { className: 'dsh-help-video__frame', 'aria-hidden': 'true' }, h('span', null, 'Video coming soon')),
        h('div', null, h('p', { className: 'dsh-help-eyebrow' }, 'Help video'), h('h3', null, guide.videoTitle),
          guide.video && !videoFailed ? null : h('p', null, 'Use the written walkthrough below.'))),
      h('details', { className: 'dsh-help-steps-list' },
        h('summary', null, 'Read all steps'),
        h('ol', null, ...guide.steps.map(candidate => h('li', { key: candidate.id },
          h('strong', null, candidate.title),
          h('p', null, candidate.body),
          h('p', null, candidate.layouts[shownLayout].instruction),
        )))),
      compact ? h('a', { className: 'dsh-help-open', href, onClick: openGuide }, 'Open full guide') : null,
    );
  }

  function HelpCard({ result, canUseEstate, onOpenGuide, guideHref, onNavigate }: HelpCardProps): unknown {
    const resultGuides = result.guideIds.map(getHelpGuide).filter((guide): guide is HelpGuide => guide !== undefined);
    const [guideId, setGuideId] = React.useState(resultGuides[0]?.id ?? '');
    React.useEffect(() => { setGuideId(resultGuides[0]?.id ?? ''); }, [result.guideIds.join('|')]);
    const guide = resultGuides.find(candidate => candidate.id === guideId) ?? resultGuides[0];
    if (!guide) return h('div', { className: 'dsh-help-empty', 'data-help-empty': '', role: 'status' }, 'I could not find a guide for that yet. Open DSH Help to browse the available guides.');
    return h('div', { className: 'dsh-help-card', 'data-help-card': '' },
      resultGuides.length > 1 ? h('label', { className: 'dsh-help-card__guide' }, h('span', null, 'Guide'), h('select', { value: guide.id, onChange: (event: ChangeEvent) => { setGuideId(event.currentTarget.value); } }, ...resultGuides.map(candidate => h('option', { key: candidate.id, value: candidate.id }, candidate.title)))) : null,
      h(GuideSelection, { guide, available: guideAvailable(guide, canUseEstate), initialStepId: result.stepId, fixedLayout: result.layout, compact: true, onOpenGuide, guideHref, onNavigate }));
  }

  function HelpPanel({ open, initialGuideId, section, canUseEstate, onClose, onNavigate }: HelpPanelProps): unknown {
    const dialog = React.useRef<HTMLDialogElement | null>(null);
    const returnFocus = React.useRef<Focusable | null>(null);
    const allGuides = React.useMemo(() => orderedGuides(section, canUseEstate), [section, canUseEstate]);
    const [query, setQuery] = React.useState('');
    const [guideId, setGuideId] = React.useState(initialGuideId ?? allGuides[0]?.id ?? '');
    const matches = React.useMemo(() => searchHelpGuides(query, allGuides), [query, allGuides]);
    const guide = matches.find(candidate => candidate.id === guideId) ?? matches[0];
    React.useEffect(() => {
      const node = dialog.current;
      if (!node) return;
      if (open && !node.open) { returnFocus.current = document.activeElement as Focusable | null; node.showModal(); }
      else if (!open && node.open) node.close();
    }, [open]);
    React.useEffect(() => {
      if (!open) return;
      setQuery('');
      setGuideId(initialGuideId ?? allGuides[0]?.id ?? '');
    }, [open, initialGuideId, allGuides]);
    const close = () => { onClose(); const focus = returnFocus.current; window.setTimeout(() => { if (focus?.isConnected !== false) focus?.focus({ preventScroll: true }); }, 0); };
    return h('dialog', { ref: dialog, className: 'dsh-help-panel', 'data-help-panel': '', 'aria-labelledby': 'dsh-help-title', onCancel: (event: { preventDefault(): void }) => { event.preventDefault(); close(); }, onClose: () => { if (open) close(); } },
      h('header', { className: 'dsh-help-panel__header' }, h('h1', { id: 'dsh-help-title' }, 'DSH Help'), h('button', { type: 'button', className: 'dsh-help-close', onClick: close, 'aria-label': 'Close Help' }, 'Close')),
      h('div', { className: 'dsh-help-panel__body' },
        h('aside', { className: 'dsh-help-library' }, h('label', { className: 'dsh-help-search' }, h('span', null, 'Search guides'), h('input', { type: 'search', value: query, placeholder: 'Try “approve brochure”', onChange: (event: ChangeEvent) => { setQuery(event.currentTarget.value); } })), matches.length ? h('nav', { 'aria-label': 'Help guides' }, ...matches.map(candidate => h('button', { key: candidate.id, type: 'button', 'aria-current': candidate.id === guide?.id ? 'page' : undefined, onClick: () => { setGuideId(candidate.id); } }, h('strong', null, candidate.title), h('span', null, candidate.summary)))) : h('p', { className: 'dsh-help-empty', 'data-help-empty': '', role: 'status' }, 'No guides match that search.')),
        h('main', { className: 'dsh-help-panel__content' }, guide ? h(GuideSelection, { guide, available: guideAvailable(guide, canUseEstate), onNavigate }) : h('p', { className: 'dsh-help-empty' }, 'Choose a guide to get started.'))));
  }
  return { HelpCard, HelpPanel };
}

export { OFFICE_HELP_CSS } from './help.styles.js';
