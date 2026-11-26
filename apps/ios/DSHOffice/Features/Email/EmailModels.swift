import Foundation

struct SharedMailboxAddress: Codable, Equatable, Identifiable {
    let id: String
    let label: String
    let address: String
}

struct SharedMailboxMessage: Codable, Equatable, Identifiable {
    let id: String
    let subject: String
    let from: String
    let to: String?
    let date: String
    let snippet: String
    let unread: Bool

    var receivedDate: Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let value = fractional.date(from: date) { return value }
        let standard = ISO8601DateFormatter()
        standard.formatOptions = [.withInternetDateTime]
        return standard.date(from: date)
    }

    var displaySubject: String {
        subject.isEmpty ? "(No subject)" : subject
    }

    var displaySender: String {
        from.isEmpty ? "Unknown sender" : from
    }
}

struct SharedMailboxMessageDetail: Codable, Equatable {
    let id: String
    let subject: String
    let from: String
    let to: String?
    let date: String
    let snippet: String
    let unread: Bool
    let text: String?

    var message: SharedMailboxMessage {
        SharedMailboxMessage(
            id: id,
            subject: subject,
            from: from,
            to: to,
            date: date,
            snippet: snippet,
            unread: unread
        )
    }
}

struct SharedMailboxPage: Codable, Equatable {
    let messages: [SharedMailboxMessage]
    let nextCursor: String?
}

struct SharedMailboxDirectory: Codable, Equatable {
    let organisationId: String
    let addresses: [SharedMailboxAddress]
}

struct SharedMailboxDetailEnvelope: Codable, Equatable {
    let message: SharedMailboxMessageDetail
}

enum SharedEmailCapability: Equatable {
    case loading
    case available
    case notConfigured
    case authorisationRequired
    case unavailable(String)
}

enum SharedEmailError: Error, Equatable {
    case invalidDirectory
    case invalidMailboxResponse
}
