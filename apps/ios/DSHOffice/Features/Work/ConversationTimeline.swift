import Foundation

struct TimelineAttachment: Decodable, Equatable, Identifiable {
    let kind: String
    let id: String
    let name: String?
    let mediaType: String?
    let bytes: Int?
}

struct TimelineAttribution: Decodable, Equatable {
    let propertyId: String
    let instructionId: String?
}

enum TimelineRole: String, Decodable, Equatable {
    case user
    case assistant
}

struct ConversationActivity: Equatable, Identifiable {
    enum Kind: String, Decodable {
        case thinking, webSearch, tool, subagent
    }

    enum State: String, Decodable {
        case running, completed, failed, interrupted
    }

    let id: String
    let sequence: Int
    let time: Double?
    let kind: Kind
    let state: State
    let title: String
    let detail: String?
    let summary: String?
    let durationMs: Int?

    func anchored(to first: Self) -> Self {
        Self(id: id, sequence: first.sequence, time: first.time, kind: kind, state: state,
             title: title, detail: detail ?? first.detail, summary: summary, durationMs: durationMs)
    }

    struct Payload: Decodable, Equatable, Sendable {
        let id: String
        let kind: Kind
        let state: State
        let title: String
        let detail: String?
        let summary: String?
        let durationMs: Int?

        func activity(sequence: Int, time: Double?) -> ConversationActivity {
            ConversationActivity(id: id, sequence: sequence, time: time, kind: kind, state: state,
                                 title: title, detail: detail, summary: summary, durationMs: durationMs)
        }
    }
}

enum ConversationTimelineItem: Decodable, Equatable, Identifiable {
    case message(
        sequence: Int, time: Double?, role: TimelineRole, text: String,
        textTruncated: Bool, attachments: [TimelineAttachment], hasUnsupportedContent: Bool,
        captureUnavailable: Bool = false, voiceTranscriptIncomplete: Bool = false
    )
    case result(
        sequence: Int, time: Double?, referenceId: String, filename: String,
        contentType: String, bytes: Int, digest: String, artifactVersion: Int,
        createdAt: Double, attribution: TimelineAttribution?
    )
    case activity(ConversationActivity)
    case unsupported(sequence: Int, time: Double?)

    var sequence: Int {
        switch self {
        case let .message(sequence, _, _, _, _, _, _, _, _),
             let .result(sequence, _, _, _, _, _, _, _, _, _),
             let .unsupported(sequence, _):
            sequence
        case let .activity(activity):
            activity.sequence
        }
    }

    var id: String {
        switch self {
        case let .message(sequence, _, _, _, _, _, _, _, _): "message:\(sequence)"
        case let .result(_, _, referenceId, _, _, _, _, _, _, _): "result:\(referenceId)"
        case let .activity(activity): "activity:\(activity.sequence):\(activity.id)"
        case let .unsupported(sequence, _): "unsupported:\(sequence)"
        }
    }

    var captureUnavailable: Bool {
        guard case let .message(_, _, _, _, _, _, _, unavailable, _) = self else { return true }
        return unavailable
    }

    var isOpaqueActivity: Bool {
        if case .unsupported = self { return true }
        return false
    }

    private var sortRank: Int {
        if case .result = self { return 1 }
        return 0
    }

    static func precedes(_ left: Self, _ right: Self) -> Bool {
        (left.sequence, left.sortRank, left.id) < (right.sequence, right.sortRank, right.id)
    }

    private enum CodingKeys: String, CodingKey {
        case kind, sequence, time, role, text, textTruncated, attachments, hasUnsupportedContent, captureUnavailable
        case voiceTranscriptIncomplete
        case activity
        case referenceId, filename, contentType, bytes, digest, artifactVersion, createdAt, attribution
    }

