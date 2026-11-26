import Foundation
import Observation

protocol LiveVoiceSocket: Sendable {
    func send(_ message: URLSessionWebSocketTask.Message) async throws
    func receive() async throws -> URLSessionWebSocketTask.Message
    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?)
}

extension URLSessionWebSocketTask: LiveVoiceSocket {}

@MainActor
protocol LiveVoiceAudioServing: AnyObject {
    var isPlaying: Bool { get }
    var outputRoute: LiveVoiceOutputRoute { get }
    func requestMicrophonePermission() async -> Bool
    func startRingback(onInvalidated: @escaping @MainActor () -> Void) throws
    func stopRingback()
    func setOutputRoute(_ route: LiveVoiceOutputRoute) throws
    func setOutputRouteChangeHandler(_ handler: (@MainActor (LiveVoiceOutputRoute) -> Void)?)
    func startActivitySound()
    func stopActivitySound()
    func start(
        onInput: @escaping @MainActor (Data) -> Void,
        onPlaybackDrained: @escaping @MainActor () -> Void,
        onInvalidated: @escaping @MainActor () -> Void
    ) throws
    func beginPlaybackSegment(_ segment: String?)
    func enqueuePlayback(_ pcm: Data)
    @discardableResult func clearPlayback() -> LiveVoicePlaybackPosition
    func stop()
}

extension LiveVoiceAudio: LiveVoiceAudioServing {}

@MainActor
@Observable
final class LiveVoiceSession {
    enum State: Equatable {
        case idle, connecting, greeting, listening, working, speaking, ending, completed, failed
    }

    private enum Greeting {
        case unavailable, requested, ready
    }

    private let audio: any LiveVoiceAudioServing
    private let openSocket: @MainActor () async throws -> any LiveVoiceSocket
    private let startCommand: LiveVoiceCommand
    @ObservationIgnored private var reader: Task<Void, Never>?
    @ObservationIgnored private var writer: Task<Void, Never>?
    @ObservationIgnored private var timeout: Task<Void, Never>?
    @ObservationIgnored private var socket: (any LiveVoiceSocket)?
    @ObservationIgnored private var attempt: UUID?
    @ObservationIgnored private var frames: [URLSessionWebSocketTask.Message] = []
    @ObservationIgnored private var speech = LiveVoiceSpeech()
    @ObservationIgnored private var playbackTiming = false
    @ObservationIgnored private var playbackSegment: String?
    @ObservationIgnored private var acceptsPlayback = false
    @ObservationIgnored private var greeting = Greeting.unavailable
    @ObservationIgnored private var requestsTranscription = false
    @ObservationIgnored private var eventFailure: String?
    @ObservationIgnored private var workspacePending = false

    private(set) var state = State.idle
    private(set) var message: String?
    private(set) var handoffs: [LiveVoiceHandoff] = []
    private(set) var outputRoute = LiveVoiceOutputRoute.speaker
    private(set) var activitySoundsEnabled = true

    var isActive: Bool {
        switch state {
        case .connecting, .greeting, .listening, .working, .speaking, .ending: true
        case .idle, .completed, .failed: false
        }
    }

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

    init(
        audio: any LiveVoiceAudioServing, organisationID: String, workspaceID: String,
        sourceSessionID: String? = nil, openSocket: @escaping @MainActor () async throws -> any LiveVoiceSocket
    ) {
        self.audio = audio
        outputRoute = audio.outputRoute
        self.openSocket = openSocket
        startCommand = LiveVoiceCommand(
            type: .start, workspaceId: workspaceID, organisationId: organisationID, sourceSessionId: sourceSessionID
        )
    }

    isolated deinit {
        if attempt != nil { reset() }
    }

    func start(expectGreeting: Bool = false, saveTranscript: Bool = false) {
        guard !isActive else { return }
        let id = UUID()
        attempt = id
        greeting = expectGreeting ? .requested : .unavailable
        requestsTranscription = saveTranscript
        handoffs.removeAll()
        message = nil
        state = .connecting
        audio.setOutputRouteChangeHandler { [weak self] route in self?.outputRoute = route }
        reader = Task { [weak self, audio, openSocket] in
            guard !Task.isCancelled else { return }
            guard await audio.requestMicrophonePermission() else {
                self?.finish(id, failure: "Allow microphone access in Settings to use live voice.")
                return
            }
            guard !Task.isCancelled, self?.beginRinging(id) == true else { return }
            do {
                let connection = try await openSocket()
                guard self?.attach(connection, id: id) == true else {
                    connection.cancel(with: .normalClosure, reason: nil)
                    return
                }
                while !Task.isCancelled {
                    let frame = try await connection.receive()
                    guard self?.receive(frame, id: id) == true else { return }
                }
            } catch {
                self?.connectionFailed(id)
            }
        }
    }

