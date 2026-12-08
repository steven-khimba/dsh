#if DEBUG
import Foundation

extension FixtureConversationRepository: ConversationFollowing, ConversationStopping {
    static let streamingConversationID = "conversation-1"

    private static let historyReply = """
        The campaign summary is ready for review.

        Buyer interest has been strongest among families looking for a turnkey home close to schools and commuter
        links. Recent enquiries consistently mention the garden, home office and energy upgrades.

        Viewing feedback is positive on presentation and room proportions. The recurring questions concern timing,
        included fixtures and whether an early closing date is possible.

        The campaign should lead with verified property facts, clear photography and the strongest lifestyle details.
        Keep the vendor update concise and separate confirmed feedback from agent interpretation.

        The next step is to refresh the buyer shortlist, confirm the vendor's preferred timing and prepare the next
        campaign update.
        """
        .components(separatedBy: "\n\n")
        .map { $0.replacingOccurrences(of: "\n", with: " ") }
        .joined(separator: "\n\n")

    func follow(
        conversationId: String,
        receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws {
        guard streamingChatEnabled, conversationId == Self.streamingConversationID else {
            try await Task.sleep(for: .seconds(3_600))
            return
        }
        streamingFollowAttempt += 1
        if streamingFollowAttempt == 1 {
            try await initialStreamingTurn(receive: receive)
        } else {
            try await recoveredStreamingTurn(receive: receive)
        }
    }

    func stop(conversationId: String, activeTurn: ConversationActiveTurn) async throws {
        guard streamingChatEnabled, conversationId == Self.streamingConversationID,
              activeTurn.sequence == 4, streamingFollowAttempt > 1 else {
            throw APIClientError.invalidResponse
        }
        try await Task.sleep(for: .milliseconds(900))
        streamingStopRequested = true
    }

    func streamingHistoryPage() -> ConversationHistoryPage {
        ConversationHistoryPage(
            conversationId: Self.streamingConversationID, revision: "2", eventCount: 2,
            items: [
                .message(
                    sequence: 1, time: 1_795_521_600_000, role: .user,
                    text: "Prepare the campaign summary.", textTruncated: false,
                    attachments: [], hasUnsupportedContent: false
                ),
                .message(
                    sequence: 2, time: 1_795_521_660_000, role: .assistant,
                    text: Self.historyReply, textTruncated: false,
                    attachments: [], hasUnsupportedContent: false
                ),
            ],
            nextBefore: nil, richParity: "partial"
        )
    }

    private func initialStreamingTurn(
        receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws {
        let startedAt = Int((Date.now.timeIntervalSince1970 * 1_000).rounded(.down))
        try await receive(try streamFrame(snapshot(
            epoch: "fixture-initial", cursor: 3, turn: 3, startedAt: startedAt,
            activities: [
                activityItem(
                    sequence: 3, id: "fixture-research", kind: "webSearch", state: "running",
                    title: "Researching campaign audience", detail: "Reviewing recent buyer interest"
                ),
            ],
            assistantID: "fixture-initial",
            assistantText: "I’m reviewing recent buyer interest before drafting the campaign update."
        )))
        try await Task.sleep(for: .seconds(7))
    }

    private func recoveredStreamingTurn(
        receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws {
        streamingStopRequested = false
        try await Task.sleep(for: .milliseconds(2_200))
        let epoch = "fixture-recovered-\(streamingFollowAttempt)"
        let startedAt = Int((Date.now.timeIntervalSince1970 * 1_000).rounded(.down))
        try await receive(try streamFrame(snapshot(
            epoch: epoch, cursor: 4, turn: 4, startedAt: startedAt,
            activities: [
                activityItem(
                    sequence: 3, id: "fixture-research", kind: "webSearch", state: "completed",
                    title: "Researched campaign audience", summary: "Buyer interest reviewed"
                ),
                activityItem(
                    sequence: 4, id: "fixture-writing", kind: "subagent", state: "running",
                    title: "Writing campaign update"
                ),
            ],
            assistantID: "fixture-recovered",
            assistantText: "I’m turning the research into a concise campaign update."
        )))
        while !streamingStopRequested {
            try await Task.sleep(for: .milliseconds(100))
        }
        try await deliverStoppedTurn(epoch: epoch, receive: receive)
        try await Task.sleep(for: .seconds(3_600))
    }

    private func deliverStoppedTurn(
        epoch: String, receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws {
        try await receive(try streamFrame([
            "type": "assistant", "epoch": epoch, "revision": 2,
            "phase": "end", "attemptId": "fixture-recovered", "outcome": "abandoned",
        ]))
        try await receive(try streamFrame([
            "type": "durable", "epoch": epoch, "revision": 3, "cursor": 5,
            "operation": "append", "activeTurn": NSNull(),
            "items": [
                activityItem(
                    sequence: 5, id: "fixture-writing", kind: "subagent", state: "interrupted",
                    title: "Campaign update stopped", summary: "Partial response kept"
                ),
                messageItem(
                    sequence: 5, role: "assistant",
                    text: "I kept the campaign notes gathered before you stopped the response."
                ),
            ],
        ]))
    }

    private func snapshot(
        epoch: String, cursor: Int, turn: Int, startedAt: Int,
        activities: [[String: Any]], assistantID: String, assistantText: String
    ) -> [String: Any] {
        [
            "type": "snapshot", "epoch": epoch, "revision": 1,
            "conversationId": Self.streamingConversationID, "cursor": cursor, "hasMore": false,
            "items": [
                messageItem(sequence: 1, role: "user", text: "Prepare the campaign summary."),
                messageItem(sequence: 2, role: "assistant", text: Self.historyReply),
            ] + activities,
            "assistant": [
                "attemptId": assistantID, "startedAfterSequence": cursor - 1,
                "text": assistantText, "textTruncated": false,
            ],
            "activeTurn": ["sequence": turn, "startedAt": startedAt],
        ]
    }

    private func messageItem(sequence: Int, role: String, text: String) -> [String: Any] {
        [
            "kind": "message", "sequence": sequence, "role": role, "text": text,
            "time": 1_795_521_600_000 + sequence * 60_000,
            "textTruncated": false, "attachments": [], "hasUnsupportedContent": false,
        ]
    }

    private func activityItem(
        sequence: Int, id: String, kind: String, state: String, title: String,
        detail: String? = nil, summary: String? = nil
    ) -> [String: Any] {
        var activity: [String: Any] = ["id": id, "kind": kind, "state": state, "title": title]
        if let detail { activity["detail"] = detail }
        if let summary { activity["summary"] = summary }
        return ["kind": "activity", "sequence": sequence, "activity": activity]
    }

    private func streamFrame(_ payload: [String: Any]) throws -> ConversationStreamFrame {
        let data = try JSONSerialization.data(withJSONObject: payload)
        return try JSONDecoder().decode(ConversationStreamFrame.self, from: data)
    }
}
#endif
