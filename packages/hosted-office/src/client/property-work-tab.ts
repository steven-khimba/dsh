import { propertyAccountDestination } from './account-navigation.js';
import type { SnapshotStore } from './launch-intent.js';
import {
  privatePropertyFilePreviewPath,
  privatePropertyFiles,
  propertyResultPreviewPath,
  propertyResultReferences,
  propertyResultShareRequest,
  type PrivatePropertyFile,
  type PropertyResultReference,
} from './property-file-review.js';
import { observePresentedResults, resultsAfterPresentation } from './property-result-refresh.js';
import { propertyWorkBinding, type PropertyWorkBinding } from './property-work-sidebar.js';
import type { ClientContext, OfficeContext, ReactModule } from './index.js';

interface PropertyWorkRuntime {
  React: ReactModule;
  Modal: unknown;
  contextStore: SnapshotStore<OfficeContext | null>;
}

export function createPropertyWorkTab({ React, Modal, contextStore }: PropertyWorkRuntime) {
  const h = React.createElement;

  function PropertyWorkTab(ctx: ClientContext): (props: {
    sessionId: string;
    hooks: { tabInfo(): { tab: { visible: boolean; signal: AbortSignal } } };
  }) => unknown {
    return function OfficePropertyWorkTab(props): unknown {
    const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
    const { tab } = props.hooks.tabInfo();
    const [state, setState] = React.useState<{ phase: 'loading' | 'ready' | 'unavailable'; binding?: PropertyWorkBinding }>({ phase: 'loading' });
    const [results, setResults] = React.useState<readonly PropertyResultReference[]>([]);
    const [selectedResult, setSelectedResult] = React.useState('');
    const [ownerKind, setOwnerKind] = React.useState<'instruction' | 'property'>('property');
    const [classification, setClassification] = React.useState<'generated_report' | 'correspondence' | 'property_media'>('generated_report');
    const [mediaKind, setMediaKind] = React.useState<'photo' | 'floor_plan' | 'map' | 'other'>('other');
    const [shareStatus, setShareStatus] = React.useState('');
    const [sharing, setSharing] = React.useState(false);
    const [attributedConfirmed, setAttributedConfirmed] = React.useState(false);
    const [attributedPreviewOpened, setAttributedPreviewOpened] = React.useState(false);
    const [attributedPreviewTicket, setAttributedPreviewTicket] = React.useState<{ key: string; ticket: string } | null>(null);
    const [fileReviewOpen, setFileReviewOpen] = React.useState(false);
    const [privateFiles, setPrivateFiles] = React.useState<readonly PrivatePropertyFile[]>([]);
    const [privateFilesLoading, setPrivateFilesLoading] = React.useState(false);
    const [selectedPrivateFile, setSelectedPrivateFile] = React.useState('');
    const [privateOwnerKind, setPrivateOwnerKind] = React.useState<'instruction' | 'property'>('property');
    const [privateClassification, setPrivateClassification] = React.useState<'generated_report' | 'correspondence' | 'property_media'>('generated_report');
    const [privateMediaKind, setPrivateMediaKind] = React.useState<'photo' | 'floor_plan' | 'map' | 'other'>('other');
    const [unverifiedConfirmed, setUnverifiedConfirmed] = React.useState(false);
    const [privatePreviewOpened, setPrivatePreviewOpened] = React.useState(false);
    const [privatePreviewTicket, setPrivatePreviewTicket] = React.useState<{ key: string; ticket: string } | null>(null);
    const [privateShareStatus, setPrivateShareStatus] = React.useState('');
    const [privateShareError, setPrivateShareError] = React.useState(false);
    const [privateSharing, setPrivateSharing] = React.useState(false);
    const privatePreviewIdentityRef = React.useRef('');
    // Fetch the exact preview once to capture the server-issued ticket header;
    // the body is discarded (the preview viewer renders it separately).
    const capturePreviewTicket = async (url: string): Promise<string | null> => {
      try {
        const response = await fetch(url, { credentials: 'same-origin' });
        const ticket = response.headers.get('x-office-preview-ticket');
        await response.body?.cancel().catch(() => undefined);
        return ticket;
      } catch { return null; }
    };
    const selectedResultRef = React.useRef(selectedResult);
    selectedResultRef.current = selectedResult;

    React.useEffect(() => {
      if (!tab.visible) return;
      document.documentElement.dataset.officePropertyWork = props.sessionId;
      return () => {
        if (document.documentElement.dataset.officePropertyWork === props.sessionId) {
          delete document.documentElement.dataset.officePropertyWork;
        }
      };
    }, [props.sessionId, tab.visible]);

    React.useEffect(() => {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, tab.signal]);
      setState({ phase: 'loading' });
      setResults([]);
      setSelectedResult('');
      setOwnerKind('property');
      setAttributedConfirmed(false);
      setAttributedPreviewOpened(false);
      setShareStatus('');
      fetch(`/sessions/${encodeURIComponent(props.sessionId)}/property-binding`, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        signal,
      }).then(async response => {
        if (!response.ok) return setState({ phase: 'unavailable' });
        const binding = propertyWorkBinding(await response.json(), props.sessionId);
        if (!binding) return setState({ phase: 'unavailable' });
        setOwnerKind(binding.instructionId ? 'instruction' : 'property');
        setState({ phase: 'ready', binding });
      }).catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) setState({ phase: 'unavailable' });
      });
      return () => controller.abort();
    }, [props.sessionId, tab.signal]);

    React.useEffect(() => {
      if (state.phase !== 'ready') return;
      const lifecycle = new AbortController();
      let request: AbortController | undefined;
      const refresh = (eventSeq?: number) => {
        request?.abort();
        request = new AbortController();
        const signal = AbortSignal.any([lifecycle.signal, request.signal, tab.signal]);
        resultsAfterPresentation(async loadSignal => {
          const response = await fetch(`/property-results/${encodeURIComponent(props.sessionId)}`, {
            credentials: 'same-origin', headers: { accept: 'application/json' }, signal: loadSignal,
          });
          if (!response.ok) throw new Error('Pinned files could not be refreshed.');
          return propertyResultReferences(await response.json());
        }, eventSeq, signal).then(available => {
          if (signal.aborted) return;
          const selected = selectedResultRef.current;
          setResults(available);
          setSelectedResult(available.some(item => item.referenceId === selected)
            ? selected : available[0]?.referenceId ?? '');
        }).catch((error: unknown) => {
          if (!(error instanceof DOMException && error.name === 'AbortError')) {
            setShareStatus('New pinned files could not be refreshed. Reopen the property chat to try again.');
          }
        });
      };
      let initialPresentationObserved = false;
      const dispose = observePresentedResults(
        ctx.sessions as unknown as Parameters<typeof observePresentedResults>[0],
        props.sessionId,
        eventSeq => {
          initialPresentationObserved = true;
          refresh(eventSeq);
        },
      );
      if (!initialPresentationObserved) refresh();
      return () => {
        lifecycle.abort();
        request?.abort();
        dispose();
      };
    }, [props.sessionId, state.phase, tab.signal]);

    React.useEffect(() => {
      if (!fileReviewOpen) return;
      const controller = new AbortController();
      setPrivateFilesLoading(true);
      fetch('/property-files', {
        credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller.signal,
      }).then(async response => {
        if (!response.ok) throw new Error('Private files could not be loaded.');
        const files = privatePropertyFiles(await response.json());
        setPrivateFiles(files);
        setPrivateShareStatus(files.length ? '' : 'There are no generated private files available to review.');
        setPrivateShareError(false);
        setPrivateFilesLoading(false);
      }).catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setPrivateFiles([]);
        setPrivateShareStatus(error instanceof Error ? error.message : 'Private files could not be loaded.');
        setPrivateShareError(true);
        setPrivateFilesLoading(false);
      });
      return () => controller.abort();
    }, [fileReviewOpen]);

    if (state.phase === 'loading' || context === null) {
      return h('div', { className: 'dsh-property-work__state', role: 'status' }, 'Loading property work…');
    }
    if (state.phase === 'unavailable' || !state.binding || !context.organisationId) {
      return h('div', { className: 'dsh-property-work__state', role: 'status' },
        h('strong', null, 'Property work is unavailable'),
        h('span', null, 'Your private conversation remains available. Refresh after your property access is restored.'),
      );
    }
    const url = new URL('/office-panel', context.accountURL);
    url.searchParams.set('workspace', context.workspaceId);
    url.searchParams.set('organisation', context.organisationId);
    url.hash = propertyAccountDestination(context.organisationId, state.binding.propertyId, state.binding.instructionId ?? undefined);
    const chosen = results.find(item => item.referenceId === selectedResult);
    const chosenVerifiedPresentation = Boolean(chosen?.presentationVerified && chosen.attributed
      && chosen.propertyId === state.binding.propertyId
      && chosen.instructionId === state.binding.instructionId);
    const size = chosen ? chosen.bytes < 1024 * 1024
      ? `${Math.max(1, Math.round(chosen.bytes / 1024))} KB`
      : `${(chosen.bytes / (1024 * 1024)).toFixed(1)} MB` : '';
    const share = async () => {
      if (!chosen || !attributedPreviewOpened || !attributedConfirmed || sharing) return;
      const resultTicketKey = `${chosen.referenceId}:${chosen.digest}:${chosen.artifactVersion}`;
      const previewTicket = attributedPreviewTicket?.key === resultTicketKey ? attributedPreviewTicket.ticket : null;
      if (!previewTicket) { setShareStatus('Open the exact preview before sharing.'); return; }
      const destinationId = ownerKind === 'instruction' ? state.binding!.instructionId : state.binding!.propertyId;
      if (!destinationId) return setShareStatus('Choose the property-wide destination.');
      setSharing(true);
      setShareStatus('Saving shared copy…');
      try {
        const response = await fetch(`/property-results/${encodeURIComponent(props.sessionId)}/${encodeURIComponent(chosen.referenceId)}/share`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(propertyResultShareRequest(
            state.binding!.propertyId, ownerKind, destinationId, classification, mediaKind,
            previewTicket, chosenVerifiedPresentation,
          )),
        });
        if (!response.ok) {
          const error = await response.json().catch(() => null) as { error?: unknown } | null;
          const message = typeof error?.error === 'string' ? error.error
            : error?.error && typeof error.error === 'object' && typeof (error.error as { message?: unknown }).message === 'string'
              ? (error.error as { message: string }).message : 'The shared copy could not be saved.';
          throw new Error(message);
        }
        const value = await response.json().catch(() => null) as {
          source?: {
            referenceId?: unknown; digest?: unknown; bytes?: unknown; artifactVersion?: unknown;
            propertyId?: unknown; instructionId?: unknown; provenance?: unknown;
          };
        } | null;
        const expectedProvenance = chosenVerifiedPresentation ? 'verified-presentation' : 'unverified';
        if (value?.source?.referenceId !== chosen.referenceId || value.source.digest !== chosen.digest
          || value.source.bytes !== chosen.bytes || value.source.artifactVersion !== chosen.artifactVersion
          || value.source.provenance !== expectedProvenance
          || chosenVerifiedPresentation && (value.source.propertyId !== state.binding!.propertyId
            || value.source.instructionId !== state.binding!.instructionId)) {
          throw new Error('The shared pinned file could not be verified.');
        }
        setShareStatus(chosenVerifiedPresentation
          ? `Saved ${chosen.filename} from its verified presentation.`
          : `Saved ${chosen.filename} as an unverified shared document.`);
        setAttributedConfirmed(false);
        setAttributedPreviewOpened(false);
        setAttributedPreviewTicket(null);
      } catch (error) {
        setShareStatus(error instanceof Error ? error.message : 'The shared copy could not be saved.');
      } finally {
        setSharing(false);
      }
    };
    const chosenPrivateFile = privateFiles.find(file => file.artifactId === selectedPrivateFile);
    privatePreviewIdentityRef.current = chosenPrivateFile ? `${chosenPrivateFile.artifactId}:${chosenPrivateFile.artifactVersion}:${chosenPrivateFile.digest}` : '';
    const openFileReview = () => {
      setFileReviewOpen(true);
      setPrivateFiles([]);
      setSelectedPrivateFile('');
      setPrivateOwnerKind(state.binding?.instructionId ? 'instruction' : 'property');
      setPrivateClassification('generated_report');
      setPrivateMediaKind('other');
      setUnverifiedConfirmed(false);
      setPrivatePreviewOpened(false);
      setPrivateShareStatus('Loading private files…');
      setPrivateShareError(false);
    };
    const closeFileReview = () => {
      if (privateSharing) return;
      setFileReviewOpen(false);
      setSelectedPrivateFile('');
      setUnverifiedConfirmed(false);
      setPrivatePreviewOpened(false);
      setPrivateShareStatus('');
      setPrivateShareError(false);
    };
    const sharePrivateFile = async () => {
      if (!chosenPrivateFile || !state.binding || !privatePreviewOpened || !unverifiedConfirmed || privateSharing) return;
      const fileTicket = privatePreviewTicket?.key === privatePreviewIdentityRef.current ? privatePreviewTicket.ticket : null;
      if (!fileTicket) { setPrivateShareStatus('Open the exact preview before sharing.'); setPrivateShareError(true); return; }
      const ownerId = privateOwnerKind === 'instruction' ? state.binding.instructionId : state.binding.propertyId;
      if (!ownerId) return;
      setPrivateSharing(true);
      setPrivateShareStatus('Saving the reviewed private file…');
      setPrivateShareError(false);
      try {
        const response = await fetch(`/property-files/${encodeURIComponent(chosenPrivateFile.artifactId)}/share`, {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            artifactVersion: chosenPrivateFile.artifactVersion,
            digest: chosenPrivateFile.digest,
            bytes: chosenPrivateFile.bytes,
            propertyId: state.binding.propertyId,
            ownerKind: privateOwnerKind,
            ownerId,
            classification: privateClassification,
            ...(privateClassification === 'property_media' ? { mediaKind: privateMediaKind } : {}),
            previewTicket: fileTicket,
            confirmedUnverifiedOrigin: true,
          }),
        });
        if (!response.ok) {
          const error = await response.json().catch(() => null) as { error?: unknown } | null;
          const message = typeof error?.error === 'string' ? error.error
            : error?.error && typeof error.error === 'object' && typeof (error.error as { message?: unknown }).message === 'string'
              ? (error.error as { message: string }).message : 'The reviewed private file could not be shared.';
          throw new Error(message);
        }
        const value = await response.json().catch(() => null) as {
          source?: { artifactId?: unknown; digest?: unknown; bytes?: unknown; artifactVersion?: unknown; provenance?: unknown };
        } | null;
        if (value?.source?.artifactId !== chosenPrivateFile.artifactId || value.source.digest !== chosenPrivateFile.digest
          || value.source.bytes !== chosenPrivateFile.bytes || value.source.artifactVersion !== chosenPrivateFile.artifactVersion
          || value.source.provenance !== 'unverified') {
          throw new Error('The shared private file could not be verified.');
        }
        setPrivateShareStatus(`Saved ${chosenPrivateFile.filename} as an unverified shared document.`);
        setUnverifiedConfirmed(false);
        setPrivatePreviewOpened(false);
        setPrivatePreviewTicket(null);
      } catch (error) {
        setPrivateShareStatus(error instanceof Error ? error.message : 'The reviewed private file could not be shared.');
        setPrivateShareError(true);
      } finally {
        setPrivateSharing(false);
      }
    };
    return h(React.Fragment, null,
      h('div', { className: 'dsh-property-work' },
        h('div', { className: 'dsh-property-results' },
          h('span', null, state.binding.bindingMode === 'manual' && state.binding.boundEventSeq > 0
            ? `Linked ${new Date(state.binding.boundAt).toLocaleDateString()}. Earlier messages were not property-scoped.`
            : results.length ? `${results.length} pinned private ${results.length === 1 ? 'file' : 'files'} · ${results.some(result => result.presentationVerified && result.attributed
              && result.propertyId === state.binding!.propertyId && result.instructionId === state.binding!.instructionId)
              ? 'verified and reviewable presentations' : 'unverified origin/presentation'}`
              : 'Private property chat · sharing always requires review'),
          h('div', { className: 'dsh-property-results__actions' },
            results.length > 0 && h('details', null,
              h('summary', null, 'Review pinned file'),
              h('div', { className: 'dsh-property-results__menu' },
                h('label', null, 'Pinned private file',
                  h('select', {
                    value: selectedResult,
                    onChange: (event: Event) => {
                      setSelectedResult((event.currentTarget as HTMLSelectElement).value);
                      setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                    },
                  }, ...results.map(result => h('option', { key: result.referenceId, value: result.referenceId }, `${result.filename} · ${result.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(result.bytes / 1024))} KB` : `${(result.bytes / (1024 * 1024)).toFixed(1)} MB`} · ${result.presentationVerified && result.attributed
                    && result.propertyId === state.binding!.propertyId && result.instructionId === state.binding!.instructionId
                    ? 'presented in this chat' : 'unverified origin'}`))),
                ),
                chosen && h('a', {
                  className: 'dsh-property-file-review__preview',
                  href: propertyResultPreviewPath(props.sessionId, chosen.referenceId),
                  target: '_blank', rel: 'noopener noreferrer',
                  onClick: (event: MouseEvent) => {
                    if (!/\.(docx|xlsx|pptx|pdf)$/iu.test(chosen.filename)) {
                      setAttributedPreviewOpened(true); setAttributedConfirmed(false);
                      const resultPath = propertyResultPreviewPath(props.sessionId, chosen.referenceId);
                      const resultKey = `${chosen.referenceId}:${chosen.digest}:${chosen.artifactVersion}`;
                      void capturePreviewTicket(resultPath).then(ticket => {
                        if (ticket && selectedResultRef.current === chosen.referenceId) setAttributedPreviewTicket({ key: resultKey, ticket });
                      }).catch(() => undefined);
                      return;
                    }
                    event.preventDefault(); setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                    window.dispatchEvent(new CustomEvent('dsh-office:document-preview', { detail: {
                      source: { owner: 'workspace-result', sessionId: props.sessionId, referenceId: chosen.referenceId },
                      filename: chosen.filename, contentType: chosen.contentType,
                      downloadUrl: propertyResultPreviewPath(props.sessionId, chosen.referenceId),
                      onPageDisplayed: () => {
                        const resultPath = propertyResultPreviewPath(props.sessionId, chosen.referenceId);
                        const resultKey = `${chosen.referenceId}:${chosen.digest}:${chosen.artifactVersion}`;
                        void capturePreviewTicket(resultPath).then(ticket => {
                          if (ticket && selectedResultRef.current === chosen.referenceId) {
                            setAttributedPreviewTicket({ key: resultKey, ticket });
                            setAttributedPreviewOpened(true);
                          }
                        }).catch(() => undefined);
                      },
                    } }));
                  },
                }, `Open exact pinned file · ${size}`),
                h('label', null, 'Shared destination',
                  h('select', {
                    value: ownerKind,
                    onChange: (event: Event) => {
                      setOwnerKind((event.currentTarget as HTMLSelectElement).value as 'instruction' | 'property');
                      setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                    },
                  },
                    state.binding.instructionId && h('option', { value: 'instruction' }, 'Selected instruction'),
                    h('option', { value: 'property' }, 'Property-wide'),
                  ),
                ),
                h('label', null, 'Document type',
                  h('select', {
                    value: classification,
                    onChange: (event: Event) => {
                      setClassification((event.currentTarget as HTMLSelectElement).value as typeof classification);
                      setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                    },
                  },
                    h('option', { value: 'generated_report' }, 'Generated report'),
                    h('option', { value: 'correspondence' }, 'Correspondence'),
                    h('option', { value: 'property_media' }, 'Property media'),
                  ),
                ),
                classification === 'property_media' && h('label', null, 'Media type',
                  h('select', {
                    value: mediaKind,
                    onChange: (event: Event) => {
                      setMediaKind((event.currentTarget as HTMLSelectElement).value as typeof mediaKind);
                      setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                    },
                  },
                    h('option', { value: 'photo' }, 'Photo'),
                    h('option', { value: 'floor_plan' }, 'Floor plan'),
                    h('option', { value: 'map' }, 'Map'),
                    h('option', { value: 'other' }, 'Other media'),
                  ),
                ),
                h('label', { className: 'dsh-property-file-review__warning' },
                  h('input', {
                    type: 'checkbox', checked: attributedConfirmed, disabled: !attributedPreviewOpened,
                    onChange: (event: Event) => setAttributedConfirmed((event.currentTarget as HTMLInputElement).checked),
                  }),
                  h('span', null, chosenVerifiedPresentation
                    ? 'These exact bytes were presented in this chat. I’ve reviewed the file preview and chosen the correct shared destination.'
                    : 'Unverified origin/presentation: Office can verify these exact pinned bytes, but cannot prove this exact file was presented by the assistant for this property. I’ve reviewed the file preview and chosen the correct shared destination.'),
                ),
                h('div', { className: 'dsh-property-results__status', role: 'status' }, shareStatus),
                h('button', { type: 'button', disabled: !chosen || !attributedPreviewOpened || !attributedPreviewTicket || !attributedConfirmed || sharing, onClick: () => share().catch(() => undefined) }, sharing ? 'Saving…' : chosenVerifiedPresentation ? 'Save shared copy' : 'Save unverified shared copy'),
              ),
            ),
            h('button', { type: 'button', className: 'dsh-property-results__other', onClick: openFileReview }, 'Choose another private file'),
          ),
        ),
        h('iframe', {
          className: 'dsh-property-work__frame',
          title: 'Property work',
          src: url.href,
          ...(context.estateAgents?.voiceEnabled ? { allow: 'microphone' } : {}),
        }),
      ),
      h(Modal, {
        open: fileReviewOpen && tab.visible,
        title: 'Review a private file',
        closeLabel: 'Close private file review',
        contentClassName: 'dsh-property-file-review',
        onClose: closeFileReview,
      },
        h('p', null, 'Choose a file deliberately. These files are private and are not automatically part of the property record.'),
        h('label', null, 'Private file',
          h('select', {
            value: selectedPrivateFile, disabled: privateFilesLoading || privateSharing,
            onChange: (event: Event) => {
              setSelectedPrivateFile((event.currentTarget as HTMLSelectElement).value);
              setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
            },
          },
            h('option', { value: '' }, privateFilesLoading ? 'Loading private files…' : 'Choose a private file…'),
            ...privateFiles.map(file => h('option', { key: file.artifactId, value: file.artifactId }, `${file.filename} · ${file.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(file.bytes / 1024))} KB` : `${(file.bytes / (1024 * 1024)).toFixed(1)} MB`}`)),
          ),
        ),
        chosenPrivateFile && h('a', {
          className: 'dsh-property-file-review__preview',
          href: privatePropertyFilePreviewPath(chosenPrivateFile),
          target: '_blank', rel: 'noopener noreferrer',
          onClick: (event: MouseEvent) => {
            if (!/\.(docx|xlsx|pptx|pdf)$/iu.test(chosenPrivateFile.filename)) {
              setPrivatePreviewOpened(true); setUnverifiedConfirmed(false);
              const filePath = privatePropertyFilePreviewPath(chosenPrivateFile);
              const identity = `${chosenPrivateFile.artifactId}:${chosenPrivateFile.artifactVersion}:${chosenPrivateFile.digest}`;
              void capturePreviewTicket(filePath).then(ticket => {
                if (ticket && privatePreviewIdentityRef.current === identity) setPrivatePreviewTicket({ key: identity, ticket });
              }).catch(() => undefined);
              return;
            }
            event.preventDefault(); setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
            window.dispatchEvent(new CustomEvent('dsh-office:document-preview', { detail: {
              source: { owner: 'workspace-file', artifactId: chosenPrivateFile.artifactId, artifactVersion: chosenPrivateFile.artifactVersion, digest: chosenPrivateFile.digest, bytes: chosenPrivateFile.bytes },
              filename: chosenPrivateFile.filename, contentType: chosenPrivateFile.contentType,
              downloadUrl: privatePropertyFilePreviewPath(chosenPrivateFile),
              onPageDisplayed: () => {
                const identity = `${chosenPrivateFile.artifactId}:${chosenPrivateFile.artifactVersion}:${chosenPrivateFile.digest}`;
                void capturePreviewTicket(privatePropertyFilePreviewPath(chosenPrivateFile)).then(ticket => {
                  if (ticket && privatePreviewIdentityRef.current === identity) {
                    setPrivatePreviewTicket({ key: identity, ticket });
                    setPrivatePreviewOpened(true);
                  }
                }).catch(() => undefined);
              },
            } }));
          },
        }, 'Open exact private file'),
        h('label', null, 'Shared destination',
          h('select', {
            value: privateOwnerKind, disabled: privateSharing,
            onChange: (event: Event) => {
              setPrivateOwnerKind((event.currentTarget as HTMLSelectElement).value as 'instruction' | 'property');
              setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
            },
          },
            state.binding.instructionId && h('option', { value: 'instruction' }, 'Selected instruction'),
            h('option', { value: 'property' }, 'Property-wide'),
          ),
        ),
        h('label', null, 'Document type',
          h('select', {
            value: privateClassification, disabled: privateSharing,
            onChange: (event: Event) => {
              setPrivateClassification((event.currentTarget as HTMLSelectElement).value as typeof privateClassification);
              setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
            },
          },
            h('option', { value: 'generated_report' }, 'Generated report'),
            h('option', { value: 'correspondence' }, 'Correspondence'),
            h('option', { value: 'property_media' }, 'Property media'),
          ),
        ),
        privateClassification === 'property_media' && h('label', null, 'Media type',
          h('select', {
            value: privateMediaKind, disabled: privateSharing,
            onChange: (event: Event) => {
              setPrivateMediaKind((event.currentTarget as HTMLSelectElement).value as typeof privateMediaKind);
              setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
            },
          },
            h('option', { value: 'photo' }, 'Photo'),
            h('option', { value: 'floor_plan' }, 'Floor plan'),
            h('option', { value: 'map' }, 'Map'),
            h('option', { value: 'other' }, 'Other media'),
          ),
        ),
        h('label', { className: 'dsh-property-file-review__warning' },
          h('input', {
            type: 'checkbox', checked: unverifiedConfirmed, disabled: !chosenPrivateFile || !privatePreviewOpened || privateSharing,
            onChange: (event: Event) => setUnverifiedConfirmed((event.currentTarget as HTMLInputElement).checked),
          }),
          h('span', null, 'Unverified origin/presentation: Office can verify these exact file bytes, but not which property produced or presented them. I’ve reviewed the file preview and chosen the correct shared destination.'),
        ),
        h('p', {
          className: 'dsh-property-file-review__status', role: privateShareError ? 'alert' : 'status',
          ...(privateShareError ? { 'data-error': true } : {}),
        }, privateShareStatus),
        h('div', { className: 'dsh-property-file-review__actions' },
          h('button', { type: 'button', disabled: privateSharing, onClick: closeFileReview }, 'Cancel'),
          h('button', {
            type: 'button', disabled: !chosenPrivateFile || !privatePreviewOpened || !privatePreviewTicket || !unverifiedConfirmed || privateSharing || privateFilesLoading,
            onClick: () => sharePrivateFile().catch(() => undefined),
          }, privateSharing ? 'Saving…' : 'Save unverified shared copy'),
        ),
      ),
    );
    };
  }

  return PropertyWorkTab;
}
