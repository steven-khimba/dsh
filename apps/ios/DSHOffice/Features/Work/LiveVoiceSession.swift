import Foundation
import Observation

@MainActor
@Observable
final class LiveVoiceSession {
    enum State: Equatable {
        case idle, connecting, greeting, listening, working, speaking, ending, completed, failed
    }

    private enum Greeting {
        case unavailable, requested, ready
    }

    let audio: any LiveVoiceAudioServing
    private let openSocket: @MainActor () async throws -> any LiveVoiceSocket
    private let startCommand: LiveVoiceCommand
    @ObservationIgnored private var reader: Task<Void, Never>?
    @ObservationIgnored let outbound = LiveVoiceOutboundWriter()
    @ObservationIgnored private var timeout: Task<Void, Never>?
    @ObservationIgnored var focusedCaptureTimeout: Task<Void, Never>?
    @ObservationIgnored private var socket: (any LiveVoiceSocket)?
    @ObservationIgnored var attempt: UUID?
    var providerSpeechCandidate = false
    var providerSpeechActive = false
    private var addressChoicePending = false
    @ObservationIgnored private var playbackTiming = false
    @ObservationIgnored var supportsPlaybackEvidence = false
    @ObservationIgnored private(set) var supportsMicrophoneStatus = false
    @ObservationIgnored private var playbackSegment: String?
    @ObservationIgnored private var acceptsPlayback = false
    @ObservationIgnored private var greeting = Greeting.unavailable
    @ObservationIgnored private var requestsTranscription = false
    @ObservationIgnored private var requestsValuationJobs = false
    @ObservationIgnored private var eventFailure: String?
    @ObservationIgnored private var workspacePending = false
    @ObservationIgnored private var activitySound: Bool?
    @ObservationIgnored private var requestsFocusedCapture = false

    private(set) var state = State.idle
    var message: String?
    private(set) var handoffs: [LiveVoiceHandoff] = []
    var outputRoute = LiveVoiceOutputRoute.speaker
    private(set) var activitySoundsEnabled = true
    private(set) var isPlayingReply = false
    var isMicrophoneMuted = false
    private(set) var callStartedAt: Date?
    private(set) var addressReview: LiveVoiceAddressReview?
    private(set) var valuationJob: LiveVoiceValuationJob?
    private(set) var valuationAnswer = LiveVoiceValuationAnswerState()
    var eircodeRecovery: EircodeRecovery?

    var canAnswerValuation: Bool {
        [.listening, .working, .speaking].contains(state) && valuationJob?.questions != nil
            && !valuationAnswer.isSubmitted
    }

    func answerValuation(_ batch: LiveVoiceValuationQuestionBatch, answers: [LiveVoiceValuationAnswer]) {
        guard canAnswerValuation, let id = attempt, let job = valuationJob,
              job.questions == batch, batch.accepts(answers) else { return }
        valuationAnswer.submission = .sending
        send(LiveVoiceCommand(
            type: .valuationAnswer, conversationId: job.conversationId, batchId: batch.batchId, answers: answers
        ), id: id)
    }

    var canChooseAddress: Bool {
        state == .listening && addressReview != nil && !addressChoicePending
            && !providerSpeechActive && !isPlayingReply && !audio.isPlaying
    }

    var isActive: Bool {
        switch state {
        case .connecting, .greeting, .listening, .working, .speaking, .ending: true
        case .idle, .completed, .failed: false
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
            type: .start, workspaceId: workspaceID, organisationId: organisationID, sourceSessionId: sourceSessionID,
            serverTurns: true, addressReview: true
        )
    }

    isolated deinit {
        if attempt != nil { reset() }
    }

    func start(
        expectGreeting: Bool = false, saveTranscript: Bool = false,
        supportsValuationJobs: Bool = false, supportsFocusedCapture: Bool = false
    ) {
        guard !isActive else { return }
        let id = UUID()
        attempt = id
        greeting = expectGreeting ? .requested : .unavailable
        requestsTranscription = saveTranscript
        requestsValuationJobs = supportsValuationJobs
        requestsFocusedCapture = supportsFocusedCapture
        valuationJob = nil
        valuationAnswer = LiveVoiceValuationAnswerState()
        eircodeRecovery = nil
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
        valuationJob = nil
        valuationAnswer = LiveVoiceValuationAnswerState()
        handoffs.removeAll()
        message = nil
        state = .idle
    }

