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
        let streamingChatEnabled: Bool
        var streamingFollowAttempt = 0
        var streamingStopRequested = false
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
            ConversationSummary(
                id: "conversation-5", title: "Property valuation",
                createdAt: 1_795_507_200_000, eventCount: 10, revision: "10"
            ),
        ]

        init(streamingChat: Bool = false) {
            streamingChatEnabled = streamingChat
        }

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
            if streamingChatEnabled, conversationId == Self.streamingConversationID {
                return streamingHistoryPage()
            }
            if conversationId == newConversationID {
                return ConversationHistoryPage(
                    conversationId: conversationId, revision: "0", eventCount: 0,
                    items: [], nextBefore: nil, richParity: "partial"
                )
            }
            if conversationId == "conversation-5" {
                return ConversationHistoryPage(
                    conversationId: conversationId, revision: "10", eventCount: 10,
                    items: valuationTimeline(), nextBefore: nil, richParity: "partial"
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

        private func valuationTimeline() -> [ConversationTimelineItem] {
            [
                .message(sequence: 0, time: nil, role: .user,
                         text: valuationRequest,
                         textTruncated: false, attachments: [], hasUnsupportedContent: false),
                .message(sequence: 1, time: nil, role: .assistant,
                         text: "I’ll check the CRM and look for comparable sales.",
                         textTruncated: false, attachments: [], hasUnsupportedContent: false),
                .activity(.init(id: "thought", sequence: 2, time: nil, kind: .thinking,
                                state: .completed, title: "Thought", detail: nil, summary: nil, durationMs: 4_000)),
                .activity(.init(id: "crm", sequence: 3, time: nil, kind: .tool,
                                state: .completed, title: "Checked CRM", detail: nil, summary: "1 match",
                                durationMs: nil)),
                .activity(.init(id: "search", sequence: 4, time: nil, kind: .webSearch,
                                state: .completed, title: "Searched the web", detail: "Naas comparable sales",
                                summary: "3 sources", durationMs: nil)),
                .activity(.init(id: "activity:hosted:5:web_fetch", sequence: 5, time: nil, kind: .webSearch,
                                state: .completed, title: "Web page fetch", detail: nil, summary: "2 requests",
                                durationMs: nil)),
                .message(sequence: 5, time: nil, role: .assistant,
                         text: "_Web page fetch requested…_\n\n_Web page fetch requested…_",
                         textTruncated: false, attachments: [], hasUnsupportedContent: false),
                .activity(.init(id: "subagent", sequence: 6, time: nil, kind: .subagent,
                                state: .running, title: "Sub-agent", detail: "Reviewing Naas comparables", summary: nil,
                                durationMs: nil)),
                .message(sequence: 7, time: nil, role: .assistant,
                         text: "The draft is ready for review.\n\nSources:\n- [Price Register](<https://example.com>)",
                         textTruncated: false, attachments: [], hasUnsupportedContent: false),
                .result(sequence: 8, time: nil, referenceId: "2f327183-2509-4ca5-bfac-ce1fd75ccfa8",
                        filename: "Draft Probate Valuation.docx",
                        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                        bytes: 42_000, digest: String(repeating: "a", count: 64), artifactVersion: 1,
                        createdAt: 1_795_507_200_000, attribution: nil),
            ]
        }
        private let valuationRequest = """
            /property-valuation
            Prepare the draft property valuation report requested during my live Reagent call.
            {"subject":"Detached home in Naas","purpose":"Probate valuation","inspectionScope":"Desktop review"}
            """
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
    private(set) var isReconnecting = false
    private(set) var followState: ConversationFollowState?
    private(set) var isAccessUnavailable = false
    private(set) var isStoppingResponse = false
    private(set) var stopNotice: String?
    private(set) var followRefreshID = UUID()
    private var suppressedStop: ConversationActiveTurn?
    private var followLease: UUID?
    private var generation = 0
    private var historySnapshotVersion = 0

    var displayedItems: [ConversationTimelineItem] { followState?.items ?? items }
    var transcriptItems: [ConversationTimelineItem] {
        var transcript: [ConversationTimelineItem] = []
        var activityIndices: [String: Int] = [:]
        var liveActivity = followState?.liveActivity
        for item in displayedItems where !item.isOpaqueActivity {
            if case let .activity(activity) = item {
                if let live = liveActivity, activity.kind == live.kind, activity.sequence >= live.sequence {
                    liveActivity = nil
                }
                if let index = activityIndices[activity.id], case let .activity(first) = transcript[index] {
                    transcript[index] = .activity(activity.anchored(to: first))
                    continue
                }
                activityIndices[activity.id] = transcript.count
            }
            transcript.append(item)
        }
        if let activity = liveActivity {
            transcript.append(.activity(activity))
        }
        return transcript
    }
    var displayedBefore: Int? {
        guard let followState else { return nextBefore }
        return followState.nextBefore
    }

    var hasUnavailableTranscriptTail: Bool {
        guard followState?.activeTurn == nil, followState?.assistant == nil,
              displayedItems.last?.isOpaqueActivity == true else { return false }
        let blocks = ConversationTranscriptBlock.group(displayedItems.filter { !$0.isOpaqueActivity })
        let lastVisible = blocks.reversed().compactMap { block -> ConversationTimelineItem? in
            if case let .item(item, _) = block { return item }
            return nil
        }.first
        guard let lastVisible else { return true }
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
        guard repository is any ConversationStopping, followLease != nil, !isAccessUnavailable, !isReconnecting,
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
        let requestSnapshotVersion = historySnapshotVersion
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
            guard generation == requestGeneration, historySnapshotVersion == requestSnapshotVersion else { return }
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
            historyLoadFailed(error, generation: requestGeneration, snapshotVersion: requestSnapshotVersion)
        }
    }

    private func historyLoadFailed(_ error: Error, generation: Int, snapshotVersion: Int) {
        guard self.generation == generation else { return }
        if Self.isAccessFailure(error) {
            markFollowUnavailable(featureErrorMessage(error, fallback: "This conversation is unavailable."))
        } else if historySnapshotVersion == snapshotVersion {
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
        retainDurableHistory()
        isReconnecting = false
        defer {
            if followLease == lease {
                retainDurableHistory()
                followLease = nil
                isReconnecting = false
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
            isReconnecting = true
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            delay = min(15, delay * 2)
        }
    }

    private func retainDurableHistory() {
        guard let followState else { return }
        items = followState.items
        nextBefore = followState.nextBefore
        historySnapshotVersion += 1
        self.followState = nil
    }

    private func receive(_ frame: ConversationStreamFrame, conversationId: String) throws {
        if isReconnecting || followState == nil {
            followState = try ConversationFollowState(conversationId: conversationId, snapshot: frame)
        } else {
            try followState?.apply(frame)
        }
        if frame.activeTurnUpdate == .set(nil) { suppressedStop = nil }
        isReconnecting = false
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
        retainDurableHistory()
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
        isReconnecting = false
        failure = message
    }

    func reset(to conversation: ConversationSummary) {
        guard conversation.id != self.conversation.id else { return }
        generation += 1
        followLease = nil
        followState = nil
        followNotice = nil
        isReconnecting = false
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
