import ActivityKit
import Foundation

struct ValuationActivityAttributes: ActivityAttributes {
    struct Scope: Codable, Hashable, Sendable {
        let userID: String
        let organisationID: String
        let workspaceID: String
    }

    struct ContentState: Codable, Hashable, Sendable {
        enum Status: String, Codable, Sendable {
            case working, ready, failed
            case needsInput = "needs_input"

            var title: String {
                switch self {
                case .working: "Working"
                case .needsInput: "Needs input"
                case .ready: "Ready to review"
                case .failed: "Couldn’t finish"
                }
            }

            var symbol: String {
                switch self {
                case .working: "ellipsis.circle"
                case .needsInput: "questionmark.circle"
                case .ready: "checkmark.circle"
                case .failed: "exclamationmark.circle"
                }
            }
        }

        let status: Status
    }

    let id: UUID
    let scope: Scope
    let conversationID: String

    func destination(origin: URL) -> URL? {
        AppRouteURL.conversation(
            conversationID: conversationID, organisationID: scope.organisationID,
            workspaceID: scope.workspaceID, origin: origin
        )
    }
}
