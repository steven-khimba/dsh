import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  CatalogueProperty,
  PropertyClient,
} from "../../adapters/property-client.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
import { Dialog } from "../../shared/Dialog.js";
import { safeHttpsUrl } from "./model.js";
import { errorMessage, idempotencyKey, Status } from "./internal.js";

interface EditablePhoto {
  readonly url: string;
  roomLabel: string;
  includeInBrochure: boolean;
  archived: boolean;
  readonly brochureEligible: boolean;
}
export function PhotosPanel({
  property,
  client,
  onSaved,
  onDirtyChange,
}: {
  readonly property: CatalogueProperty;
  readonly client: PropertyClient;
  readonly onSaved: (property: CatalogueProperty) => void;
  readonly onDirtyChange?: (dirty: boolean) => void;
}) {
  const selectionId = useId();
  const [photos, setPhotos] = useState<EditablePhoto[]>(() =>
    [...property.sourceMedia, ...property.archivedPhotos].map((photo) => ({
      ...photo,
    })),
  );
  const [saving, setSaving] = useState(false);
  const [filter, setFilter] = useState<"all" | "brochure" | "archived">("all");
  const [dirty, setDirty] = useState(false);
  const [failed, setFailed] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [selectingBrochure, setSelectingBrochure] = useState(false);
  const [actionUrl, setActionUrl] = useState<string>();
  const [roomLabel, setRoomLabel] = useState("");
  const savingRef = useRef(false);
  const [feedback, setFeedback] = useState("");
  const [draggedPhoto, setDraggedPhoto] = useState<string>();
  const [dragTarget, setDragTarget] = useState<string>();
  const draggedPhotoRef = useRef<string | undefined>(undefined);
  const dragTargetRef = useRef<string | undefined>(undefined);
  const pendingSave = useRef<
    | {
        readonly signature: string;
        readonly key: string;
      }
    | undefined
  >(undefined);
  const active = photos.filter((photo) => !photo.archived);
  const archived = photos.filter((photo) => photo.archived);
  const brochure = active.filter(
    (photo) => photo.brochureEligible && photo.includeInBrochure,
  );
  const availableFilters = [
    ...(active.length ? [["all", "All", active.length] as const] : []),
    ...(brochure.length && brochure.length !== active.length
      ? [["brochure", "Brochure", brochure.length] as const]
      : []),
    ...(archived.length
      ? [["archived", "Archived", archived.length] as const]
      : []),
  ];
  const effectiveFilter = availableFilters.some(([value]) => value === filter)
    ? filter
    : (availableFilters[0]?.[0] ?? "all");
  const readOnly = Boolean(property.archivedAt);
  const canSelectBrochure =
    !readOnly &&
    photos.length > 1 &&
    active.some((photo) => photo.brochureEligible);
  const canReorder = !readOnly && active.length > 1;
  const effectiveReordering = reordering && canReorder;
  const visible =
    effectiveFilter === "archived"
      ? archived
      : effectiveFilter === "brochure"
        ? brochure
        : active;
  const actionPhoto = photos.find((photo) => photo.url === actionUrl);
  useEffect(
    () => () => {
      onDirtyChange?.(false);
    },
    [onDirtyChange],
  );
  const changed = () => {
    setDirty(true);
    onDirtyChange?.(true);
    setFeedback("");
    setFailed(false);
  };
  const update = (url: string, changes: Partial<EditablePhoto>) => {
    if (savingRef.current || readOnly) return;
    changed();
    setPhotos((current) =>
      current.map((photo) =>
        photo.url === url ? { ...photo, ...changes } : photo,
      ),
    );
  };
  const reorder = (url: string, targetUrl: string) => {
    if (
      savingRef.current ||
      readOnly ||
      url === targetUrl ||
      !active.some((photo) => photo.url === url) ||
      !active.some((photo) => photo.url === targetUrl)
    )
      return;
    changed();
    setPhotos((current) => {
      const activePhotos = current.filter((photo) => !photo.archived);
      const archivedPhotos = current.filter((photo) => photo.archived);
      const from = activePhotos.findIndex((photo) => photo.url === url);
      const target = activePhotos.findIndex((photo) => photo.url === targetUrl);
      if (from < 0 || target < 0 || from === target) return current;
      const next = [...activePhotos];
      const [item] = next.splice(from, 1);
      if (!item) return current;
      next.splice(target, 0, item);
      return [...next, ...archivedPhotos];
    });
  };
  const move = (url: string, change: -1 | 1) => {
    const index = active.findIndex((photo) => photo.url === url);
    const target = active[index + change];
    if (index < 0 || !target) return;
    reorder(url, target.url);
  };
  const startDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    photo: EditablePhoto,
  ) => {
    if (savingRef.current || readOnly || photo.archived || event.button !== 0)
      return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggedPhotoRef.current = photo.url;
    dragTargetRef.current = undefined;
    setDraggedPhoto(photo.url);
    setDragTarget(undefined);
  };
  const photoAtPoint = (x: number, y: number) =>
    document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>('[data-photo-url][data-photo-active="true"]')
      ?.dataset["photoUrl"];
  const continueDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const source = draggedPhotoRef.current;
    if (!source) return;
    const target = photoAtPoint(event.clientX, event.clientY);
    if (!target || target === source) {
      dragTargetRef.current = undefined;
      setDragTarget(undefined);
      return;
    }
    dragTargetRef.current = target;
    setDragTarget(target);
  };
  const finishDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    apply: boolean,
  ) => {
    const source = draggedPhotoRef.current;
    const pointTarget = photoAtPoint(event.clientX, event.clientY);
    const target =
      dragTargetRef.current ??
      (pointTarget && pointTarget !== source ? pointTarget : undefined);
    draggedPhotoRef.current = undefined;
    dragTargetRef.current = undefined;
    setDraggedPhoto(undefined);
    setDragTarget(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (apply && source && target) reorder(source, target);
  };
  const save = async () => {
    if (savingRef.current || readOnly || !dirty) return;
    savingRef.current = true;
    setFailed(false);
    setSaving(true);
    setFeedback("Saving photo settings…");
    const input = {
      id: property.id,
      expectedRevision: property.revision,
      photos: photos.map((photo) => ({
        url: photo.url,
        archived: photo.archived,
        roomLabel: photo.roomLabel.trim(),
        includeInBrochure:
          !photo.archived && photo.brochureEligible && photo.includeInBrochure,
      })),
    };
    const signature = JSON.stringify(input);
    if (pendingSave.current?.signature !== signature)
      pendingSave.current = {
        signature,
        key: idempotencyKey("property-photos"),
      };
    try {
      await client.mutate(
        "property.catalogue.photos.save",
        input,
        pendingSave.current.key,
      );
      const updated = await client.get(property.id);
      pendingSave.current = undefined;
      setDirty(false);
      onDirtyChange?.(false);
      onSaved(updated);
      setFeedback("Photo settings saved.");
    } catch (error) {
      setFailed(true);
      setFeedback(errorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  if (!photos.length)
    return (
      <section
        className="property-panel property-photos-panel property-photos-panel--empty"
        aria-label="Property photos"
      >
        <header className="photo-section-heading">
          <h2>Photos</h2>
        </header>
        <p className="photo-empty">No property photos recorded.</p>
      </section>
    );
  const showOptions = (photo: EditablePhoto) => {
    setActionUrl(photo.url);
    setRoomLabel(photo.roomLabel);
  };
  return (
    <section
      className={`property-panel property-photos-panel${photos.length === 1 ? " property-photos-panel--single" : ""}`}
      aria-label="Property photos"
    >
      <header className="photo-section-heading">
        <h2>Photos</h2>
        {saving || dirty || readOnly ? <p><span className="photo-save-state" role="status">
          {saving ? "Saving…" : readOnly ? "Read only" : "Unsaved changes"}
        </span></p> : null}
      </header>
      {availableFilters.length > 1 || canSelectBrochure || canReorder ? (
        <div className="photo-toolbar">
        {availableFilters.length > 1 ? (
          <div className="photo-filters" role="group" aria-label="Photo filters">
            {availableFilters.map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                aria-pressed={effectiveFilter === value}
                onClick={() => {
                  setFilter(value);
                  setSelectingBrochure(false);
                  setReordering(false);
                }}
              >
                {label} <span>{count}</span>
              </button>
            ))}
          </div>
        ) : null}
        {canSelectBrochure || canReorder ? (
          <div className="photo-toolbar-actions">
            {canSelectBrochure ? (
              <button
                type="button"
                className="photo-brochure-select-toggle"
                aria-pressed={selectingBrochure}
                disabled={saving}
                onClick={() => {
                  setFilter("all");
                  setReordering(false);
                  setSelectingBrochure(!selectingBrochure);
                }}
              >
                {selectingBrochure ? "Done selecting" : "Select brochure photos"}
              </button>
            ) : null}
            {canReorder ? (
              <button
                type="button"
                className="photo-reorder-toggle"
                aria-pressed={effectiveReordering}
                disabled={saving}
                onClick={() => {
                  setFilter("all");
                  setSelectingBrochure(false);
                  setReordering(!reordering);
                }}
              >
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M4 6h16M4 12h11M4 18h6" />
                </svg>
                {effectiveReordering ? "Done reordering" : "Reorder"}
              </button>
            ) : null}
          </div>
        ) : null}
        </div>
      ) : null}
      {effectiveReordering ? (
        <p className="photo-reorder-help" role="status">
          Drag the dotted handles, or use the arrows to change the photo order.
        </p>
      ) : null}
      {visible.length ? (
        <ul
          className="property-photos"
          aria-label={
            effectiveFilter === "archived"
              ? "Archived photos"
              : effectiveFilter === "brochure"
                ? "Brochure photos"
                : "Property photos"
          }
        >
          {visible.map((photo, index) => {
            const url = safeHttpsUrl(photo.url),
              selected =
                !photo.archived &&
                photo.brochureEligible &&
                photo.includeInBrochure;
            const activeIndex = active.findIndex(
              (item) => item.url === photo.url,
            );
            const accessibleLabel =
              photo.roomLabel || `photo ${String(index + 1)}`;
            const stateLabel = photo.archived
              ? "Archived"
              : brochure[0]?.url === photo.url
                ? "Brochure cover"
                : selected
                  ? "In brochure"
                  : null;
            return (
              <li
                key={photo.url}
                className={`property-photo${photo.archived ? " is-archived" : ""}${draggedPhoto === photo.url ? " is-dragging" : ""}${dragTarget === photo.url && draggedPhoto !== photo.url ? " is-drag-target" : ""}`}
                data-photo-url={photo.url}
                data-photo-active={photo.archived ? undefined : "true"}
              >
                <div className="property-photo-media">
                  {url ? (
                    <img
                      src={url}
                      alt={photo.roomLabel || "Property photo"}
                      draggable={false}
                      loading="lazy"
                    />
                  ) : (
                    <span className="photo-unavailable">Photo unavailable</span>
                  )}
                  {selectingBrochure && !photo.archived && photo.brochureEligible ? (
                      <label
                        className="photo-check photo-check--overlay"
                        title="Include this photo in the brochure"
                      >
                        <input
                          id={`${selectionId}-${String(index)}`}
                          type="checkbox"
                          aria-label={`Include ${accessibleLabel} in brochure`}
                          checked={selected}
                          disabled={saving || readOnly}
                          onChange={(event) => {
                            update(photo.url, {
                              includeInBrochure: event.target.checked,
                            });
                          }}
                        />
                        <span
                          className="photo-selection-mark"
                          aria-hidden="true"
                        >
                          <svg viewBox="0 0 20 20" fill="none">
                            <path d="m4 10 4 4 8-9" />
                          </svg>
                        </span>
                      </label>
                    ) : null}
                </div>
                <div className="photo-caption">
                  {effectiveReordering && !photo.archived ? (
                    <button
                      type="button"
                      className="photo-drag-handle"
                      aria-label={`Drag ${accessibleLabel} to reorder`}
                      title="Drag to reorder"
                      disabled={saving || readOnly}
                      onPointerDown={(event) => {
                        startDrag(event, photo);
                      }}
                      onPointerMove={continueDrag}
                      onPointerUp={(event) => {
                        finishDrag(event, true);
                      }}
                      onPointerCancel={(event) => {
                        finishDrag(event, false);
                      }}
                      onLostPointerCapture={(event) => {
                        finishDrag(event, false);
                      }}
                    >
                      <svg
                        viewBox="0 0 16 24"
                        fill="currentColor"
                        aria-hidden="true"
                      >
                        <circle cx="5" cy="5" r="1.6" />
                        <circle cx="11" cy="5" r="1.6" />
                        <circle cx="5" cy="12" r="1.6" />
                        <circle cx="11" cy="12" r="1.6" />
                        <circle cx="5" cy="19" r="1.6" />
                        <circle cx="11" cy="19" r="1.6" />
                      </svg>
                    </button>
                  ) : null}
                  <span className="photo-caption-copy">
                    {photo.roomLabel ? (
                      <span className="photo-room-label">{photo.roomLabel}</span>
                    ) : null}
                    {stateLabel ? (
                      <span className="photo-state-label">{stateLabel}</span>
                    ) : null}
                  </span>
                  <button
                    className="photo-options-button"
                    type="button"
                    aria-label={`More actions for ${accessibleLabel}`}
                    disabled={saving}
                    onClick={() => {
                      showOptions(photo);
                    }}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <circle cx="4" cy="12" r="1.8" />
                      <circle cx="12" cy="12" r="1.8" />
                      <circle cx="20" cy="12" r="1.8" />
                    </svg>
                  </button>
                </div>
                {effectiveReordering && !photo.archived ? (
                  <div className="photo-reorder-actions">
                    <GhostIconButton
                      icon="up"
                      label={`Move ${accessibleLabel} earlier`}
                      disabled={saving || readOnly || activeIndex === 0}
                      onClick={() => {
                        move(photo.url, -1);
                      }}
                    />
                    <span>
                      {activeIndex + 1} of {active.length}
                    </span>
                    <GhostIconButton
                      icon="down"
                      label={`Move ${accessibleLabel} later`}
                      disabled={
                        saving || readOnly || activeIndex === active.length - 1
                      }
                      onClick={() => {
                        move(photo.url, 1);
                      }}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {dirty ? (
        <footer className="photo-section-footer">
          <div className="photo-footer-actions">
            <button
              type="button"
              disabled={saving || readOnly}
              onClick={() => {
                save().catch((error: unknown) => {
                  setFailed(true);
                  setFeedback(errorMessage(error));
                });
              }}
            >
              Save photo settings
            </button>
          </div>
        </footer>
      ) : null}
      {feedback ? <Status message={feedback} error={failed} /> : null}
      <Dialog
        open={Boolean(actionPhoto)}
        title="Photo options"
        busy={saving}
        onClose={() => {
          setActionUrl(undefined);
        }}
      >
        {actionPhoto ? (
          <>
            <label className="photo-label-editor">
              Room label
              <input
                value={roomLabel}
                maxLength={200}
                disabled={saving || readOnly}
                onChange={(event) => {
                  setRoomLabel(event.target.value);
                }}
              />
            </label>
            {photos.length === 1 &&
            !actionPhoto.archived &&
            actionPhoto.brochureEligible ? (
              <label className="photo-dialog-selection">
                <input
                  type="checkbox"
                  checked={actionPhoto.includeInBrochure}
                  disabled={saving || readOnly}
                  onChange={(event) => {
                    update(actionPhoto.url, {
                      includeInBrochure: event.target.checked,
                    });
                  }}
                />
                Include in brochure
              </label>
            ) : null}
            <div className="photo-dialog-actions">
              {photos.length > 1 && !actionPhoto.archived && actionPhoto.brochureEligible ? (
                <button
                  className="secondary"
                  type="button"
                  disabled={
                    saving || readOnly || brochure[0]?.url === actionPhoto.url
                  }
                  onClick={() => {
                    update(actionPhoto.url, { includeInBrochure: true });
                    const first = active[0];
                    if (first) reorder(actionPhoto.url, first.url);
                    setActionUrl(undefined);
                  }}
                >
                  Use as cover
                </button>
              ) : null}
              <button
                className="secondary"
                type="button"
                disabled={saving || readOnly}
                onClick={() => {
                  setSelectingBrochure(false);
                  setReordering(false);
                  update(actionPhoto.url, {
                    archived: !actionPhoto.archived,
                    includeInBrochure: false,
                  });
                  setActionUrl(undefined);
                }}
              >
                {actionPhoto.archived ? "Restore photo" : "Archive photo"}
              </button>
              <button
                type="button"
                disabled={saving || readOnly}
                onClick={() => {
                  update(actionPhoto.url, { roomLabel: roomLabel.trim() });
                  setActionUrl(undefined);
                }}
              >
                Apply label
              </button>
            </div>
          </>
        ) : null}
      </Dialog>
    </section>
  );
}
