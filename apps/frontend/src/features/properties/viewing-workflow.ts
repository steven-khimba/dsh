import type {
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
  WorkRecord,
} from "../../adapters/property-client.js";

const DUBLIN_TIME_ZONE = "Europe/Dublin";
const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u;
const dublinFormatter = new Intl.DateTimeFormat("en-IE", {
  timeZone: DUBLIN_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function objectValue(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function requiredString(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(message);
  return value;
}

function requiredBoolean(value: unknown, message: string): boolean {
  if (typeof value !== "boolean") throw new Error(message);
  return value;
}

function requiredInstant(value: unknown, message: string): string {
  const instant = requiredString(value, message);
  if (!Number.isFinite(Date.parse(instant))) throw new Error(message);
  return instant;
}

function dublinWallTime(instant: number): string {
  const parts = new Map(
    dublinFormatter
      .formatToParts(new Date(instant))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.get("year") ?? ""}-${parts.get("month") ?? ""}-${parts.get("day") ?? ""}T${parts.get("hour") ?? ""}:${parts.get("minute") ?? ""}`;
}

export function currentDublinDateTimeInput(instant: number = Date.now()): string {
  return dublinWallTime(instant);
}

export function dublinEndDateTimeInput(startAt: string, minutes = 30): string {
  const instant = Date.parse(dublinDateTimeIso(startAt));
  if (!Number.isFinite(instant)) throw new RangeError("Choose a valid Dublin start time.");
  return dublinWallTime(instant + minutes * 60_000);
}

/** Convert an explicit Dublin wall time to one unambiguous instant. */
export function dublinDateTimeIso(value: string): string {
  const match = WALL_TIME.exec(value);
  if (!match) throw new RangeError("Choose a valid Dublin date and time.");
  const year = Number(match[1] ?? Number.NaN);
  const month = Number(match[2] ?? Number.NaN);
  const day = Number(match[3] ?? Number.NaN);
  const hour = Number(match[4] ?? Number.NaN);
  const minute = Number(match[5] ?? Number.NaN);
  const wallClock = Date.UTC(year, month - 1, day, hour, minute);
  const canonical = new Date(wallClock);
  if (
    canonical.getUTCFullYear() !== year ||
    canonical.getUTCMonth() !== month - 1 ||
    canonical.getUTCDate() !== day ||
    canonical.getUTCHours() !== hour ||
    canonical.getUTCMinutes() !== minute
  ) {
    throw new RangeError("Choose a valid Dublin date and time.");
  }
  const matches: number[] = [];
  for (let offsetMinutes = -120; offsetMinutes <= 120; offsetMinutes += 15) {
    const candidate = wallClock - offsetMinutes * 60_000;
    if (dublinWallTime(candidate) === value) matches.push(candidate);
  }
  if (matches.length !== 1) {
    throw new RangeError(
      matches.length === 0
        ? "That time does not exist in Dublin because the clocks change then."
        : "That time occurs twice in Dublin because the clocks change then. Choose another time.",
    );
  }
  const instant = matches[0];
  if (instant === undefined) throw new RangeError("Choose a valid Dublin date and time.");
  return new Date(instant).toISOString();
}

export function proposedOpenViewingInput(input: {
  readonly propertyId: string;
  readonly instruction: PropertyInstruction;
  readonly startAt: string;
  readonly endAt: string;
  readonly location: string;
}): JsonRecord {
  const assignedAgentId = requiredString(
    input.instruction.data["assignedAgentId"],
    "The selected instruction has no assigned agent.",
  );
  if (Date.parse(input.endAt) <= Date.parse(input.startAt)) {
    throw new RangeError("The viewing end must be after its start.");
  }
  return {
    kind: "viewing",
    data: {
      propertyId: input.propertyId,
      instructionId: input.instruction.id,
      assignedAgentId,
      startAt: input.startAt,
      endAt: input.endAt,
      timezone: DUBLIN_TIME_ZONE,
      location: input.location.trim() || null,
      groupOrOpenViewing: true,
      attendees: [],
      followUp: null,
      status: "proposed",
    },
  };
}

export interface ViewingCalendarOption {
  readonly connectionId: string;
  readonly provider: "google" | "microsoft";
  readonly calendarId: string;
  readonly label: string;
}

export function createdViewingRecord(
  value: unknown,
  input: JsonRecord,
): WorkRecord {
  const result = objectValue(value);
  const data = objectValue(result?.["data"]);
  const id = requiredString(result?.["id"], "The CRM did not return the new viewing.");
  const revision = result?.["revision"];
  const updatedAt = requiredString(
    result?.["updatedAt"],
    "The CRM did not return the new viewing.",
  );
  if (
    result?.["kind"] !== "viewing" ||
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    data === undefined ||
    objectValue(input["data"])?.["startAt"] !== data["startAt"] ||
    objectValue(input["data"])?.["endAt"] !== data["endAt"]
  ) throw new Error("The CRM did not return the created viewing.");
  return { id, revision, kind: "viewing", updatedAt, data };
}

export function viewingCalendarOptions(value: unknown): readonly ViewingCalendarOption[] {
  const result = objectValue(value);
  const connections = result?.["connections"];
  if (!Array.isArray(connections)) {
    throw new Error("The CRM returned invalid calendar connections.");
  }
  const options = connections.flatMap((value): Omit<ViewingCalendarOption, "label">[] => {
    const connection = objectValue(value);
    const provider = connection?.["provider"];
    const capabilities = connection?.["capabilities"];
    const calendarIds = connection?.["calendarIds"];
    if (
      !connection ||
      connection["status"] !== "connected" ||
      (provider !== "google" && provider !== "microsoft") ||
      !Array.isArray(capabilities) ||
      !capabilities.includes("calendar.write") ||
      !Array.isArray(calendarIds)
    ) return [];
    const connectionId = requiredString(
      connection["id"],
      "The CRM returned an invalid calendar connection.",
    );
    return [...new Set(calendarIds)].flatMap((calendarId) =>
      typeof calendarId === "string" && calendarId.length > 0
        ? [{ connectionId, provider, calendarId }]
        : [],
    );
  });
  const baseLabel = (option: Omit<ViewingCalendarOption, "label">) =>
    `${option.provider === "google" ? "Google" : "Microsoft"} · ${option.calendarId}`;
  const labelCounts = new Map<string, number>();
  for (const option of options) {
    const label = baseLabel(option);
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  return options.map((option) => {
    const label = baseLabel(option);
    return {
      ...option,
      label: (labelCounts.get(label) ?? 0) > 1
        ? `${label} · connection ${option.connectionId}`
        : label,
    };
  });
}

const calendarOptionsByClient = new WeakMap<
  PropertyClient,
  Promise<readonly ViewingCalendarOption[]>
>();

export function loadViewingCalendarOptions(
  client: PropertyClient,
): Promise<readonly ViewingCalendarOption[]> {
  const existing = calendarOptionsByClient.get(client);
  if (existing) return existing;
  const request = Promise.resolve()
    .then(() => client.mutate("integration.connection.status", {}))
    .then(viewingCalendarOptions);
  calendarOptionsByClient.set(client, request);
  void request.then(
    () => {
      if (calendarOptionsByClient.get(client) === request) calendarOptionsByClient.delete(client);
    },
    () => {
      if (calendarOptionsByClient.get(client) === request) calendarOptionsByClient.delete(client);
    },
  );
  return request;
}

export function viewingCalendarProposalInput(
  record: WorkRecord,
  option: ViewingCalendarOption,
  propertyTitle: string,
): JsonRecord {
  const startAt = requiredString(record.data["startAt"], "The viewing has no start time.");
  const endAt = requiredString(record.data["endAt"], "The viewing has no end time.");
  if (record.kind !== "viewing" || record.data["status"] !== "proposed") {
    throw new Error("Only a proposed viewing can be booked in a calendar.");
  }
  return {
    action: "create",
    appointmentId: record.id,
    organiser: {
      provider: option.provider,
      connectionId: option.connectionId,
      calendarId: option.calendarId,
    },
    title: `Open viewing — ${propertyTitle}`,
    location:
      typeof record.data["location"] === "string"
        ? record.data["location"]
        : undefined,
    start: startAt,
    end: endAt,
    timezone: DUBLIN_TIME_ZONE,
    attendees: [],
    appointmentRevision: record.revision,
    participantRevisions: {},
  };
}

export interface ViewingCalendarProposal {
  readonly proposalId: string;
  readonly expiresAt: string;
  readonly preview: {
    readonly organiser: ViewingCalendarOption;
    readonly title: string;
    readonly location: string | null;
    readonly start: string;
    readonly end: string;
    readonly attendeeCount: number;
    readonly notificationRecipients: readonly string[];
    readonly externalNotifications: boolean;
    readonly notificationBehaviour: string;
  };
}

export function viewingCalendarProposal(
  value: unknown,
  expectedOrganiser: ViewingCalendarOption,
): ViewingCalendarProposal {
  const message = "The CRM returned an invalid calendar proposal.";
  const result = objectValue(value);
  const preview = objectValue(result?.["preview"]);
  const organiser = objectValue(preview?.["organiser"]);
  const provider = organiser?.["provider"];
  const connectionId = requiredString(organiser?.["connectionId"], message);
  const calendarId = requiredString(organiser?.["calendarId"], message);
  if (
    preview?.["action"] !== "create" ||
    (provider !== "google" && provider !== "microsoft") ||
    provider !== expectedOrganiser.provider ||
    connectionId !== expectedOrganiser.connectionId ||
    calendarId !== expectedOrganiser.calendarId ||
    preview["timezone"] !== DUBLIN_TIME_ZONE
  ) throw new Error(message);
  const start = requiredInstant(preview["start"], message);
  const end = requiredInstant(preview["end"], message);
  if (Date.parse(end) <= Date.parse(start)) throw new Error(message);
  const attendees = preview["attendees"];
  const recipientValues = preview["notificationRecipients"];
  if (!Array.isArray(attendees) || !Array.isArray(recipientValues)) throw new Error(message);
  const notificationRecipients = recipientValues.map((recipient) =>
    requiredString(recipient, message));
  const externalNotifications = requiredBoolean(preview["externalNotifications"], message);
  // Group/open viewings are intentionally published separately. This booking
  // workflow must never become an invitation-sending side door.
  if (attendees.length > 0 || notificationRecipients.length > 0 || externalNotifications) {
    throw new Error("The CRM calendar proposal unexpectedly includes invitation recipients.");
  }
  const location = preview["location"];
  if (location !== undefined && location !== null && typeof location !== "string") {
    throw new Error(message);
  }
  return {
    proposalId: requiredString(result?.["proposalId"], message),
    expiresAt: requiredInstant(result?.["expiresAt"], message),
    preview: {
      organiser: expectedOrganiser,
      title: requiredString(preview["title"], message),
      location: typeof location === "string" ? location : null,
      start,
      end,
      attendeeCount: attendees.length,
      notificationRecipients,
      externalNotifications,
      notificationBehaviour: requiredString(preview["notificationBehaviour"], message),
    },
  };
}

const dublinDisplayFormatter = new Intl.DateTimeFormat("en-IE", {
  timeZone: DUBLIN_TIME_ZONE,
  dateStyle: "medium",
  timeStyle: "short",
});

export function formatDublinInstant(value: string): string {
  return `${dublinDisplayFormatter.format(new Date(requiredInstant(
    value,
    "The CRM returned an invalid calendar time.",
  )))} Dublin time`;
}
