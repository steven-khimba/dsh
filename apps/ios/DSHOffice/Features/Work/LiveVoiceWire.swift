import Foundation

protocol LiveVoiceSocket: Sendable {
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func receive() async throws -> URLSessionWebSocketTask.Message
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
}

extension URLSessionWebSocketTask: LiveVoiceSocket {}

extension LiveVoiceSession {
    convenience init(
        api: APIClient, tokens: any AccessTokenProviding,
        organisationID: String, workspaceID: String, sourceSessionID: String? = nil
    ) {
        self.init(
            audio: LiveVoiceAudio(), organisationID: organisationID, workspaceID: workspaceID,
            sourceSessionID: sourceSessionID
        ) {
            let token = try await tokens.validAccessToken()
            try Task.checkCancellation()
            return try await api.openLiveVoiceSocket(
                token: token, organisationID: organisationID, workspaceID: workspaceID
            )
        }
    }
}

@MainActor
protocol LiveVoiceAudioServing: AnyObject {
    var isPlaying: Bool { get }
    var outputRoute: LiveVoiceOutputRoute { get }
    func requestMicrophonePermission() async -> Bool
    func startRingback(onInvalidated: @escaping @MainActor () -> Void) throws
    func stopRingback()
    func setOutputRoute(_ route: LiveVoiceOutputRoute) throws
    func setOutputRouteChangeHandler(_ handler: (@MainActor (LiveVoiceOutputRoute) -> Void)?)
    func setMicrophoneMuted(_ muted: Bool)
    func setPlaybackDucked(_ ducked: Bool)
    func beginGreetingLatency(_ origin: LiveVoiceGreetingLatencyOrigin)
    func cancelGreetingLatency()
    func startActivitySound()
    func stopActivitySound()
    func start(
        onInput: @escaping @MainActor (Data) -> Void,
        onCaptureGap: @escaping @MainActor () -> Void,
        onPlaybackRendered: @escaping @MainActor (String?, Int, LiveVoicePlaybackRoute) -> Void,
        onPlaybackDrained: @escaping @MainActor () -> Void,
        onInvalidated: @escaping @MainActor () -> Void
    ) throws
    func beginPlaybackSegment(_ segment: String?)
    func enqueuePlayback(_ pcm: Data)
    @discardableResult func clearPlayback() -> LiveVoicePlaybackPosition
    func stop()
}

extension LiveVoiceAudio: LiveVoiceAudioServing {}

struct LiveVoiceCommand: Encodable {
    enum Kind: String, Encodable {
        case start, interrupt, end
        case captureGap = "capture_gap"
        case playbackRendered = "playback_rendered"
        case addressChoice = "address_choice"
        case microphoneStatus = "microphone_status"
        case valuationAnswer = "valuation_answer"
        case focusCapture = "focus_capture"
        case eircodeSubmit = "eircode_submit"
        case eircodeRecoveryDecline = "eircode_recovery_decline"
    }

    let type: Kind
    var workspaceId: String?
    var organisationId: String?
    var sourceSessionId: String?
    var greet: Bool?
    var transcription: Bool?
    var serverTurns: Bool?
    var addressReview: Bool?
    var valuationJobs: Bool?
    var focusedCapture: Bool?
    var addressReviewId: String?
    var addressChoice: LiveVoiceAddressChoice?
    var playedMs: Int?
    var beforePlayback: Bool?
    var playbackSegment: String?
    var renderDelayMs: Int?
    var route: LiveVoicePlaybackRoute?
    var conversationId: String?
    var batchId: String?
    var answers: [LiveVoiceValuationAnswer]?
    var muted: Bool?
    var intakeId: String?
    var action: LiveVoiceFocusCaptureAction?
    var eircode: String?
}

struct LiveVoiceServerEvent: Decodable {
    enum Kind: String, Decodable {
        case ready, transcript, thinking, working, reply, speaking, idle, draining, done, error
        case speechCandidate = "speech_candidate"
        case speechRejected = "speech_rejected"
        case speechStarted = "speech_started"
        case speechStopped = "speech_stopped"
        case addressReview = "address_review"
        case addressReviewClosed = "address_review_closed"
        case valuationJob = "valuation_job"
        case valuationAnswerResult = "valuation_answer_result"
        case eircodeRecovery = "eircode_recovery"
        case focusCapture = "focus_capture"
    }

