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

    var isActivity: Bool {
        if case .activity = self { return true }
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
