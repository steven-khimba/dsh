import Foundation

struct LiveVoiceCommand: Encodable {
    enum Kind: String, Encodable {
        case start, commit, interrupt, end
    }

    let type: Kind
    var workspaceId: String?
    var organisationId: String?
    var sourceSessionId: String?
    var greet: Bool?
    var transcription: Bool?
    var playedMs: Int?
    var beforePlayback: Bool?
    var playbackSegment: String?
}

struct LiveVoiceServerEvent: Decodable {
    enum Kind: String, Decodable {
        case ready, transcript, thinking, working, reply, speaking, idle, draining, done, error
    }

    let type: Kind
    let final: Bool?
    let playbackTiming: Bool?
    let workspacePending: Bool?
    let playbackSegment: String?
    private let text: String?
    private let rawHandoffs: [LiveVoiceHandoff.Wire]?

    enum CodingKeys: String, CodingKey {
        case type, final, playbackTiming, workspacePending, playbackSegment, text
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
        return event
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
        let todoTitle: String?
        let taskPrompt: String?
    }

    let destination: Destination
    let todoTitle: String?
    let taskPrompt: String?
    var id: Destination { destination }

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
        case .today: taskPrompt == nil ? "Open Today" : "Review task in chat"
        }
    }

    init?(wire: Wire) {
        guard let destination = Destination(rawValue: wire.destination) else { return nil }
        let todoTitle = wire.todoTitle.flatMap { Self.draft($0, limit: 200) }
        let taskPrompt = wire.taskPrompt.flatMap { Self.draft($0, limit: 1_000) }
        if wire.todoTitle != nil, destination != .todo || todoTitle == nil { return nil }
        if wire.taskPrompt != nil, destination != .today || taskPrompt == nil { return nil }
        self.destination = destination
        self.todoTitle = todoTitle
        self.taskPrompt = taskPrompt
    }

    private static func draft(_ text: String, limit: Int) -> String? {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let disallowed = CharacterSet.controlCharacters.union(.newlines)
        guard !cleaned.isEmpty, cleaned.utf16.count <= limit, text.rangeOfCharacter(from: disallowed) == nil else {
            return nil
        }
        return cleaned
    }
}