    let type: Kind
    let final: Bool?
    let playbackTiming: Bool?
    let playbackEvidence: Bool?
    let serverTurns: Bool?
    let microphoneStatus: Bool?
    let focusedCapture: Bool?
    let workspacePending: Bool?
    let activitySound: Bool?
    let playbackSegment: String?
    let addressReview: LiveVoiceAddressReview?
    let valuationJob: LiveVoiceValuationJob?
    let conversationId: String?
    let batchId: String?
    let accepted: Bool?
    let message: String?
    let intakeId: String?
    let available: Bool?
    let focusCaptureState: LiveVoiceFocusCaptureServerState?
    private let text: String?
    private let rawHandoffs: [LiveVoiceHandoff.Wire]?

    enum CodingKeys: String, CodingKey {
        case type, final, playbackTiming, playbackEvidence, serverTurns, focusedCapture, workspacePending, activitySound
        case playbackSegment
        case addressReview, valuationJob, microphoneStatus
        case text, conversationId, batchId, accepted, message, intakeId, available
        case focusCaptureState = "state"
        case rawHandoffs = "handoffs"
    }

    var handoffs: [LiveVoiceHandoff] { rawHandoffs?.prefix(4).compactMap(LiveVoiceHandoff.init(wire:)) ?? [] }

    var errorMessage: String {
        switch text {
        case "Your workspace session ended.", "Please sign in again.": "Sign in again to use live voice."
        case "Reagent could not answer the call. Please try again.",
             "Please wait for the current voice tasks to finish.",
             "This voice session has reached its turn limit. End it to start a new one.",
             "I could not process that audio. Please try again.",
             "Reagent could not speak that reply. Please try again.": text ?? "Live voice could not continue."
        case "Daily live voice limit reached (20 starts). Resets at midnight UTC.":
            "The daily live voice limit has been reached. It resets at midnight UTC."
        default: "Live voice could not continue. You can continue by typing."
        }
    }

    static func parse(_ text: String) -> Self? {
        guard text.utf8.count <= 128 * 1024,
              let event = try? JSONDecoder().decode(Self.self, from: Data(text.utf8)) else { return nil }
        if let segment = event.playbackSegment, UUID(uuidString: segment) == nil { return nil }
        if event.type == .addressReview, event.addressReview == nil { return nil }
        if event.type == .valuationJob, event.valuationJob == nil { return nil }
        if event.type == .valuationAnswerResult,
           event.conversationId == nil || event.batchId == nil || event.accepted == nil { return nil }
        if event.type == .eircodeRecovery,
           !validIntakeID(event.intakeId) || event.available == nil { return nil }
        if event.type == .focusCapture,
           !validIntakeID(event.intakeId) || event.focusCaptureState == nil { return nil }
        return event
    }

    private static func validIntakeID(_ value: String?) -> Bool {
        guard let value else { return false }
        return UUID(uuidString: value) != nil
    }
}

enum LiveVoicePlaybackRoute: String, Codable {
    case speaker, receiver, bluetooth, wired, other
}

enum LiveVoiceFocusCaptureAction: String, Encodable {
    case begin, end, cancel
}

enum LiveVoiceFocusCaptureServerState: String, Decodable {
    case capturing, idle, unavailable
}

enum LiveVoiceAddressChoice: String, Encodable {
    case confirm, correct
}

struct LiveVoiceAddressReview: Decodable, Equatable, Identifiable {
    let id: String
    let address: String

    enum CodingKeys: CodingKey { case id, address }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        let raw = try values.decode(String.self, forKey: .address)
        address = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard UUID(uuidString: id) != nil, !address.isEmpty, address.utf16.count <= 512,
              raw.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw DecodingError.dataCorruptedError(
                forKey: .address, in: values, debugDescription: "Invalid address review"
            )
        }
    }
}

struct LiveVoiceHandoff: Equatable, Identifiable {
    enum Destination: String, Decodable {
        case properties = "#properties"
        case prospects = "#properties/prospects"
        case valuations = "#properties/valuations"
        case people = "#people"
        case email = "#email"
        case calendar = "#calendar"
        case scheduled = "#scheduled"
        case todo = "#todo"
        case today = "#today"
    }

    struct Wire: Decodable {
        let destination: String
        let label: String?
        let todoTitle: String?
        let taskPrompt: String?
        let conversationId: String?
    }

