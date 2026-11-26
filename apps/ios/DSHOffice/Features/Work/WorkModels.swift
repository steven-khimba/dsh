import Foundation
import Observation

struct ConversationSummary: Decodable, Hashable, Identifiable {
    let id: String
    let title: String
    let createdAt: Double
    let eventCount: Int
    let revision: String

    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed == "Untitled conversation" ? "New chat" : trimmed
    }
}

struct ConversationPage: Decodable, Equatable {
    let items: [ConversationSummary]
    let nextCursor: String?
}

protocol ConversationServing: Sendable {
    func conversations(cursor: String?) async throws -> ConversationPage
}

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
    case unsupported(sequence: Int, time: Double?)

    var sequence: Int {
        switch self {
        case let .message(sequence, _, _, _, _, _, _, _, _),
             let .result(sequence, _, _, _, _, _, _, _, _, _),
             let .unsupported(sequence, _):
            sequence
        }
    }

    var id: String {
        switch self {
        case let .message(sequence, _, _, _, _, _, _, _, _): "message:\(sequence)"
        case let .result(_, _, referenceId, _, _, _, _, _, _, _): "result:\(referenceId)"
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
        case referenceId, filename, contentType, bytes, digest, artifactVersion, createdAt, attribution
    }

    private enum Kind: String, Decodable { case message, result, unsupported }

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
        case .unsupported:
            self = try .unsupported(
                sequence: values.decode(Int.self, forKey: .sequence),
                time: values.decodeIfPresent(Double.self, forKey: .time)
            )
        }
    }
}

struct ConversationHistoryPage: Decodable, Equatable {
    let conversationId: String
    let revision: String
    let eventCount: Int
    let items: [ConversationTimelineItem]
    let nextBefore: Int?
    let richParity: String
}

protocol ConversationHistoryServing: Sendable {
    func history(conversationId: String, before: Int?) async throws -> ConversationHistoryPage
}

#if DEBUG
    actor FixtureConversationRepository: ConversationServing, ConversationHistoryServing, ConversationCreating,
        ConversationDeleting, ConversationRenaming, ConversationForking {
        private var attemptedCreation: Data?
        private let newConversationID = "ios-" + String(repeating: "a", count: 43)
        private var fixtureConversations = [
            ConversationSummary(
                id: "conversation-1", title: "Preparing the campaign",
                createdAt: 1_795_521_600_000, eventCount: 3, revision: "3"
            ),
            ConversationSummary(
                id: "conversation-2", title: "Vendor follow-up",
                createdAt: 1_795_518_000_000, eventCount: 2, revision: "2"
            ),
            ConversationSummary(
                id: "conversation-3", title: "Viewing notes",
                createdAt: 1_795_514_400_000, eventCount: 4, revision: "4"
            ),
            ConversationSummary(
                id: "conversation-4", title: "Quarterly vendor update",
                createdAt: 1_795_510_800_000, eventCount: 2, revision: "2"
            ),
        ]

        func createConversation(requestBody: Data) async throws -> ConversationSummary {
            guard let attemptedCreation else {
                self.attemptedCreation = requestBody
                try await Task.sleep(for: .seconds(3))
                throw APIClientError.http(status: 503)
            }
            guard attemptedCreation == requestBody else { throw APIClientError.http(status: 409) }
            return ConversationSummary(
                id: newConversationID, title: "Untitled conversation",
                createdAt: 1_795_521_600_000, eventCount: 0, revision: "0"
            )
        }

        func conversations(cursor _: String?) async throws -> ConversationPage {
            ConversationPage(items: fixtureConversations, nextCursor: nil)
        }

        func deleteConversation(id: String, requestBody _: Data) async throws {
            guard fixtureConversations.contains(where: { $0.id == id }) else {
                throw APIClientError.invalidResponse
            }
            fixtureConversations.removeAll { $0.id == id }
        }

        func renameConversation(id: String, requestBody: Data) async throws -> ConversationRenameReceipt {
            guard let index = fixtureConversations.firstIndex(where: { $0.id == id }),
                  let body = try JSONSerialization.jsonObject(with: requestBody) as? [String: String],
                  let title = body["title"], let revision = Int(fixtureConversations[index].revision) else {
                throw APIClientError.invalidResponse
            }
            let nextRevision = String(revision + 1)
            let current = fixtureConversations[index]
            fixtureConversations[index] = ConversationSummary(
                id: current.id, title: title, createdAt: current.createdAt,
                eventCount: revision + 1, revision: nextRevision
            )
            return ConversationRenameReceipt(id: id, title: title, revision: nextRevision)
        }

        func forkConversation(sourceID: String, requestBody _: Data) async throws -> ConversationSummary {
            guard let source = fixtureConversations.first(where: { $0.id == sourceID }) else {
                throw APIClientError.invalidResponse
            }
            let fork = ConversationSummary(
                id: "ios-" + String(repeating: "f", count: 43), title: "Fork of \(source.title)",
                createdAt: source.createdAt + 1, eventCount: source.eventCount, revision: source.revision
            )
            fixtureConversations.insert(fork, at: 0)
            return fork
        }

        func history(conversationId: String, before _: Int?) async throws -> ConversationHistoryPage {
            if conversationId == newConversationID {
                return ConversationHistoryPage(
                    conversationId: conversationId, revision: "0", eventCount: 0,
                    items: [], nextBefore: nil, richParity: "partial"
                )
            }
            let isPartialVoice = conversationId == "conversation-3"
            return ConversationHistoryPage(
                conversationId: conversationId,
                revision: fixtureConversations.first(where: { $0.id == conversationId })?.revision ?? "0",
                eventCount: fixtureConversations.first(where: { $0.id == conversationId })?.eventCount ?? 0,
                items: [
                    .message(
                        sequence: 1,
                        time: 1_795_521_600_000,
                        role: .user,
                        text: "Prepare the campaign summary.",
                        textTruncated: false,
                        attachments: [],
                        hasUnsupportedContent: false
                    ),
                    .message(
                        sequence: 2,
                        time: 1_795_521_660_000,
                        role: .assistant,
                        text: isPartialVoice ? "What’s the valuation for, and" : "The summary is ready for review.",
                        textTruncated: false,
                        attachments: [],
                        hasUnsupportedContent: true,
                        voiceTranscriptIncomplete: isPartialVoice
                    ),
                ],
                nextBefore: nil,
                richParity: "partial"
            )
        }
    }
