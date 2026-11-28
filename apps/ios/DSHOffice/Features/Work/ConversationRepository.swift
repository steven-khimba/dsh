import Foundation

protocol ConversationDeleting: Sendable {
    func deleteConversation(id: String, requestBody: Data) async throws
}

protocol ConversationWorkspacePrewarming: Sendable {
    func prewarmWorkspace() async
}

protocol ConversationWebLinkProviding: Sendable {
    func webConversationURL(id: String) -> URL?
}

enum ConversationRepositoryError: Error, Equatable, Sendable {
    case workspaceChanged
}

private struct ConversationWorkspaceIdentity: Decodable {
    let id: String
}

private struct ConversationWorkspacePage: Decodable {
    let workspace: ConversationWorkspaceIdentity
    let conversations: ConversationPage
}

func conversationTitleMatches(_ title: String, query: String) -> Bool {
    title.range(of: query, options: [.caseInsensitive, .diacriticInsensitive], locale: .current) != nil
}

extension ConversationServing {
    /// The owner exposes at most 500 conversations in stable 50-item pages.
    /// Search every page so a title match is never limited to the visible page.
    func conversations(matchingTitle query: String) async throws -> [ConversationSummary] {
        var matches: [ConversationSummary] = []
        var seenIDs: Set<String> = []
        var seenCursors: Set<String> = []
        var cursor: String?
        for _ in 0..<10 {
            try Task.checkCancellation()
            let page = try await conversations(cursor: cursor)
            try Task.checkCancellation()
            matches.append(contentsOf: page.items.filter {
                seenIDs.insert($0.id).inserted && conversationTitleMatches($0.title, query: query)
            })
            guard let next = page.nextCursor else { return matches }
            guard seenCursors.insert(next).inserted else { throw APIClientError.invalidResponseBody }
            cursor = next
        }
        throw APIClientError.invalidResponseBody
    }
}

enum ConversationDeletionIssue {
    case retry(PendingConversationDeletion, String)
    case refresh(String)
    case notice(String)

    var message: String {
        switch self {
        case let .retry(_, message), let .refresh(message), let .notice(message): message
        }
    }

    init(error: Error, deletion: PendingConversationDeletion) {
        switch error {
        case let APIClientError.server(status, envelope)
            where (status == 404 && envelope.code == "conversation_unavailable")
                || (status == 409 && envelope.code == "revision_conflict"):
            self = .refresh(envelope.message)
        case let APIClientError.server(_, envelope):
            self = .retry(deletion, envelope.message)
        default:
            self = .retry(deletion, "The deletion could not be confirmed. You can retry the same request.")
        }
    }
}