    func end() {
        guard let id = attempt else { return }
        if state == .connecting {
            finish(id)
        } else if state != .ending {
            beginEnding(id, sendEnd: true)
        }
    }

    func suspend() {
        // Closing the socket makes the gateway finish work it already accepted.
        reset()
        handoffs.removeAll()
        message = nil
        state = .idle
    }

    func dismiss() {
        guard !isActive else { return }
        suspend()
    }

    func selectOutputRoute(_ route: LiveVoiceOutputRoute) {
        guard route != .external else { return }
        do {
            try audio.setOutputRoute(route)
            outputRoute = audio.outputRoute
        } catch {
            message = "The audio route could not be changed."
        }
    }

    func setActivitySoundsEnabled(_ enabled: Bool) {
        activitySoundsEnabled = enabled
        updateActivitySound()
    }

    private func beginRinging(_ id: UUID) -> Bool {
        guard attempt == id else { return false }
        do {
            try audio.startRingback { [weak self] in
                self?.finish(id, failure: "Live audio was interrupted. Try again.")
            }
        } catch {
            finish(id, failure: "Live audio could not start. Check your speaker and try again.")
            return false
        }
        scheduleTimeout(
            id, after: .seconds(85), message: "Live voice could not connect. Try again or continue by typing."
        )
        return true
    }

    private func attach(_ connection: any LiveVoiceSocket, id: UUID) -> Bool {
        guard attempt == id else { return false }
        socket = connection
        var command = startCommand
        if greeting == .requested { command.greet = true }
        if requestsTranscription { command.transcription = true }
        send(command, id: id)
        return true
    }

    private func scheduleTimeout(_ id: UUID, after duration: Duration, message: String) {
        timeout?.cancel()
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: duration) } catch { return }
            self?.finish(id, failure: message)
        }
    }

    private func connectionFailed(_ id: UUID) {
        let fallback: String
        switch state {
        case .connecting where greeting != .ready:
            fallback = "Live voice could not connect. Try again or continue by typing."
        case .connecting, .greeting:
            fallback = Self.greetingFailure
        default:
            fallback = "The live voice connection ended. Accepted work may still finish."
        }
        finish(id, failure: eventFailure ?? fallback)
    }

    private func reset() {
        attempt = nil
        eventFailure = nil
        timeout?.cancel()
        timeout = nil
        reader?.cancel()
        reader = nil
        writer?.cancel()
        writer = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        releaseAudio()
    }

    private func releaseAudio() {
        audio.stopActivitySound()
        audio.setOutputRouteChangeHandler(nil)
        audio.stop()
        frames.removeAll()
        speech = LiveVoiceSpeech()
        acceptsPlayback = false
        greeting = .unavailable
        requestsTranscription = false
        playbackSegment = nil
        playbackTiming = false
        workspacePending = false
    }

    private func finish(_ id: UUID, failure: String? = nil, notice: String? = nil) {
        guard attempt == id else { return }
        reset()
        if failure != nil { handoffs.removeAll() }
        message = failure ?? notice
        state = failure == nil ? .completed : .failed
    }

    private func beginEnding(_ id: UUID, sendEnd: Bool, interruption: String? = nil) {
        guard attempt == id, state != .ending else { return }
        state = .ending
        message = interruption
        releaseAudio()
        if sendEnd { send(LiveVoiceCommand(type: .end), id: id) }
        scheduleTimeout(id, after: .seconds(130), message: "Live voice ended before the result could be confirmed.")
    }

    private func send(_ command: LiveVoiceCommand, id: UUID) {
        guard let data = try? JSONEncoder().encode(command) else {
            finish(id, failure: "The live voice command could not be sent.")
            return
        }
        enqueue(.string(String(decoding: data, as: UTF8.self)), id: id)
    }

    private func enqueue(_ frame: URLSessionWebSocketTask.Message, id: UUID) {
        guard attempt == id, let socket else { return }
        guard frames.count < 16 else {
            finish(id, failure: "The live voice connection is too slow. Accepted work may still finish.")
            return
        }
        frames.append(frame)
        guard writer == nil else { return }
        writer = Task { [weak self] in
            do {
                while !Task.isCancelled, let next = self?.nextFrame(id) { try await socket.send(next) }
            } catch {
                self?.connectionFailed(id)
            }
        }
    }

    private func nextFrame(_ id: UUID) -> URLSessionWebSocketTask.Message? {
        guard attempt == id else { return nil }
        guard !frames.isEmpty else {
            writer = nil
            return nil
        }
        return frames.removeFirst()
    }
}