    private enum Kind: String, Decodable { case message, result, activity, unsupported }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(Kind.self, forKey: .kind) {
        case .message:
            self = try .message(
                sequence: values.decode(Int.self, forKey: .sequence),
                time: values.decodeIfPresent(Double.self, forKey: .time),
                role: values.decode(TimelineRole.self, forKey: .role),
                text: values.decode(String.self, forKey: .text),
                textTruncated: values.decode(Bool.self, forKey: .textTruncated),
                attachments: values.decode([TimelineAttachment].self, forKey: .attachments),
                hasUnsupportedContent: values.decode(Bool.self, forKey: .hasUnsupportedContent),
                captureUnavailable: values.decodeIfPresent(Bool.self, forKey: .captureUnavailable) ?? false,
                voiceTranscriptIncomplete: values.decodeIfPresent(Bool.self, forKey: .voiceTranscriptIncomplete)
                    ?? false
            )
        case .result:
            self = try .result(
                sequence: values.decode(Int.self, forKey: .sequence),
                time: values.decodeIfPresent(Double.self, forKey: .time),
                referenceId: values.decode(String.self, forKey: .referenceId),
                filename: values.decode(String.self, forKey: .filename),
                contentType: values.decode(String.self, forKey: .contentType),
                bytes: values.decode(Int.self, forKey: .bytes),
                digest: values.decode(String.self, forKey: .digest),
                artifactVersion: values.decode(Int.self, forKey: .artifactVersion),
                createdAt: values.decode(Double.self, forKey: .createdAt),
                attribution: values.decodeIfPresent(TimelineAttribution.self, forKey: .attribution)
            )
        case .activity:
            let sequence = try values.decode(Int.self, forKey: .sequence)
            let time = try values.decodeIfPresent(Double.self, forKey: .time)
            if let activity = try? values.decode(ConversationActivity.Payload.self, forKey: .activity) {
                self = .activity(activity.activity(sequence: sequence, time: time))
            } else {
                self = .unsupported(sequence: sequence, time: time)
            }
        case .unsupported:
            self = try .unsupported(
                sequence: values.decode(Int.self, forKey: .sequence),
                time: values.decodeIfPresent(Double.self, forKey: .time)
            )
        }
    }
}

enum ConversationTranscriptBlock: Identifiable {
    case item(ConversationTimelineItem, suppressedProgress: Set<ConversationWebProgress>)
    case activity([ConversationActivity])

    var id: String {
        switch self {
        case let .item(item, _): item.id
        case let .activity(items): "activity:\(items.first?.id ?? "empty")"
        }
    }

    static func group(_ items: [ConversationTimelineItem]) -> [Self] {
        var blocks: [Self] = []
        var activities: [ConversationActivity] = []
        var progress: [Int: Set<ConversationWebProgress>] = [:]
        for item in items {
            if case let .activity(activity) = item, let marker = ConversationWebProgress(activity: activity) {
                progress[activity.sequence, default: []].insert(marker)
            }
        }
        func appendActivities() {
            guard !activities.isEmpty else { return }
            blocks.append(.activity(activities))
            activities.removeAll(keepingCapacity: true)
        }
        for item in items {
            if case let .activity(activity) = item {
                activities.append(activity)
            } else {
                let suppressed = progress[item.sequence] ?? []
                if isOnlyProgress(item, suppressed: suppressed) { continue }
                appendActivities()
                blocks.append(.item(item, suppressedProgress: suppressed))
            }
        }
        appendActivities()
        return blocks
    }