    let destination: Destination
    let todoTitle: String?
    let taskPrompt: String?
    let conversationId: String?
    var id: String { conversationId.map { "\(destination.rawValue)/\($0)" } ?? destination.rawValue }

    var label: String {
        switch destination {
        case .properties: "Open Properties"
        case .prospects: "Open Prospects"
        case .valuations: "Open Valuations"
        case .people: "Open People"
        case .email: "Open Email"
        case .calendar: "Open Calendar"
        case .scheduled: "Open Scheduled tasks"
        case .todo: todoTitle == nil ? "Open To-Do" : "Review to-do"
        case .today where conversationId != nil: "Open task in Chat"
        case .today: taskPrompt == nil ? "Open Today" : "Review task in chat"
        }
    }

    init?(wire: Wire) {
        guard let destination = Destination(rawValue: wire.destination) else { return nil }
        let todoTitle = wire.todoTitle.flatMap { Self.draft($0, limit: 200) }
        let taskPrompt = wire.taskPrompt.flatMap { Self.draft($0, limit: 1_000) }
        let conversationId = wire.conversationId.flatMap(Self.validConversationID)
        if wire.todoTitle != nil, destination != .todo || todoTitle == nil { return nil }
        if wire.taskPrompt != nil, destination != .today || taskPrompt == nil { return nil }
        if wire.conversationId != nil,
           destination != .today || conversationId == nil || wire.label != "Open task in Chat" { return nil }
        if conversationId != nil, todoTitle != nil || taskPrompt != nil { return nil }
        self.destination = destination
        self.todoTitle = todoTitle
        self.taskPrompt = taskPrompt
        self.conversationId = conversationId
    }

    private static func draft(_ text: String, limit: Int) -> String? {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let disallowed = CharacterSet.controlCharacters.union(.newlines)
        guard !cleaned.isEmpty, cleaned.utf16.count <= limit, text.rangeOfCharacter(from: disallowed) == nil else {
            return nil
        }
        return cleaned
    }

    private static func validConversationID(_ id: String) -> String? {
        (1...128).contains(id.utf8.count) && id.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        } ? id : nil
    }
}

struct LiveVoiceValuationJob: Decodable, Equatable, Hashable {
    enum Status: String, Decodable {
        case queued, running, completed, failed
        case needsInput = "needs_input"
    }

    let conversationId: String
    let status: Status
    let stage: String?
    let filename: String?
    let referenceId: String?

    let questions: LiveVoiceValuationQuestionBatch?
    let progress: LiveVoiceValuationProgress?
    let modelQuotaReached: Bool

    enum CodingKeys: CodingKey {
        case conversationId, status, stage, filename, referenceId, questions, progress, failureReason
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let id = try values.decode(String.self, forKey: .conversationId)
        guard Self.validConversationID(id) else {
            throw DecodingError.dataCorruptedError(
                forKey: .conversationId, in: values, debugDescription: "Invalid valuation conversation ID"
            )
        }
        conversationId = id
        status = try values.decode(Status.self, forKey: .status)
        stage = try values.decodeIfPresent(String.self, forKey: .stage)
        let name = try values.decodeIfPresent(String.self, forKey: .filename)
        filename = name.flatMap { name in
            name.utf16.count <= 512 && name.lowercased().hasSuffix(".docx")
                && name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\").union(.controlCharacters)) == nil
                ? name : nil
        }
        questions = status == .needsInput
            ? try? values.decodeIfPresent(LiveVoiceValuationQuestionBatch.self, forKey: .questions) : nil
        progress = try? values.decodeIfPresent(LiveVoiceValuationProgress.self, forKey: .progress)
        modelQuotaReached = status == .failed
            && (try? values.decode(String.self, forKey: .failureReason)) == "model_quota"
        let reference = try values.decodeIfPresent(String.self, forKey: .referenceId)
        referenceId = status == .completed ? reference.flatMap { UUID(uuidString: $0) == nil ? nil : $0 } : nil
    }

    func matchesReadyReport(_ result: ConversationResultReference) -> Bool {
        status == .completed && result.conversationID == conversationId && result.referenceID == referenceId
            && result.leafFilename.lowercased().hasSuffix(".docx")
            && result.contentType == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    }

    private static func validConversationID(_ id: String) -> Bool {
        (1...128).contains(id.utf8.count) && id.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }
}
