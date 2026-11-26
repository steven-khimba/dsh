import Foundation

@MainActor
protocol GoogleAuthorizing: AnyObject, Sendable {
  func authorize(url: URL, callbackURL: URL) async throws -> URL
}
