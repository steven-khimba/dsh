export function VisibilityBadge({
  visibility,
}: {
  readonly visibility: "shared" | "private";
}) {
  const shared = visibility === "shared";
  return (
    <span className={`visibility-badge visibility-badge--${visibility}`}>
      <span aria-hidden="true" className="visibility-badge__dot" />
      {shared ? "Shared with agency" : "Private to you"}
    </span>
  );
}
