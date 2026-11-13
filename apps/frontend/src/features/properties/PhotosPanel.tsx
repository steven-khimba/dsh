import {
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  CatalogueProperty,
  PropertyClient,
} from "../../adapters/property-client.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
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
}: {
  readonly property: CatalogueProperty;
  readonly client: PropertyClient;
  readonly onSaved: (property: CatalogueProperty) => void;
}) {
  const [photos, setPhotos] = useState<EditablePhoto[]>(() =>
    [...property.sourceMedia, ...property.archivedPhotos].map((photo) => ({
      ...photo,
    })),
  );
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [draggedPhoto, setDraggedPhoto] = useState<string>();
  const [dragTarget, setDragTarget] = useState<string>();
  const draggedPhotoRef = useRef<string | undefined>(undefined);
  const dragTargetRef = useRef<string | undefined>(undefined);
  const pendingSave = useRef<{
    readonly signature: string;
    readonly key: string;
  } | undefined>(undefined);
  const active = photos.filter((photo) => !photo.archived);
  const archived = photos.filter((photo) => photo.archived);
  const update = (url: string, changes: Partial<EditablePhoto>) => {
    setPhotos((current) =>
      current.map((photo) =>
        photo.url === url ? { ...photo, ...changes } : photo,
      ),
    );
  };
  const reorder = (url: string, targetUrl: string) => {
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
    if (saving || photo.archived || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggedPhotoRef.current = photo.url;
    dragTargetRef.current = undefined;
    setDraggedPhoto(photo.url);
    setDragTarget(undefined);
  };
  const continueDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const source = draggedPhotoRef.current;
    if (!source) return;
    const element = document.elementFromPoint(event.clientX, event.clientY);
    const target = element?.closest<HTMLElement>(
      '[data-photo-url][data-photo-active="true"]',
    )?.dataset["photoUrl"];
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
    const target = dragTargetRef.current;
    draggedPhotoRef.current = undefined;
    dragTargetRef.current = undefined;
    setDraggedPhoto(undefined);
    setDragTarget(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (apply && source && target) reorder(source, target);
  };
  const save = async () => {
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
      pendingSave.current = undefined;
      onSaved(await client.get(property.id));
      setFeedback("Photo settings saved.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  if (!photos.length) return null;
  const card = (
    photo: EditablePhoto,
    index: number,
    archivedPhoto: boolean,
  ) => {
    const url = safeHttpsUrl(photo.url);
    const photoLabel = photo.roomLabel || `property photo ${String(index + 1)}`;
    return (
      <li
        key={photo.url}
        className={`property-photo${draggedPhoto === photo.url ? " is-dragging" : ""}${dragTarget === photo.url && draggedPhoto !== photo.url ? " is-drag-target" : ""}`}
        data-photo-url={photo.url}
        data-photo-active={archivedPhoto ? undefined : "true"}
      >
        <div className="property-photo-media">
          {url ? (
            <img
              src={url}
              alt={photo.roomLabel || `Property photo ${String(index + 1)}`}
              draggable={false}
            />
          ) : (
            <span>Photo unavailable</span>
          )}
          {archivedPhoto ? null : (
            <>
              <button
                type="button"
                className="photo-drag-handle"
                aria-label={`Drag ${photoLabel} to reorder`}
                title="Drag to reorder"
                disabled={saving}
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
                <span aria-hidden="true">⠿</span>
              </button>
              <label
                className="photo-check photo-check--overlay"
                title={
                  photo.brochureEligible
                    ? "Include this photo in the brochure"
                    : "This photo cannot be included in the brochure"
                }
              >
                <input
                  type="checkbox"
                  aria-label={`Include ${photoLabel} in brochure`}
                  checked={photo.includeInBrochure}
                  disabled={!photo.brochureEligible || saving}
                  onChange={(event) => {
                    update(photo.url, {
                      includeInBrochure: event.target.checked,
                    });
                  }}
                />
                <span>Brochure</span>
              </label>
            </>
          )}
        </div>
        <label>
          Room label
          <input
            value={photo.roomLabel}
            maxLength={200}
            onChange={(event) => {
              update(photo.url, { roomLabel: event.target.value });
            }}
          />
        </label>
        <div className="photo-actions">
          {archivedPhoto ? null : (
            <>
              <GhostIconButton
                type="button"
                icon="up"
                label={`Move ${photoLabel} earlier`}
                disabled={index === 0}
                onClick={() => {
                  move(photo.url, -1);
                }}
              />
              <GhostIconButton
                type="button"
                icon="down"
                label={`Move ${photoLabel} later`}
                disabled={index === active.length - 1}
                onClick={() => {
                  move(photo.url, 1);
                }}
              />
            </>
          )}
          <button
            type="button"
            className="secondary"
            onClick={() => {
              update(photo.url, {
                archived: !archivedPhoto,
                includeInBrochure: false,
              });
            }}
          >
            {archivedPhoto ? "Restore" : "Archive"}
          </button>
        </div>
      </li>
    );
  };
  return (
    <section className="property-panel">
      <div className="property-section-heading">
        <div>
          <h2>Photos</h2>
          <p>Order photos, label rooms and choose what appears in brochures.</p>
        </div>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            save().catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          Save photo settings
        </button>
      </div>
      <ul className="property-photos">
        {active.map((photo, index) => card(photo, index, false))}
      </ul>
      {archived.length ? (
        <details>
          <summary>Archived photos ({archived.length})</summary>
          <ul className="property-photos">
            {archived.map((photo, index) => card(photo, index, true))}
          </ul>
        </details>
      ) : null}
      <Status
        message={feedback}
        error={Boolean(feedback && !feedback.endsWith("saved."))}
      />
    </section>
  );
}