private extension LiveVoiceSession {
    func receive(_ frame: URLSessionWebSocketTask.Message, id: UUID) -> Bool {
        guard attempt == id else { return false }
        switch frame {
        case .data(let data):
            play(data, id: id)
        case .string(let text):
            if let event = LiveVoiceServerEvent.parse(text) { handle(event, id: id) }
        @unknown default:
            break
        }
        return attempt == id
    }

    func handle(_ event: LiveVoiceServerEvent, id: UUID) {
        switch event.type {
        case .ready:
            if state == .connecting { ready(event, id: id) }
        case .transcript:
            if event.final == true, state == .listening {
                state = .working
                updateActivitySound()
            }
        case .thinking:
            if state == .listening {
                state = .working
                updateActivitySound()
            }
        case .working:
            workspacePending = event.workspacePending == true
            updateActivitySound()
        case .reply:
            guard state != .connecting else { return }
            for handoff in event.handoffs {
                handoffs.removeAll { $0.destination == handoff.destination }
                handoffs.append(handoff)
            }
            handoffs = Array(handoffs.suffix(4))
        case .speaking where state == .connecting && greeting == .ready:
            audio.stopActivitySound()
            playbackSegment = event.playbackSegment
            acceptsPlayback = true
        case .speaking where state == .greeting:
            audio.stopActivitySound()
            playbackSegment = event.playbackSegment
            audio.beginPlaybackSegment(playbackSegment)
        case .speaking:
            guard state == .listening || state == .working || state == .speaking, !speech.isSpeaking else { return }
            playbackSegment = event.playbackSegment
            audio.beginPlaybackSegment(playbackSegment)
            acceptsPlayback = true
            state = .speaking
            audio.stopActivitySound()
        case .idle:
            guard [.greeting, .listening, .working, .speaking].contains(state) else { return }
            acceptsPlayback = false
            eventFailure = nil
            message = nil
            if !audio.isPlaying { listen() }
            updateActivitySound()
        case .draining:
            beginEnding(id, sendEnd: false)
        case .done:
            let answerFailure = state == .connecting || state == .greeting ? Self.greetingFailure : nil
            finish(id, failure: eventFailure ?? answerFailure, notice: state == .ending ? message : nil)
        case .error:
            handleError(event.errorMessage, id: id)
        }
    }

    func handleError(_ failure: String, id: UUID) {
        if state == .connecting || state == .greeting {
            finish(id, failure: failure)
            return
        }
        eventFailure = failure
        message = failure
        acceptsPlayback = false
        playbackSegment = nil
        audio.clearPlayback()
        if state == .speaking || state == .working { state = .listening }
    }

    func ready(_ event: LiveVoiceServerEvent, id: UUID) {
        playbackTiming = event.playbackTiming == true
        if greeting == .requested {
            guard startAudio(id) else { return }
            greeting = .ready
            scheduleTimeout(id, after: .seconds(22), message: Self.greetingFailure)
        } else if greeting == .unavailable, startAudio(id) {
            audio.stopRingback()
            listen()
        }
    }

    static let greetingFailure = "Reagent could not answer the call. Please try again."

    func play(_ data: Data, id: UUID) {
        guard acceptsPlayback, !data.isEmpty, data.count.isMultiple(of: 2), data.count <= 512 * 1_024 else { return }
        if state == .connecting {
            audio.stopRingback()
            audio.beginPlaybackSegment(playbackSegment)
            state = .greeting
        }
        audio.enqueuePlayback(data)
    }

    func listen() {
        timeout?.cancel()
        timeout = nil
        state = .listening
    }