#endif

@MainActor
@Observable
final class ConversationHistoryModel {
    private let repository: any ConversationHistoryServing
    private(set) var conversation: ConversationSummary
    private(set) var items: [ConversationTimelineItem] = []
    private(set) var nextBefore: Int?
    private(set) var revision: String?
    private(set) var eventCount = 0
    private(set) var isLoading = false
    private(set) var hasLoaded = false
    private(set) var failure: String?
    private(set) var followNotice: String?
    private(set) var followState: ConversationFollowState?
    private(set) var isAccessUnavailable = false
    private(set) var isStoppingResponse = false
    private(set) var stopNotice: String?
    private(set) var followRefreshID = UUID()
    private var suppressedStop: ConversationActiveTurn?
    private var followLease: UUID?
    private var generation = 0

    var displayedItems: [ConversationTimelineItem] { followState?.items ?? items }
    var transcriptItems: [ConversationTimelineItem] { displayedItems.filter { !$0.isOpaqueActivity } }
    var displayedBefore: Int? {
        guard let followState else { return nextBefore }
        return followState.nextBefore
    }

    var hasUnavailableTranscriptTail: Bool {
        guard followState?.activeTurn == nil, followState?.assistant == nil,
              displayedItems.last?.isOpaqueActivity == true else { return false }
        guard let lastVisible = transcriptItems.last else { return true }
        if case .message(_, _, .user, _, _, _, _, _, _) = lastVisible { return true }
        return false
    }

    var canPresentQueue: Bool {
        !isAccessUnavailable && repository is any ConversationQueueServing
    }

    var webConversationURL: URL? {
        guard !isAccessUnavailable, let provider = repository as? any ConversationWebLinkProviding else { return nil }
        return provider.webConversationURL(id: conversation.id)
    }

    func makeConversationQueueModel() -> ConversationQueueModel? {
        guard canPresentQueue, let queue = repository as? any ConversationQueueServing else { return nil }
        return ConversationQueueModel(conversationID: conversation.id, repository: queue)
    }

    var stoppableTurn: ConversationActiveTurn? {
        guard repository is any ConversationStopping, followLease != nil, !isAccessUnavailable,
              let turn = followState?.activeTurn, turn != suppressedStop else { return nil }
        return turn
    }

    init(conversation: ConversationSummary, repository: any ConversationHistoryServing) {
        self.conversation = conversation
        self.repository = repository
    }

    func load(reset: Bool = true) async {
        guard !isLoading, !isAccessUnavailable else { return }
        let livePage = reset ? nil : followState
        let before = reset ? nil : displayedBefore
        if !reset, before == nil { return }
        let requestGeneration = generation
        let conversationId = conversation.id
        isLoading = true
        failure = nil
        defer {
            if generation == requestGeneration { isLoading = false }
        }
        do {
            let page = try await repository.history(
                conversationId: conversationId,
                before: before
            )
            guard generation == requestGeneration else { return }
            guard page.conversationId == conversationId else { throw ConversationHistoryError.wrongConversation }
            if let livePage, let before {
                guard followState?.epoch == livePage.epoch, followState?.cursor == livePage.cursor else { return }
                try followState?.prepend(page, before: before)
            } else {
                storeHistoryPage(page, reset: reset)
            }
            revision = page.revision
            eventCount = page.eventCount
            hasLoaded = true
        } catch {
            guard generation == requestGeneration else { return }
            if Self.isAccessFailure(error) {
                markFollowUnavailable(featureErrorMessage(error, fallback: "This conversation is unavailable."))
                return
            }
            failure = featureErrorMessage(error, fallback: "Conversation history could not be loaded.")
        }
    }

