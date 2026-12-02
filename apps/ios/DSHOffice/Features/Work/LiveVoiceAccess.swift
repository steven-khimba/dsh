import Foundation
import Observation

struct LiveVoiceCapability: Decodable, Sendable {
    let enabled: Bool
    let consentRequired: Bool
    let supportsGreeting: Bool?
    let transcriptionEnabled: Bool?
    let valuationJobs: Bool?
    let valuationLiveActivities: Bool?
    let focusedCaptureEnabled: Bool?

    static let path = "/api/mobile/v1/workspace/live-voice"

    static func scope(_ workspaceID: String) -> [URLQueryItem] {
        [URLQueryItem(name: "expectedWorkspaceId", value: workspaceID)]
    }
}

extension APIClient {
    func openLiveVoiceSocket(
        token: String, organisationID: String, workspaceID: String
    ) throws -> URLSessionWebSocketTask {
        let url = try endpoint(
            path: LiveVoiceCapability.path + "/session", queryItems: LiveVoiceCapability.scope(workspaceID)
        )
        guard url.scheme == "https", var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw APIClientError.invalidBaseURL
        }
        components.scheme = "wss"
        guard let socketURL = components.url else { throw APIClientError.invalidBaseURL }
        var request = URLRequest(url: socketURL)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(organisationID, forHTTPHeaderField: "X-Office-Organisation")
        return streamTransport.openWebSocket(for: request)
    }
}

@MainActor
@Observable
final class LiveVoiceAccess {
    struct Presentation: Identifiable {
        enum Content {
            case call(LiveVoiceSession)
            case handoffs([LiveVoiceHandoff], notice: String?)
        }

        let id = UUID()
        let content: Content
        fileprivate var callPending = true

        var session: LiveVoiceSession? {
            if case .call(let session) = content { return session }
            return nil
        }
    }

    private let api: APIClient
    private let tokens: any AccessTokenProviding
    private let organisationID: String
    private let workspaceID: String
    let privacy: any ConversationComposeServing
    private(set) var isAvailable = false
    private(set) var presentation: Presentation?

    init(
        api: APIClient, tokens: any AccessTokenProviding, organisationID: String,
        workspaceID: String, privacy: any ConversationComposeServing
    ) {
        self.api = api
        self.tokens = tokens
        self.organisationID = organisationID
        self.workspaceID = workspaceID
        self.privacy = privacy
    }

    func capability() async throws -> LiveVoiceCapability {
        let token = try await tokens.validAccessToken()
        return try await api.get(
            path: LiveVoiceCapability.path,
            queryItems: LiveVoiceCapability.scope(workspaceID),
            authentication: .bearer(token),
            organisationId: organisationID
        )
    }

    func refresh() async {
        let latest = try? await capability()
        guard !Task.isCancelled else { return }
        isAvailable = latest?.enabled == true
        if latest?.enabled == false { close() }
    }

    func present(sourceSessionID: String?) {
        guard isAvailable, presentation == nil else { return }
        let session = LiveVoiceSession(
            api: api, tokens: tokens, organisationID: organisationID, workspaceID: workspaceID,
            sourceSessionID: sourceSessionID
        )
        session.beginGreetingLatency(.presentation)
        presentation = Presentation(content: .call(session))
    }

    func startPresentedCall(
        _ session: LiveVoiceSession, capability: LiveVoiceCapability,
        greetingLatencyOrigin: LiveVoiceGreetingLatencyOrigin? = nil
    ) {
        let isRetry = greetingLatencyOrigin == .retry && session.state == .failed
        guard presentation?.session === session,
              presentation?.callPending == true || isRetry else { return }
        presentation?.callPending = false
        session.start(capability: capability, greetingLatencyOrigin: greetingLatencyOrigin)
    }

    func completePresentedCall(_ session: LiveVoiceSession) {
        guard presentation?.session === session, session.state == .completed, session.valuationJob == nil else {
            return
        }
        if !session.handoffs.isEmpty {
            presentation = Presentation(content: .handoffs(session.handoffs, notice: session.message))
        } else if session.message == nil {
            presentation = nil
        }
    }

    func close() {
        presentation?.session?.suspend()
        presentation = nil
    }
}

@MainActor
extension LiveVoiceSession {
    func start(
        capability: LiveVoiceCapability,
        greetingLatencyOrigin: LiveVoiceGreetingLatencyOrigin? = nil
    ) {
        guard !isActive else { return }
        if let greetingLatencyOrigin { beginGreetingLatency(greetingLatencyOrigin) }
        if capability.supportsGreeting != true { cancelGreetingLatency() }
        start(
            expectGreeting: capability.supportsGreeting == true,
            saveTranscript: capability.transcriptionEnabled == true,
            supportsValuationJobs: capability.valuationJobs == true,
            supportsFocusedCapture: capability.focusedCaptureEnabled == true
        )
    }
}
