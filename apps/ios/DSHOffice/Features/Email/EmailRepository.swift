import Foundation

protocol SharedEmailServing: Sendable {
    func mailboxes() async throws -> [SharedMailboxAddress]
    func inbox(mailboxId: String, cursor: String?) async throws -> SharedMailboxPage
    func message(mailboxId: String, messageId: String) async throws -> SharedMailboxMessageDetail
}

actor SharedEmailRepository: SharedEmailServing {
    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationId: String

    init(api: APIClient, tokens: any AccessTokenProviding, organisationId: String) {
        self.api = api
        self.tokens = tokens
        self.organisationId = organisationId
    }

    func mailboxes() async throws -> [SharedMailboxAddress] {
        let response: SharedMailboxDirectory = try await api.get(
            path: "/api/mobile/v1/agency-email-addresses",
            authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
        )
        guard
            response.organisationId == organisationId,
            response.addresses.count <= 20,
            Set(response.addresses.map(\.id)).count == response.addresses.count,
            response.addresses.allSatisfy({ !$0.id.isEmpty && !$0.label.isEmpty && !$0.address.isEmpty })
        else { throw SharedEmailError.invalidDirectory }
        return response.addresses
    }

    func inbox(mailboxId: String, cursor: String?) async throws -> SharedMailboxPage {
        let response: SharedMailboxPage = try await api.get(
            pathSegments: ["api", "mobile", "v1", "email", "microsoft", "shared", mailboxId, "inbox"],
            queryItems: cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [],
            authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
        )
        guard
            response.messages.count <= 20,
            Set(response.messages.map(\.id)).count == response.messages.count,
            response.messages.allSatisfy({ !$0.id.isEmpty })
        else { throw SharedEmailError.invalidMailboxResponse }
        return response
    }

    func message(mailboxId: String, messageId: String) async throws -> SharedMailboxMessageDetail {
        let response: SharedMailboxDetailEnvelope = try await api.get(
            pathSegments: ["api", "mobile", "v1", "email", "microsoft", "shared", mailboxId, "messages", messageId],
            authentication: .bearer(tokens.validAccessToken()), organisationId: organisationId
        )
        guard response.message.id == messageId else { throw SharedEmailError.invalidMailboxResponse }
        return response.message
    }
}

#if DEBUG
actor FixtureSharedEmailRepository: SharedEmailServing {
    func mailboxes() async throws -> [SharedMailboxAddress] {
        [
            SharedMailboxAddress(id: "sales", label: "Sales", address: "sales@example.test"),
            SharedMailboxAddress(id: "lettings", label: "Lettings", address: "lettings@example.test"),
        ]
    }

    func inbox(mailboxId: String, cursor _: String?) async throws -> SharedMailboxPage {
        SharedMailboxPage(messages: [message(id: "\(mailboxId)-message")], nextCursor: nil)
    }

    func message(mailboxId _: String, messageId: String) async throws -> SharedMailboxMessageDetail {
        let summary = message(id: messageId)
        return SharedMailboxMessageDetail(
            id: summary.id, subject: summary.subject, from: summary.from, to: summary.to,
            date: summary.date, snippet: summary.snippet, unread: summary.unread,
            text: "Could I arrange a viewing for Saturday morning?"
        )
    }

    private func message(id: String) -> SharedMailboxMessage {
        SharedMailboxMessage(
            id: id, subject: "Viewing request", from: "Buyer <buyer@example.test>",
            to: "sales@example.test", date: "2026-11-26T10:00:00.000Z",
            snippet: "Could I arrange a viewing?", unread: true
        )
    }
}
#endif
