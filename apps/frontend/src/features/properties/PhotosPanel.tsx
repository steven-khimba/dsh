import { useRef, useState } from "react";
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
  const move = (url: string, change: -1 | 1) => {
    setPhotos((current) => {
      const index = current.findIndex((photo) => photo.url === url);
      const target = index + change;
      if (
        index < 0 ||
        target < 0 ||
        target >= current.length ||
        current[target]?.archived
      )
        return current;
      const next = [...current];
      const item = next[index];
      if (!item) return current;
      next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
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
      <li key={photo.url} className="property-photo">
        <div>
          {url ? (
            <img
              src={url}
              alt={photo.roomLabel || `Property photo ${String(index + 1)}`}
            />
          ) : (
            <span>Photo unavailable</span>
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
        {archivedPhoto ? null : (
          <label className="photo-check">
            <input
              type="checkbox"
              checked={photo.includeInBrochure}
              disabled={!photo.brochureEligible}
              onChange={(event) => {
                update(photo.url, { includeInBrochure: event.target.checked });
              }}
            />
            Include in brochure
          </label>
        )}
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
