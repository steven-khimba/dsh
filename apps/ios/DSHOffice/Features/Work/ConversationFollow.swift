import Foundation

protocol ConversationFollowing: Sendable {
    func follow(
        conversationId: String,
        receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws
}

protocol ConversationStopping: Sendable {
    func stop(conversationId: String, activeTurn: ConversationActiveTurn) async throws
}

struct ConversationActiveTurn: Decodable, Equatable, Sendable {
    let sequence: Int
    let startedAt: Double

    var isValid: Bool {
        (0..<50_000).contains(sequence) && startedAt.isFinite && startedAt >= 0
            && startedAt <= 9_007_199_254_740_991 && startedAt == startedAt.rounded(.towardZero)
    }
}

enum ConversationStreamError: Error {
    case invalidFrame
    case discontinuity
    case updateRequired
}

struct ConversationStreamFrame: Decodable, Sendable {
    enum Kind: String, Decodable, Sendable { case snapshot, durable, assistant }
    enum Operation: String, Decodable, Sendable { case append, replace }
    enum Phase: String, Decodable, Sendable { case start, delta, end }
    enum Outcome: String, Decodable, Sendable { case committed, abandoned }
    enum ActiveTurnUpdate: Equatable, Sendable {
        case unchanged
        case set(ConversationActiveTurn?)
    }

    enum ActivityUpdate: Equatable, Sendable {
        case unchanged
        case set(ConversationActivity.Payload?)
    }

    struct Replacement: Decodable, Sendable {
        let startSequence: Int
        let endSequence: Int
    }

    struct Assistant: Decodable, Equatable, Sendable {
        let attemptId: String
        let startedAfterSequence: Int
        var text: String
        var textTruncated: Bool
        var activity: ConversationActivity.Payload?
    }

    let type: Kind
    let epoch: String
    let revision: Int
    let conversationId: String?
    let cursor: Int?
    let hasMore: Bool?
    let nextBefore: Int?
    let items: [ConversationTimelineItem]?
    let operation: Operation?
    let replace: Replacement?
    let assistant: Assistant?
    let phase: Phase?
    let attemptId: String?
    let startedAfterSequence: Int?
    let text: String?
    let truncated: Bool?
    let outcome: Outcome?
    let sequence: Int?
    let activeTurnUpdate: ActiveTurnUpdate
    let activityUpdate: ActivityUpdate

    private enum CodingKeys: String, CodingKey {
        case type, epoch, revision, conversationId, cursor, hasMore, nextBefore, items, operation, replace,
             assistant, phase, attemptId, startedAfterSequence, text, truncated, outcome, sequence, activeTurn, activity
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        type = try values.decode(Kind.self, forKey: .type)
        epoch = try values.decode(String.self, forKey: .epoch)
        revision = try values.decode(Int.self, forKey: .revision)
        conversationId = try values.decodeIfPresent(String.self, forKey: .conversationId)
        cursor = try values.decodeIfPresent(Int.self, forKey: .cursor)
        hasMore = try values.decodeIfPresent(Bool.self, forKey: .hasMore)
        nextBefore = try values.decodeIfPresent(Int.self, forKey: .nextBefore)
        items = try values.decodeIfPresent([ConversationTimelineItem].self, forKey: .items)
        operation = try values.decodeIfPresent(Operation.self, forKey: .operation)
        replace = try values.decodeIfPresent(Replacement.self, forKey: .replace)
        assistant = try values.decodeIfPresent(Assistant.self, forKey: .assistant)
        phase = try values.decodeIfPresent(Phase.self, forKey: .phase)
        attemptId = try values.decodeIfPresent(String.self, forKey: .attemptId)
        startedAfterSequence = try values.decodeIfPresent(Int.self, forKey: .startedAfterSequence)
        text = try values.decodeIfPresent(String.self, forKey: .text)
        truncated = try values.decodeIfPresent(Bool.self, forKey: .truncated)
        outcome = try values.decodeIfPresent(Outcome.self, forKey: .outcome)
        sequence = try values.decodeIfPresent(Int.self, forKey: .sequence)
        if values.contains(.activeTurn) {
            activeTurnUpdate = .set(try values.decodeIfPresent(ConversationActiveTurn.self, forKey: .activeTurn))
        } else {
            activeTurnUpdate = .unchanged
        }
        if values.contains(.activity) {
            activityUpdate = .set(try values.decodeIfPresent(ConversationActivity.Payload.self, forKey: .activity))
        } else {
            activityUpdate = .unchanged
        }
    }
}

// The owner sends bounded event names and JSON data, terminated by a blank SSE line.
struct ConversationSSEDecoder {
    private let maximumFrameBytes = 3 * 1024 * 1024
    private var line = Data()
    private var payload = Data()
    private var event: ConversationStreamFrame.Kind?
    private var frameBytes = 0