    private func storeHistoryPage(_ page: ConversationHistoryPage, reset: Bool) {
        if reset {
            items = page.items
        } else {
            let existing = Set(items.map(\.id))
            items.append(contentsOf: page.items.filter { !existing.contains($0.id) })
        }
        items.sort(by: ConversationTimelineItem.precedes)
        nextBefore = page.nextBefore
    }

    func followWhileActive() async {
        guard let source = repository as? any ConversationFollowing, !isAccessUnavailable else { return }
        let lease = UUID()
        let conversationId = conversation.id
        followLease = lease
        followState = nil
        defer {
            if followLease == lease {
                followState = nil
                followLease = nil
            }
        }
        var delay = 1
        while !Task.isCancelled, followLease == lease {
            let openedAt = ContinuousClock.now
            do {
                try await source.follow(conversationId: conversationId) { [weak self] frame in
                    guard let self, self.followLease == lease, !Task.isCancelled else { throw CancellationError() }
                    try self.receive(frame, conversationId: conversationId)
                }
            } catch {
                if Task.isCancelled || followLease != lease { return }
                if stopFollowing(for: error) { return }
            }
            if followLease != lease || Task.isCancelled { return }
            if openedAt.duration(to: .now) > .seconds(15), followState != nil { delay = 1 }
            followState = nil
            followNotice = "Reconnecting to live updates…"
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            delay = min(15, delay * 2)
        }
    }

    private func receive(_ frame: ConversationStreamFrame, conversationId: String) throws {
        if followState != nil {
            try followState?.apply(frame)
        } else {
            followState = try ConversationFollowState(conversationId: conversationId, snapshot: frame)
        }
        if frame.activeTurnUpdate == .set(nil) { suppressedStop = nil }
        followNotice = nil
    }

    func stopResponse(_ turn: ConversationActiveTurn) async {
        guard !isStoppingResponse, stoppableTurn == turn,
              let control = repository as? any ConversationStopping else { return }
        let requestGeneration = generation
        isStoppingResponse = true
        stopNotice = nil
        defer {
            if generation == requestGeneration { isStoppingResponse = false }
        }
        do {
            try await control.stop(conversationId: conversation.id, activeTurn: turn)
            guard generation == requestGeneration else { return }
            suppressedStop = turn
        } catch {
            guard generation == requestGeneration else { return }
            requireFreshFollowAfterStop(error, rejectedTurn: turn)
        }
    }

    private func requireFreshFollowAfterStop(_ error: Error, rejectedTurn: ConversationActiveTurn) {
        followLease = nil
        followState = nil
        followRefreshID = UUID()
        if case let APIClientError.server(409, envelope) = error {
            if envelope.code == "workspace_changed" {
                markFollowUnavailable("Your workspace changed. Reopen the conversation to check its current response.")
                return
            }
            if envelope.code == "turn_changed" {
                suppressedStop = rejectedTurn
                stopNotice = "That response changed or ended."
                return
            }
        }
        if Self.isAccessFailure(error) {
            markFollowUnavailable("This conversation is unavailable. Reopen it after checking your account access.")
            return
        }
        stopNotice = "The stop request could not be confirmed."
    }

    private func stopFollowing(for error: Error) -> Bool {
        if case ConversationStreamError.updateRequired = error {
            followNotice = "Update Reagent to use live conversation updates."
            return true
        }
        guard Self.isAccessFailure(error) else { return false }
        markFollowUnavailable(featureErrorMessage(
            error, fallback: "This conversation is unavailable. Reopen it after checking your account access."
        ))
        return true
    }

    private static func isAccessFailure(_ error: Error) -> Bool {
        switch error {
        case let APIClientError.server(409, envelope) where envelope.code == "workspace_changed":
            true
        case let APIClientError.server(status, _) where [401, 403, 404, 428].contains(status):
            true
        case APIClientError.http(status: 401), APIClientError.http(status: 403), APIClientError.http(status: 404),
             APIClientError.http(status: 428),
             AuthenticationError.signedOut, AuthenticationError.refreshExpired, AuthenticationError.superseded,
             APIClientError.organisationMismatch, APIClientError.organisationResponseMissing,
             APIClientError.unexpectedResponseOrigin:
            true
        default:
            false
        }
    }

    private func markFollowUnavailable(_ message: String) {
        isAccessUnavailable = true
        generation += 1
        isLoading = false
        isStoppingResponse = false
        suppressedStop = nil
        stopNotice = nil
        followLease = nil
        items = []
        nextBefore = nil
        revision = nil
        followState = nil
        followNotice = nil
        failure = message
    }

    func reset(to conversation: ConversationSummary) {
        guard conversation.id != self.conversation.id else { return }
        generation += 1
        followLease = nil
        followState = nil
        followNotice = nil
        isStoppingResponse = false
        suppressedStop = nil
        stopNotice = nil
        isAccessUnavailable = false
        self.conversation = conversation
        items = []
        nextBefore = nil
        revision = nil
        eventCount = 0
        hasLoaded = false
        failure = nil
        isLoading = false
    }
}

enum ConversationHistoryError: Error {
    case wrongConversation
}