    func startAudio(_ id: UUID) -> Bool {
        do {
            try audio.start(onInput: { [weak self] pcm in
                self?.input(pcm, id: id)
            }, onPlaybackDrained: { [weak self] in
                self?.playbackDrained(id)
            }, onInvalidated: { [weak self] in
                self?.beginEnding(
                    id, sendEnd: true, interruption: "Live audio was interrupted. Accepted work can still finish."
                )
            })
            return true
        } catch {
            finish(id, failure: "Live audio could not start. Check your microphone and try again.")
            return false
        }
    }

    func playbackDrained(_ id: UUID) {
        guard attempt == id, !acceptsPlayback, state == .greeting || state == .speaking else { return }
        listen()
    }

    func input(_ pcm: Data, id: UUID) {
        guard attempt == id, state != .connecting, state != .ending else { return }
        if state == .greeting {
            if !acceptsPlayback, !audio.isPlaying { listen() }
            return
        }
        if state == .speaking, !acceptsPlayback, !audio.isPlaying { state = .listening }
        let update = speech.consume(pcm)
        if update.started {
            audio.stopActivitySound()
            interruptIfNeeded(id)
        }
        for bytes in update.frames { enqueue(.data(bytes), id: id) }
        if update.ended {
            send(LiveVoiceCommand(type: .commit), id: id)
            if attempt == id { state = .working }
            updateActivitySound()
        }
    }

    func updateActivitySound() {
        let canPlay = state == .working || state == .listening
        let shouldPlay = activitySoundsEnabled && workspacePending && canPlay && !speech.isSpeaking
        if shouldPlay { audio.startActivitySound() } else { audio.stopActivitySound() }
    }

    func interruptIfNeeded(_ id: UUID) {
        handoffs.removeAll()
        message = nil
        eventFailure = nil
        let beforePlayback = playbackTiming && state == .working && !audio.isPlaying
        guard beforePlayback || audio.isPlaying || state == .speaking else { return }
        acceptsPlayback = false
        let position = audio.clearPlayback()
        send(LiveVoiceCommand(
            type: .interrupt,
            playedMs: playbackTiming && !beforePlayback ? min(position.playedMilliseconds, 120_000) : nil,
            beforePlayback: beforePlayback ? true : nil,
            playbackSegment: playbackTiming && !beforePlayback ? position.segment ?? playbackSegment : nil
        ), id: id)
        playbackSegment = nil
        if attempt == id { state = .listening }
    }
}

struct LiveVoiceSpeech {
    struct Update {
        var frames: [Data] = []
        var started = false
        var ended = false
    }

    private static let preRollBytes = 24_000 * 2 * 120 / 1_000
    private static let pauseBytes = 24_000 * 2 * 500 / 1_000
    private var preRoll = Data()
    private var quietBytes = 0
    private var backgroundRMS = 0.001
    private(set) var isSpeaking = false

    private static func validFrame(_ frame: Data) -> Bool {
        !frame.isEmpty && frame.count <= 64 * 1_024 && frame.count.isMultiple(of: 2)
    }

    mutating func consume(_ frame: Data) -> Update {
        guard Self.validFrame(frame) else { return Update() }
        let rms = Self.rms(frame)
        let threshold = isSpeaking ? max(0.003, backgroundRMS * 1.6) : max(0.004, backgroundRMS * 2.5)
        let audible = rms >= threshold
        let started = audible && !isSpeaking
        guard isSpeaking || audible else {
            backgroundRMS += (min(rms, 0.012) - backgroundRMS) * 0.12
            preRoll.append(frame)
            if preRoll.count > Self.preRollBytes { preRoll.removeFirst(preRoll.count - Self.preRollBytes) }
            return Update()
        }
        let frames = started && !preRoll.isEmpty ? [preRoll, frame] : [frame]
        preRoll.removeAll()
        quietBytes = audible ? 0 : quietBytes + frame.count
        let ended = quietBytes >= Self.pauseBytes
        isSpeaking = !ended
        if ended { quietBytes = 0 }
        return Update(frames: frames, started: started, ended: ended)
    }

    private static func rms(_ pcm: Data) -> Double {
        let sum = pcm.withUnsafeBytes { bytes in
            stride(from: 0, to: bytes.count, by: 2).reduce(0.0) { total, offset in
                let value = bytes.loadUnaligned(fromByteOffset: offset, as: Int16.self)
                let normalised = Double(Int16(littleEndian: value)) / 32_768
                return total + normalised * normalised
            }
        }
        return (sum / Double(pcm.count / 2)).squareRoot()
    }
}