    mutating func push(_ byte: UInt8) throws -> ConversationStreamFrame? {
        frameBytes += 1
        guard frameBytes <= maximumFrameBytes else { throw ConversationStreamError.invalidFrame }
        guard byte == 10 else {
            line.append(byte)
            return nil
        }
        if line.last == 13 { line.removeLast() }
        defer { line.removeAll(keepingCapacity: true) }

        if line.isEmpty { return try takeFrame() }
        if line.first == 58 { return nil }
        guard let colon = line.firstIndex(of: 58) else { throw ConversationStreamError.invalidFrame }
        let name = String(decoding: line[..<colon], as: UTF8.self)
        var value = line[line.index(after: colon)...]
        if value.first == 32 { value = value.dropFirst() }
        switch name {
        case "event":
            guard event == nil else { throw ConversationStreamError.invalidFrame }
            guard let kind = ConversationStreamFrame.Kind(rawValue: String(decoding: value, as: UTF8.self)) else {
                throw ConversationStreamError.updateRequired
            }
            event = kind
        case "data":
            if !payload.isEmpty { payload.append(10) }
            payload.append(contentsOf: value)
        default:
            throw ConversationStreamError.updateRequired
        }
        return nil
    }

    private mutating func takeFrame() throws -> ConversationStreamFrame? {
        defer {
            frameBytes = 0
            payload.removeAll(keepingCapacity: true)
            event = nil
        }
        if event == nil, payload.isEmpty { return nil }
        guard let event, !payload.isEmpty,
              let frame = try? JSONDecoder().decode(ConversationStreamFrame.self, from: payload),
              frame.type == event else { throw ConversationStreamError.invalidFrame }
        return frame
    }
}

struct ConversationFollowState {
    private static let maximumAssistantUnits = 128_000
    private static let maximumLiveItems = 512

    let epoch: String
    private(set) var revision: Int
    private(set) var cursor: Int
    private(set) var nextBefore: Int?
    private(set) var items: [ConversationTimelineItem]
    private(set) var assistant: ConversationStreamFrame.Assistant?
    private(set) var activeTurn: ConversationActiveTurn?
    private var replacements: [ClosedRange<Int>] = []

    var liveActivity: ConversationActivity? {
        guard let assistant, let activity = assistant.activity else { return nil }
        return activity.activity(sequence: assistant.startedAfterSequence + 1, time: nil)
    }

    init(conversationId: String, snapshot: ConversationStreamFrame) throws {
        guard snapshot.type == .snapshot, snapshot.conversationId == conversationId, snapshot.revision == 1,
              !snapshot.epoch.isEmpty, snapshot.epoch.utf8.count <= 256,
              let cursor = snapshot.cursor, cursor >= -1,
              let hasMore = snapshot.hasMore,
              let items = snapshot.items, items.count <= 4_000,
              items.allSatisfy({ $0.sequence >= 0 && $0.sequence <= cursor }) else {
            throw ConversationStreamError.invalidFrame
        }
        if hasMore {
            guard let before = snapshot.nextBefore, before > 0, before <= cursor,
                  items.allSatisfy({ $0.sequence >= before }) else { throw ConversationStreamError.invalidFrame }
        } else if snapshot.nextBefore != nil {
            throw ConversationStreamError.invalidFrame
        }
        if let assistant = snapshot.assistant {
            guard !assistant.attemptId.isEmpty, assistant.startedAfterSequence >= -1,
                  assistant.startedAfterSequence <= cursor,
                  assistant.text.utf16.count <= Self.maximumAssistantUnits else {
                throw ConversationStreamError.invalidFrame
            }
        }
        if case let .set(activeTurn?) = snapshot.activeTurnUpdate {
            guard activeTurn.isValid, activeTurn.sequence <= cursor else { throw ConversationStreamError.invalidFrame }
            self.activeTurn = activeTurn
        }
        epoch = snapshot.epoch
        revision = snapshot.revision
        self.cursor = cursor
        nextBefore = snapshot.nextBefore
        self.items = []
        assistant = snapshot.assistant
        merge(items)
        trimLiveWindow()
    }