    func setActivitySoundsEnabled(_ enabled: Bool) {
        activitySoundsEnabled = enabled
        updateActivitySound()
    }

    func chooseAddress(_ choice: LiveVoiceAddressChoice) {
        guard canChooseAddress, let id = attempt, let review = addressReview else { return }
        addressChoicePending = true
        send(LiveVoiceCommand(type: .addressChoice, addressReviewId: review.id, addressChoice: choice), id: id)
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
        if requestsValuationJobs { command.valuationJobs = true }
        if requestsFocusedCapture { command.focusedCapture = true }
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
        focusedCaptureTimeout?.cancel()
        focusedCaptureTimeout = nil
        reader?.cancel()
        reader = nil
        outbound.reset()
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        releaseAudio()
    }

    private func releaseAudio() {
        audio.stopActivitySound()
        audio.setOutputRouteChangeHandler(nil)
        audio.stop()
        outbound.reset()
        providerSpeechCandidate = false
        providerSpeechActive = false
        audio.setPlaybackDucked(false)
        acceptsPlayback = false
        isPlayingReply = false
        isMicrophoneMuted = false
        callStartedAt = nil
        addressReview = nil
        addressChoicePending = false
        eircodeRecovery = nil
        greeting = .unavailable
        requestsTranscription = false
        requestsValuationJobs = false
        playbackSegment = nil
        playbackTiming = false
        supportsPlaybackEvidence = false
        supportsMicrophoneStatus = false
        workspacePending = false
        activitySound = nil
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

    func send(_ command: LiveVoiceCommand, id: UUID) {
        guard let data = try? JSONEncoder().encode(command) else {
            finish(id, failure: "The live voice command could not be sent.")
            return
        }
        enqueue(.string(String(decoding: data, as: UTF8.self)), id: id)
    }

    private func enqueue(_ frame: URLSessionWebSocketTask.Message, id: UUID) {
        guard attempt == id, let socket else { return }
        let accepted = outbound.enqueue(frame, gap: encodedCaptureGap(), socket: socket) { [weak self] in
            self?.connectionFailed(id)
        }
        if !accepted { finish(id, failure: "The live voice connection is too slow. Accepted work may still finish.") }
    }

    private func reportCaptureGap(_ id: UUID) {
        guard attempt == id, let socket, let gap = encodedCaptureGap() else { return }
        outbound.reportGap(gap, socket: socket) { [weak self] in self?.connectionFailed(id) }
    }

    private func encodedCaptureGap() -> URLSessionWebSocketTask.Message? {
        guard let data = try? JSONEncoder().encode(LiveVoiceCommand(type: .captureGap)) else { return nil }
        return .string(String(decoding: data, as: UTF8.self))
    }
}

extension LiveVoiceSession {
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
        case .speechCandidate: beginProviderSpeechCandidate(id)
        case .speechRejected: rejectProviderSpeechCandidate(id)
        case .speechStarted: beginProviderSpeech(id)
        case .speechStopped:
            guard providerSpeechActive else { return }
            providerSpeechActive = false
            state = .working
            updateActivitySound()
        case .transcript where event.final == true && state == .listening,
             .thinking where state == .listening:
            state = .working
            updateActivitySound()
        case .transcript, .thinking:
            break
        case .working: updateWorkspaceActivity(event)
        case .reply: addHandoffs(event.handoffs)
        case .valuationJob:
            valuationJob = event.valuationJob
            valuationAnswer.update(job: valuationJob)
        case .valuationAnswerResult:
            valuationAnswer.accept(event)
        case .eircodeRecovery:
            updateEircodeRecovery(event)
        case .focusCapture:
            updateFocusedCapture(event)
        case .addressReview, .addressReviewClosed: updateAddressReview(event.addressReview)
        case .speaking where state == .connecting && greeting == .ready:
            audio.stopActivitySound()
            playbackSegment = event.playbackSegment
            acceptsPlayback = true
        case .speaking where state == .greeting:
            audio.stopActivitySound()
            playbackSegment = event.playbackSegment
            audio.beginPlaybackSegment(playbackSegment)
        case .speaking:
            guard [.listening, .working, .speaking].contains(state), !providerSpeechActive else { return }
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

    func updateWorkspaceActivity(_ event: LiveVoiceServerEvent) {
        workspacePending = event.workspacePending == true
        activitySound = event.activitySound
        updateActivitySound()
    }

