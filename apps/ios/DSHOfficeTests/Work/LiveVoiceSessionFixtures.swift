@testable import DSHOffice
import Foundation
import XCTest

@MainActor
func ringingVoice() async throws -> (LiveVoiceSession, VoiceSocketFixture, VoiceAudioFixture) {
    let socket = VoiceSocketFixture()
    let audio = VoiceAudioFixture()
    let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") { socket }
    session.start(expectGreeting: true)
    do {
        try await until("ringing") { await socket.commands.count == 1 && audio.isRinging }
        return (session, socket, audio)
    } catch {
        session.suspend()
        throw error
    }
}

@MainActor
func activeVoice() async throws -> (LiveVoiceSession, VoiceSocketFixture, VoiceAudioFixture) {
    let socket = VoiceSocketFixture()
    let audio = VoiceAudioFixture()
    let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") { socket }
    session.start()
    await socket.deliver(.string(#"{"type":"ready","playbackTiming":true,"serverTurns":true}"#))
    do {
        try await until("listening") { session.state == .listening }
        return (session, socket, audio)
    } catch {
        session.suspend()
        throw error
    }
}

@MainActor
func until(_ description: String, _ condition: () async -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < deadline {
        if await condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("Timed out waiting for \(description)")
    throw VoiceFixtureError.timeout
}

private enum VoiceFixtureError: Error {
    case timeout, closed
}

struct CapturedVoiceCommand: Decodable {
    let type: String
    let workspaceId: String?
    let organisationId: String?
    let sourceSessionId: String?
    let greet: Bool?
    let transcription: Bool?
    let serverTurns: Bool?
    let addressReview: Bool?
    let valuationJobs: Bool?
    let addressReviewId: String?
    let addressChoice: String?
    let playedMs: Int?
    let beforePlayback: Bool?
    let playbackSegment: String?
}

actor VoiceSocketFixture: LiveVoiceSocket {
    private typealias Frame = URLSessionWebSocketTask.Message
    private var inbox: [Frame] = []
    private var waiter: CheckedContinuation<Frame, any Error>?
    private(set) var closed = false
    private(set) var sentAudio: [Data] = []
    private(set) var commands: [CapturedVoiceCommand] = []
    var isAwaitingFrame: Bool { waiter != nil }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        switch message {
        case .data(let bytes): sentAudio.append(bytes)
        case .string(let text):
            commands.append(try JSONDecoder().decode(CapturedVoiceCommand.self, from: Data(text.utf8)))
        @unknown default: break
        }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        if closed { throw VoiceFixtureError.closed }
        if !inbox.isEmpty { return inbox.removeFirst() }
        return try await withCheckedThrowingContinuation { waiter = $0 }
    }

    func deliver(_ message: URLSessionWebSocketTask.Message) {
        if let waiter {
            self.waiter = nil
            waiter.resume(returning: message)
        } else {
            inbox.append(message)
        }
    }

    nonisolated func cancel(with _: URLSessionWebSocketTask.CloseCode, reason _: Data?) {
        Task { await close() }
    }

    private func close() {
        closed = true
        waiter?.resume(throwing: VoiceFixtureError.closed)
        waiter = nil
    }
}

@MainActor
final class VoiceAudioFixture: LiveVoiceAudioServing {
    var microphoneAllowed = true
    var ringbackFails = false
    var position = LiveVoicePlaybackPosition()
    private var onInput: (@MainActor (Data) -> Void)?
    private var onPlaybackDrained: (@MainActor () -> Void)?
    private var onInvalidated: (@MainActor () -> Void)?
    private(set) var playedFrames: [Data] = []
    private(set) var isPlaying = false
    private(set) var isRinging = false
    private(set) var startedWhileRinging = false
    private(set) var outputRoute = LiveVoiceOutputRoute.speaker
    private(set) var isActivitySoundPlaying = false
    private(set) var isMicrophoneMuted = false
    private var onOutputRouteChanged: (@MainActor (LiveVoiceOutputRoute) -> Void)?
    var started: Bool { onInput != nil }

    func requestMicrophonePermission() async -> Bool { microphoneAllowed }

    func startRingback(onInvalidated _: @escaping @MainActor () -> Void) throws {
        if ringbackFails { throw VoiceFixtureError.closed }
        isRinging = true
    }

    func stopRingback() { isRinging = false }

    func setOutputRoute(_ route: LiveVoiceOutputRoute) throws {
        outputRoute = route
        onOutputRouteChanged?(route)
    }

    func setOutputRouteChangeHandler(_ handler: (@MainActor (LiveVoiceOutputRoute) -> Void)?) {
        onOutputRouteChanged = handler
        handler?(outputRoute)
    }

    func setMicrophoneMuted(_ muted: Bool) { isMicrophoneMuted = muted }

    func startActivitySound() { isActivitySoundPlaying = true }

    func stopActivitySound() { isActivitySoundPlaying = false }

    func start(
        onInput: @escaping @MainActor (Data) -> Void,
        onPlaybackDrained: @escaping @MainActor () -> Void,
        onInvalidated: @escaping @MainActor () -> Void
    ) throws {
        startedWhileRinging = isRinging
        self.onInput = onInput
        self.onPlaybackDrained = onPlaybackDrained
        self.onInvalidated = onInvalidated
    }

    func capture(_ pcm: Data) { onInput?(pcm) }

    func interrupt() { onInvalidated?() }

    func beginPlaybackSegment(_ segment: String?) { position.segment = segment }

    func enqueuePlayback(_ pcm: Data) {
        playedFrames.append(pcm)
        isPlaying = true
    }

    func completePlayback() {
        isPlaying = false
        onPlaybackDrained?()
    }

    func resetPlaybackAfterRouteChange() {
        playedFrames.removeAll()
        completePlayback()
    }

    @discardableResult func clearPlayback() -> LiveVoicePlaybackPosition {
        isPlaying = false
        return position
    }

    func stop() {
        stopRingback()
        onInput = nil
        onPlaybackDrained = nil
        onInvalidated = nil
        isPlaying = false
        isMicrophoneMuted = false
    }
}

func voicePCM(milliseconds: Int, amplitude: Int16 = 0) -> Data {
    let samples = Array(repeating: amplitude.littleEndian, count: milliseconds * 24)
    return samples.withUnsafeBytes { Data($0) }
}