    mutating func apply(_ frame: ConversationStreamFrame) throws {
        guard frame.epoch == epoch, revision < Int.max, frame.revision == revision + 1 else {
            throw ConversationStreamError.discontinuity
        }
        switch frame.type {
        case .snapshot: throw ConversationStreamError.discontinuity
        case .durable: try applyDurable(frame)
        case .assistant:
            guard frame.activeTurnUpdate == .unchanged else { throw ConversationStreamError.invalidFrame }
            try applyAssistant(frame)
        }
        revision = frame.revision
    }

    mutating func prepend(_ page: ConversationHistoryPage, before: Int) throws {
        guard nextBefore == before, page.items.allSatisfy({ $0.sequence >= 0 && $0.sequence < before }),
              page.nextBefore.map({ $0 > 0 && $0 < before }) ?? true else {
            throw ConversationStreamError.discontinuity
        }
        let currentIDs = Set(items.map(\.id))
        let allowed = page.items.filter { older in
            !currentIDs.contains(older.id) && !replacements.contains { $0.contains(older.sequence) }
        }
        merge(allowed)
        nextBefore = page.nextBefore
    }

    private mutating func applyDurable(_ frame: ConversationStreamFrame) throws {
        guard let nextCursor = frame.cursor, nextCursor > cursor,
              let items = frame.items, items.count <= Self.maximumLiveItems,
              items.allSatisfy({ $0.sequence == nextCursor }),
              let operation = frame.operation,
              !items.isEmpty || (operation == .append && frame.activeTurnUpdate != .unchanged) else {
            throw ConversationStreamError.invalidFrame
        }
        if case let .set(turn?) = frame.activeTurnUpdate, !turn.isValid || turn.sequence != nextCursor {
            throw ConversationStreamError.invalidFrame
        }
        if operation == .replace {
            guard let range = frame.replace, range.startSequence >= 0,
                  range.startSequence <= range.endSequence, range.endSequence < nextCursor else {
                throw ConversationStreamError.invalidFrame
            }
            guard replacements.count < Self.maximumLiveItems else { throw ConversationStreamError.discontinuity }
            let sequences = range.startSequence ... range.endSequence
            replacements.append(sequences)
            self.items.removeAll { sequences.contains($0.sequence) }
        } else if frame.replace != nil {
            throw ConversationStreamError.invalidFrame
        }
        merge(items)
        trimLiveWindow()
        cursor = nextCursor
        if case let .set(turn) = frame.activeTurnUpdate { activeTurn = turn }
    }

    private mutating func trimLiveWindow() {
        guard items.count > Self.maximumLiveItems else { return }
        let boundary = items[items.count - Self.maximumLiveItems].sequence
        guard boundary > 0 else { return }
        items.removeAll { $0.sequence < boundary }
        nextBefore = boundary
    }

    private mutating func applyAssistant(_ frame: ConversationStreamFrame) throws {
        guard let phase = frame.phase, let attemptId = frame.attemptId,
              !attemptId.isEmpty, attemptId.utf8.count <= 1024 else { throw ConversationStreamError.invalidFrame }
        if phase == .start {
            guard let start = frame.startedAfterSequence, (-1...50_000).contains(start) else {
                throw ConversationStreamError.invalidFrame
            }
            assistant = .init(attemptId: attemptId, startedAfterSequence: start, text: "", textTruncated: false)
            return
        }
        guard var current = assistant, current.attemptId == attemptId else {
            throw ConversationStreamError.discontinuity
        }
        switch phase {
        case .start: return
        case .delta:
            guard let text = frame.text, let truncated = frame.truncated,
                  text.utf16.count <= 8_192,
                  current.text.utf16.count + text.utf16.count <= Self.maximumAssistantUnits,
                  truncated || !current.textTruncated else { throw ConversationStreamError.invalidFrame }
            current.text += text
            current.textTruncated = truncated
            if case let .set(activity) = frame.activityUpdate { current.activity = activity }
            assistant = current
        case .end:
            guard let outcome = frame.outcome,
                  outcome == .committed ? (frame.sequence ?? -1) > current.startedAfterSequence : frame.sequence == nil
            else { throw ConversationStreamError.invalidFrame }
            assistant = nil
        }
    }

    private mutating func merge(_ incoming: [ConversationTimelineItem]) {
        var byID = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
        for item in incoming { byID[item.id] = item }
        items = byID.values.sorted(by: ConversationTimelineItem.precedes)
    }
}