    func addHandoffs(_ additions: [LiveVoiceHandoff]) {
        guard state != .connecting else { return }
        for handoff in additions {
            handoffs.removeAll { $0.id == handoff.id }
            handoffs.append(handoff)
        }
        handoffs = Array(handoffs.suffix(4))
    }

    func updateAddressReview(_ review: LiveVoiceAddressReview?) {
        guard isActive, state != .connecting, state != .ending else { return }
        if let review, addressReview?.id == review.id { return }
        addressReview = review
        addressChoicePending = false
    }

    func handleError(_ failure: String, id: UUID) {
        if state == .connecting || state == .greeting {
            finish(id, failure: failure)
            return
        }
        eventFailure = failure
        message = failure
        addressChoicePending = false
        activitySound = false
        audio.stopActivitySound()
        acceptsPlayback = false
        playbackSegment = nil
        audio.clearPlayback()
        isPlayingReply = false
        if state == .speaking || state == .working { state = .listening }
    }

    func ready(_ event: LiveVoiceServerEvent, id: UUID) {
        guard event.serverTurns == true else {
            finish(id, failure: "Live voice needs a server update. Try again later.")
            return
        }
        playbackTiming = event.playbackTiming == true
        supportsPlaybackEvidence = event.playbackEvidence == true
        supportsMicrophoneStatus = event.microphoneStatus == true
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
        isPlayingReply = audio.isPlaying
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
            }, onCaptureGap: { [weak self] in
                self?.reportCaptureGap(id)
            }, onPlaybackRendered: { [weak self] segment, delay, route in
                self?.reportPlaybackRendered(segment: segment, delay: delay, route: route, id: id)
            }, onPlaybackDrained: { [weak self] in
                self?.playbackDrained(id)
            }, onInvalidated: { [weak self] in
                self?.beginEnding(
                    id, sendEnd: true, interruption: "Live audio was interrupted. Accepted work can still finish."
                )
            })
            callStartedAt = Date()
            return true
        } catch {
            finish(id, failure: "Live audio could not start. Check your microphone and try again.")
            return false
        }
    }

    func playbackDrained(_ id: UUID) {
        guard attempt == id else { return }
        isPlayingReply = false
        if !acceptsPlayback, state == .greeting || state == .speaking {
            listen()
        }
        updateActivitySound()
    }

    func input(_ pcm: Data, id: UUID) {
        guard attempt == id, [.listening, .working, .speaking].contains(state),
              !pcm.isEmpty, pcm.count <= 64 * 1_024, pcm.count.isMultiple(of: 2) else { return }
        if let focus = eircodeRecovery?.state {
            switch focus {
            case .starting, .ending, .submitted, .unavailable, .declining:
                return
            case .offered:
                break
            case .capturing:
                if !isMicrophoneMuted { enqueue(.data(pcm), id: id) }
                return
            }
        }
        // Keep provider turn detection running with synthetic silence while the microphone is muted.
        enqueue(.data(isMicrophoneMuted ? Data(count: pcm.count) : pcm), id: id)
    }

    func updateActivitySound() {
        let canPlay = state == .working || state == .listening
        let serverRequestsSound = activitySound ?? workspacePending
        let shouldPlay = activitySoundsEnabled && serverRequestsSound && canPlay && !providerSpeechActive
            && !isPlayingReply && !audio.isPlaying
        if shouldPlay { audio.startActivitySound() } else { audio.stopActivitySound() }
    }

    func beginProviderSpeech(_ id: UUID) {
        guard [.listening, .working, .speaking].contains(state), !providerSpeechActive else { return }
        providerSpeechCandidate = false
        providerSpeechActive = true
        audio.setPlaybackDucked(false)
        audio.stopActivitySound()
        handoffs.removeAll { $0.conversationId == nil }
        message = nil
        eventFailure = nil
        let beforePlayback = playbackTiming && state == .working && !audio.isPlaying
        let reportPlayback = playbackTiming && (audio.isPlaying || state == .speaking)
        acceptsPlayback = false
        let position = audio.clearPlayback()
        isPlayingReply = false
        send(LiveVoiceCommand(
            type: .interrupt,
            playedMs: reportPlayback ? min(position.playedMilliseconds, 120_000) : nil,
            beforePlayback: beforePlayback ? true : nil,
            playbackSegment: reportPlayback ? position.segment ?? playbackSegment : nil
        ), id: id)
        playbackSegment = nil
        if attempt == id { state = .listening }
    }

}
