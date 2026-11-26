import Foundation

protocol TodoMessageCapturing: Sendable {
    func capture(title: String, source: TodoSource) async throws -> TodoTask
}

struct TodoCreateRequest: Codable {
    let title: String
    let sources: [TodoSource]?
}