    private static func isOnlyProgress(
        _ item: ConversationTimelineItem, suppressed: Set<ConversationWebProgress>
    ) -> Bool {
        guard !suppressed.isEmpty,
              case let .message(_, _, .assistant, text, false, attachments, _, _, false) = item,
              attachments.isEmpty else { return false }
        return ConversationWebProgress.remove(suppressed, from: text)
            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

enum ConversationWebProgress: Hashable, CaseIterable {
    case search, fetch

    var title: String {
        switch self {
        case .search: "Web search"
        case .fetch: "Web page fetch"
        }
    }

    init?(activity: ConversationActivity) {
        guard activity.kind == .webSearch, activity.id.hasPrefix("activity:hosted:") else { return nil }
        guard let step = Self.allCases.first(where: { $0.title == activity.title }) else { return nil }
        self = step
    }

    private var marker: String {
        switch self {
        case .search: "_Web search requested…_"
        case .fetch: "_Web page fetch requested…_"
        }
    }

    func matches(_ paragraph: String) -> Bool {
        let value = paragraph.trimmingCharacters(in: .whitespacesAndNewlines)
        return value == marker || value == marker.replacingOccurrences(of: "…", with: "...")
    }

    static func liveContent(_ text: String, isTruncated: Bool = false) -> (steps: [Self], text: String) {
        var remaining = text.drop(while: \.isWhitespace)
        var steps: [Self] = []
        while let step = allCases.first(where: { remaining.hasPrefix($0.marker) }) {
            if !steps.contains(step) { steps.append(step) }
            remaining = remaining.dropFirst(step.marker.count).drop(while: \.isWhitespace)
        }
        if !isTruncated, !remaining.isEmpty, allCases.contains(where: { $0.marker.starts(with: remaining) }) {
            return (steps, "")
        }
        return (steps, steps.isEmpty ? text : String(remaining))
    }

    static func remove(_ markers: Set<Self>, from text: String) -> String {
        guard !markers.isEmpty else { return text }
        return text.components(separatedBy: "\n\n")
            .filter { paragraph in !markers.contains { $0.matches(paragraph) } }
            .joined(separator: "\n\n")
    }
}

struct ConversationAssistantContent {
    struct Source {
        let title: String
        let url: URL
    }

    let body: String
    let sources: [Source]

    init(_ text: String) {
        let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: .newlines)
        if let heading = lines.lastIndex(where: Self.isSourceHeading) {
            let candidates = lines[(heading + 1)...].filter {
                !$0.trimmingCharacters(in: .whitespaces).isEmpty
            }
            let sourceLinks = candidates.compactMap(Self.source)
            if !sourceLinks.isEmpty, sourceLinks.count == candidates.count {
                body = lines[..<heading].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                sources = sourceLinks
                return
            }
        }
        body = text
        sources = []
    }

    static func markdown(_ text: String) -> AttributedString {
        var value = parseMarkdown(text)
        let unsafeLinks = value.runs.filter { $0.link.map { !isWebURL($0) } ?? false }.map(\.range)
        for range in unsafeLinks { value[range].link = nil }
        return value
    }

    private static func parseMarkdown(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
    }

    private static func isSourceHeading(_ line: String) -> Bool {
        let punctuation = CharacterSet(charactersIn: "#*_ :\t")
        return line.trimmingCharacters(in: punctuation).lowercased() == "sources"
    }

    private static func source(_ line: String) -> Source? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") else { return nil }
        let parsed = parseMarkdown(String(trimmed.dropFirst(2)))
        guard let url = parsed.runs.first?.link, isWebURL(url),
              parsed.runs.allSatisfy({ $0.link == url }) else { return nil }
        return Source(title: String(parsed.characters), url: url)
    }

    private static func isWebURL(_ url: URL) -> Bool {
        // Model-emitted links are only opened over HTTPS, matching
        // PropertyPhoto.secureURL; plain HTTP and other schemes are stripped.
        guard let scheme = url.scheme?.lowercased(), let host = url.host, !host.isEmpty else { return false }
        return scheme == "https"
    }
}

struct ConversationValuationBrief {
    private struct Intake: Decodable {
        struct SuppliedSubject: Decodable {
            let address: String
            let eircode: String?
            let propertyType: String?
        }
        let subject: String?
        let purpose: String
        let inspectionScope: String?
        let details: String?
        let verifiedAddress: String?
        let suppliedSubject: SuppliedSubject?
    }

    let subject: String?
    let purpose: String
    let inspectionScope: String?
    let details: String?
    let address: String?
    let eircode: String?
    let propertyType: String?

    var subtitle: String? { address ?? subject }

    static func displayTitle(_ name: String, hasBrief: Bool) -> String {
        let usesCommandName = name.split(whereSeparator: \.isWhitespace).first == "/property-valuation"
        return usesCommandName || (hasBrief && name == "New chat") ? "Property valuation" : name
    }

    init?(message: String) {
        guard message.hasPrefix("/property-valuation") else { return nil }
        let lines = message.split(whereSeparator: \.isNewline)
        guard lines.count >= 3, lines.first == "/property-valuation", let json = lines.last,
              let intake = try? JSONDecoder().decode(Intake.self, from: Data(json.utf8)),
              !intake.purpose.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        switch lines[1] {
        case "Prepare the draft property valuation report requested during my live Reagent call.":
            guard intake.subject != nil, intake.inspectionScope != nil else { return nil }
        case "Prepare a private valuation draft using the selected CRM property.":
            break
        case "Prepare a private standalone valuation draft using the supplied subject."
            + " Do not search CRM for a property.":
            guard intake.suppliedSubject != nil else { return nil }
        default:
            return nil
        }
        subject = intake.subject
        purpose = intake.purpose
        inspectionScope = intake.inspectionScope
        details = intake.details
        address = intake.verifiedAddress ?? intake.suppliedSubject?.address
        eircode = intake.suppliedSubject?.eircode
        propertyType = intake.suppliedSubject?.propertyType
    }
}