actor LiveConversationRepository: ConversationServing, ConversationHistoryServing, ConversationFollowing,
    ConversationDeleting, ConversationRenaming, ConversationCreating, PropertyConversationCreating,
    ConversationForking, ConversationStopping,
    ConversationQueueServing, ConversationWorkspacePrewarming, ConversationWebLinkProviding {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationId: String
    private let workspaceID: String
    private let webOrigin: URL?
    private var lastPrewarmRequest: ContinuousClock.Instant?

    init(
        api: APIClient, tokens: any AccessTokenProviding, organisationId: String, workspaceID: String,
        webOrigin: URL? = (try? AppConfiguration.bundled())?.apiOrigin
    ) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
        self.workspaceID = workspaceID
        self.webOrigin = webOrigin
    }

    nonisolated func webConversationURL(id: String) -> URL? {
        guard !organisationId.isEmpty, organisationId.utf16.count <= 100,
              !id.isEmpty, id.utf16.count <= 200, let webOrigin else { return nil }
        let encode = { (value: String) in
            Data(value.utf8).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        var components = URLComponents(url: webOrigin.appending(path: "account"), resolvingAgainstBaseURL: false)
        components?.fragment = "work/conversation/\(encode(organisationId))/\(encode(id))"
        return components?.url
    }

    func prewarmWorkspace() async {
        let startedAt = ContinuousClock.now
        if let lastPrewarmRequest, startedAt - lastPrewarmRequest < .seconds(30) { return }
        lastPrewarmRequest = startedAt
        do {
            let body = try JSONEncoder().encode(["expectedWorkspaceId": workspaceID])
            try await api.sendJSON(
                path: "/api/mobile/v1/workspace/prewarm", method: .post, jsonBody: body,
                authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
            )
        } catch {
            if Task.isCancelled, lastPrewarmRequest == startedAt { lastPrewarmRequest = nil }
            // Chat loads independently. The first request can still start the workspace.
        }
    }

    func conversations(cursor: String?) async throws -> ConversationPage {
        let token = try await tokens.validAccessToken()
        var query = [URLQueryItem(name: "limit", value: "50")]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        let response: ConversationWorkspacePage = try await api.get(
            path: "/api/mobile/v1/workspace",
            queryItems: query,
            authentication: .bearer(token),
            organisationId: organisationId
        )
        guard response.workspace.id == workspaceID else {
            throw ConversationRepositoryError.workspaceChanged
        }
        return response.conversations
    }

    func history(conversationId: String, before: Int?) async throws -> ConversationHistoryPage {
        let token = try await tokens.validAccessToken()
        var query = [
            URLQueryItem(name: "limit", value: "50"),
            URLQueryItem(name: "expectedWorkspaceId", value: workspaceID),
        ]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        return try await api.get(
            pathSegments: [
                "api", "mobile", "v1", "workspace", "conversations", conversationId, "history",
            ],
            queryItems: query,
            authentication: .bearer(token),
            organisationId: organisationId,
            includesConversationActivity: true
        )
    }

    func queue(conversationID: String, cursor: String?) async throws -> ConversationQueuePage {
        var query = [URLQueryItem(name: "expectedWorkspaceId", value: workspaceID)]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await api.get(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", conversationID, "queue"],
            queryItems: query,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func mutateQueue(conversationID: String, mutation: ConversationQueueMutation) async throws {
        let body = try JSONEncoder().encode(ConversationQueueMutationRequest(
            expectedWorkspaceId: workspaceID, kind: mutation.kind, itemId: mutation.itemID,
            expectedRevision: mutation.expectedRevision, text: mutation.text
        ))
        let receipt: ConversationQueueMutationReceipt = try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", conversationID, "queue"],
            method: .post, jsonBody: body,
            authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
        )
        guard receipt.accepted else { throw APIClientError.invalidResponseBody }
    }

    func deleteConversation(id: String, requestBody: Data) async throws {
        try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", id],
            method: .delete,
            jsonBody: requestBody,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func renameConversation(id: String, requestBody: Data) async throws -> ConversationRenameReceipt {
        try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", id],
            method: .patch,
            jsonBody: requestBody,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func createConversation(requestBody: Data) async throws -> ConversationSummary {
        try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations"],
            method: .post,
            jsonBody: requestBody,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func createPropertyConversation(requestBody: Data) async throws -> ConversationSummary {
        try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "property-conversations"],
            method: .post,
            jsonBody: requestBody,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func verifyPropertyContext(propertyId: String, revision: Int) async throws {
        let body = try JSONEncoder().encode(PropertyContextVerificationRequest(
            expectedWorkspaceId: workspaceID, propertyId: propertyId, expectedPropertyRevision: revision
        ))
        try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "property-context-verifications"],
            method: .post,
            jsonBody: body,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func forkConversation(sourceID: String, requestBody: Data) async throws -> ConversationSummary {
        try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", sourceID, "fork"],
            method: .post,
            jsonBody: requestBody,
            authentication: .bearer(tokens.validAccessToken()),
            organisationId: organisationId
        )
    }

    func stop(conversationId: String, activeTurn: ConversationActiveTurn) async throws {
        guard activeTurn.isValid else { throw APIClientError.invalidResponseBody }
        let payload = try JSONEncoder().encode(StopConversationRequest(
            expectedWorkspaceId: workspaceID, turnSequence: activeTurn.sequence, turnStartedAt: activeTurn.startedAt
        ))
        let receipt: StopConversationReceipt = try await api.sendJSON(
            pathSegments: ["api", "mobile", "v1", "workspace", "conversations", conversationId, "stop"],
            method: .post, jsonBody: payload,
            authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
        )
        guard receipt.accepted else { throw APIClientError.invalidResponseBody }
    }

    func follow(
        conversationId: String,
        receive: @MainActor @Sendable (ConversationStreamFrame) throws -> Void
    ) async throws {
        let (stream, controls) = try await openConversationStream(conversationId: conversationId)
        defer { stream.task.cancel() }
        var decoder = ConversationSSEDecoder()
        for try await byte in stream {
            if let frame = try decoder.push(byte) {
                try Task.checkCancellation()
                guard controls || frame.activeTurnUpdate == .unchanged else {
                    throw ConversationStreamError.invalidFrame
                }
                try await receive(frame)
            }
        }
    }

    private func openConversationStream(conversationId: String) async throws -> (URLSession.AsyncBytes, Bool) {
        let path = ["api", "mobile", "v1", "workspace", "conversations", conversationId, "stream"]
        let token = try await tokens.validAccessToken()
        let workspace = URLQueryItem(name: "expectedWorkspaceId", value: workspaceID)
        do {
            let stream = try await api.conversationStream(
                pathSegments: path, token: token, organisationId: organisationId,
                queryItems: [workspace, URLQueryItem(name: "controls", value: "1")]
            )
            return (stream, true)
        } catch let APIClientError.server(status, envelope)
            where status == 400 && envelope.code == "invalid_request" {
            try Task.checkCancellation()
            let stream = try await api.conversationStream(
                pathSegments: path, token: token, organisationId: organisationId, queryItems: [workspace]
            )
            return (stream, false)
        }
    }
}

private struct StopConversationRequest: Encodable {
    let expectedWorkspaceId: String
    let turnSequence: Int
    let turnStartedAt: Double
}

private struct PropertyContextVerificationRequest: Encodable {
    let expectedWorkspaceId: String
    let propertyId: String
    let expectedPropertyRevision: Int
}

private struct StopConversationReceipt: Decodable {
    let accepted: Bool
}

private struct ConversationQueueMutationRequest: Encodable {
    let expectedWorkspaceId: String
    let kind: ConversationQueueMutationKind
    let itemId: String
    let expectedRevision: String
    let text: String?
}
