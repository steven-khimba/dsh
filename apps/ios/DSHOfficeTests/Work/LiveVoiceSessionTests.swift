@testable import DSHOffice
import AVFAudio
import Foundation
import XCTest

@MainActor
final class LiveVoiceSessionTests: XCTestCase {
    func testAcceptedWorkspaceWorkControlsActivitySound() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }

        await socket.deliver(.string(#"{"type":"thinking"}"#))
        try await until("thinking") { session.state == .working }
        XCTAssertFalse(audio.isActivitySoundPlaying)

        await socket.deliver(.string(#"{"type":"working","workspacePending":true}"#))
        try await until("activity sound") { audio.isActivitySoundPlaying }

        await socket.deliver(.string(#"{"type":"speaking","playbackSegment":"c0247c3e-d40a-43f7-9c45-8a4f0502ed65"}"#))
        try await until("activity sound stopped") { !audio.isActivitySoundPlaying }
        await socket.deliver(.string(#"{"type":"idle"}"#))
        try await until("activity sound resumed") { audio.isActivitySoundPlaying }

        audio.capture(voicePCM(milliseconds: 100, amplitude: 4_000))
        XCTAssertFalse(audio.isActivitySoundPlaying)
        audio.capture(voicePCM(milliseconds: 500))
        try await until("activity sound resumed after caller") { audio.isActivitySoundPlaying }

        await socket.deliver(.string(#"{"type":"working","workspacePending":false}"#))
        try await until("activity sound completed") { !audio.isActivitySoundPlaying }
    }

    func testActivitySoundCanBeDisabledAndOutputRouteSelected() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }

        session.selectOutputRoute(.receiver)
        XCTAssertEqual(audio.outputRoute, .receiver)
        XCTAssertEqual(session.outputRoute, .receiver)
        session.selectOutputRoute(.speaker)
        XCTAssertEqual(audio.outputRoute, .speaker)

        session.setActivitySoundsEnabled(false)
        await socket.deliver(.string(#"{"type":"thinking"}"#))
        await socket.deliver(.string(#"{"type":"working","workspacePending":true}"#))
        try await until("workspace working") { session.state == .working }
        XCTAssertFalse(audio.isActivitySoundPlaying)
    }

    func testHandshakeAudioCommitAndGracefulEnd() async throws {
        let socket = VoiceSocketFixture()
        let audio = VoiceAudioFixture()
        let session = LiveVoiceSession(
            audio: audio, organisationID: "coonan", workspaceID: "workspace", sourceSessionID: "conversation"
        ) { socket }
        defer { session.suspend() }
        session.start()

        try await until("start command") { await socket.commands.count == 1 }
        let start = await socket.commands.first
        XCTAssertEqual(start?.type, "start")
        XCTAssertEqual(start?.workspaceId, "workspace")
        XCTAssertEqual(start?.organisationId, "coonan")
        XCTAssertEqual(start?.sourceSessionId, "conversation")
        XCTAssertNil(start?.greet)
        XCTAssertNil(start?.transcription)
        XCTAssertTrue(audio.isRinging)
        XCTAssertFalse(audio.started)

        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true}"#))
        try await until("listening") { session.state == .listening }
        XCTAssertFalse(audio.isRinging)
        XCTAssertTrue(audio.started)
        audio.capture(voicePCM(milliseconds: 100, amplitude: 4_000))
        audio.capture(voicePCM(milliseconds: 200))
        audio.capture(voicePCM(milliseconds: 300))
        try await until("commit command") { await socket.commands.count == 2 }
        let capturedFrames = await socket.sentAudio
        XCTAssertEqual(capturedFrames.map(\.count), [4_800, 9_600, 14_400])
        let commit = await socket.commands.last
        XCTAssertEqual(commit?.type, "commit")
        XCTAssertEqual(session.state, .working)

        session.end()
        XCTAssertFalse(audio.started)
        XCTAssertEqual(session.state, .ending)
        try await until("end command") { await socket.commands.count == 3 }
        let end = await socket.commands.last
        XCTAssertEqual(end?.type, "end")
        await socket.deliver(.string("""
        {"type":"reply","handoffs":[{"destination":"#todo","todoTitle":"Review terms"}]}
        """))
        await socket.deliver(.string(#"{"type":"done"}"#))
        try await until("completion") { session.state == .completed }
        XCTAssertEqual(session.handoffs.map(\.todoTitle), ["Review terms"])
        XCTAssertFalse(session.isActive)
        session.dismiss()
        XCTAssertTrue(session.handoffs.isEmpty)
    }

    func testAdvertisedTranscriptionIsExplicitInStartCommand() async throws {
        let socket = VoiceSocketFixture()
        let audio = VoiceAudioFixture()
        let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") { socket }
        defer { session.suspend() }

        session.start(expectGreeting: true, saveTranscript: true)

        try await until("transcribed start command") { await socket.commands.count == 1 }
        let start = await socket.commands.first
        XCTAssertEqual(start?.type, "start")
        XCTAssertEqual(start?.greet, true)
        XCTAssertEqual(start?.transcription, true)
    }

    func testCapabilityDecodesOptionalTranscriptSupportForLegacyServers() throws {
        let decoder = JSONDecoder()
        let current = try decoder.decode(
            LiveVoiceCapability.self,
            from: Data(
                #"{"enabled":true,"consentRequired":false,"supportsGreeting":true,"transcriptionEnabled":true}"#.utf8
            )
        )
        XCTAssertEqual(current.transcriptionEnabled, true)

        let legacy = try decoder.decode(
            LiveVoiceCapability.self,
            from: Data(#"{"enabled":true,"consentRequired":false,"supportsGreeting":true}"#.utf8)
        )
        XCTAssertNil(legacy.transcriptionEnabled)
    }

    func testBargeInUsesPlaybackPositionAndDropsOldAudio() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let segment = "8ea7650a-afc6-400d-aba5-87734dd16896"
        await socket.deliver(.string("""
        {"type":"speaking","playbackSegment":"\(segment)"}
        """))
        let pcm = voicePCM(milliseconds: 1_500, amplitude: 2_000)
        await socket.deliver(.data(pcm))
        try await until("playback") { audio.playedFrames == [pcm] }
        audio.position.playedMilliseconds = 25
        audio.capture(voicePCM(milliseconds: 100, amplitude: 4_000))
        await socket.deliver(.data(pcm))
        await socket.deliver(.string(##"{"type":"reply","handoffs":[{"destination":"#people"}]}"##))
        try await until("reply after interrupted audio") { session.handoffs.count == 1 }
        try await until("interrupt command") { await socket.commands.count == 2 }
        let interrupt = await socket.commands.last
        XCTAssertEqual(interrupt?.type, "interrupt")
        XCTAssertEqual(interrupt?.playbackSegment, segment)
        XCTAssertEqual(interrupt?.playedMs, 25)
        XCTAssertNil(interrupt?.beforePlayback)
        XCTAssertEqual(audio.playedFrames, [pcm])
        XCTAssertFalse(audio.isPlaying)
    }

    func testBargeInBeforePlaybackOmitsAnEarlierSegment() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        audio.position = LiveVoicePlaybackPosition(
            playedMilliseconds: 80, segment: "8ea7650a-afc6-400d-aba5-87734dd16896"
        )
        await socket.deliver(.string(#"{"type":"thinking"}"#))
        try await until("working") { session.state == .working }
        audio.capture(voicePCM(milliseconds: 100, amplitude: 4_000))
        try await until("interrupt command") { await socket.commands.count == 2 }
        let interrupt = await socket.commands.last
        XCTAssertEqual(interrupt?.type, "interrupt")
        XCTAssertEqual(interrupt?.beforePlayback, true)
        XCTAssertNil(interrupt?.playbackSegment)
        XCTAssertNil(interrupt?.playedMs)
    }

    func testMicrophoneDenialDoesNotOpenSocket() async throws {
        let audio = VoiceAudioFixture()
        audio.microphoneAllowed = false
        var didOpen = false
        let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") {
            didOpen = true
            return VoiceSocketFixture()
        }
        session.start()
        try await until("permission failure") { session.state == .failed }
        XCTAssertFalse(didOpen)
        XCTAssertFalse(audio.started)
        XCTAssertFalse(audio.isRinging)
    }

    func testRingbackFailureDoesNotWaitOrOpenSocket() async throws {
        let audio = VoiceAudioFixture()
        audio.ringbackFails = true
        var didOpen = false
        let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") {
            didOpen = true
            return VoiceSocketFixture()
        }
        session.start(expectGreeting: true)
        try await until("ringback failure") { session.state == .failed }
        XCTAssertEqual(session.message, "Live audio could not start. Check your speaker and try again.")
        XCTAssertFalse(didOpen)
        XCTAssertFalse(audio.isRinging)
    }

    func testLateSocketFromSuspendedAttemptCannotReplaceRetry() async throws {
        let staleSocket = VoiceSocketFixture()
        let retrySocket = VoiceSocketFixture()
        let audio = VoiceAudioFixture()
        var openCount = 0
        var firstOpen: CheckedContinuation<any LiveVoiceSocket, any Error>?
        let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") {
            openCount += 1
            if openCount == 1 {
                return try await withCheckedThrowingContinuation { firstOpen = $0 }
            }
            return retrySocket
        }
        defer { session.suspend() }

        session.start()
        try await until("first socket request") { firstOpen != nil }
        session.suspend()
        session.start()
        try await until("retry start") { await retrySocket.commands.count == 1 }
        await retrySocket.deliver(.string(#"{"type":"ready","playbackTiming":true}"#))
        try await until("retry listening") { session.state == .listening }

        firstOpen?.resume(returning: staleSocket)
        firstOpen = nil
        try await until("stale socket closed") { await staleSocket.closed }
        XCTAssertEqual(session.state, .listening)
        let retryClosed = await retrySocket.closed
        XCTAssertFalse(retryClosed)
    }

}

@MainActor
final class LiveVoiceSessionLifecycleTests: XCTestCase {
    func testRingsUntilFirstGreetingAudioAndListensAfterPlayback() async throws {
        let (session, socket, audio) = try await ringingVoice()
        defer { session.suspend() }
        let start = await socket.commands.first
        XCTAssertEqual(start?.greet, true)
        let greeting = voicePCM(milliseconds: 100, amplitude: 2_000)
        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true}"#))
        await socket.deliver(.string(#"{"type":"speaking","playbackSegment":"8ea7650a-afc6-400d-aba5-87734dd16896"}"#))
        await socket.deliver(.data(Data([1])))
        try await until("next read while ringing") { await socket.isAwaitingFrame }
        XCTAssertEqual(session.state, .connecting)
        XCTAssertTrue(audio.isRinging)
        XCTAssertTrue(audio.started)
        XCTAssertTrue(audio.startedWhileRinging)
        audio.capture(greeting)
        audio.capture(voicePCM(milliseconds: 500))
        let beforeGreeting = await socket.sentAudio
        XCTAssertTrue(beforeGreeting.isEmpty)

        await socket.deliver(.data(greeting))
        try await until("greeting playback") { audio.playedFrames == [greeting] }
        XCTAssertEqual(session.state, .greeting)
        XCTAssertFalse(audio.isRinging)
        audio.completePlayback()
        XCTAssertEqual(session.state, .greeting)
        await socket.deliver(.data(greeting))
        try await until("last greeting audio") { audio.playedFrames.count == 2 }
        await socket.deliver(.string(#"{"type":"idle"}"#))
        try await until("waiting for local playback") { await socket.isAwaitingFrame }
        let quiet = voicePCM(milliseconds: 500)
        audio.capture(greeting)
        audio.capture(quiet)
        XCTAssertEqual(session.state, .greeting)
        audio.completePlayback()
        XCTAssertEqual(session.state, .listening)
        let beforeSpeech = await socket.sentAudio
        XCTAssertTrue(beforeSpeech.isEmpty)

        audio.capture(greeting)
        audio.capture(quiet)
        try await until("first user turn") { await socket.commands.map(\.type) == ["start", "commit"] }
    }

    func testHangingUpWhileRingingStopsAudioAndClosesSocket() async throws {
        let (session, socket, audio) = try await ringingVoice()
        session.end()
        XCTAssertEqual(session.state, .completed)
        XCTAssertFalse(audio.isRinging)
        XCTAssertFalse(audio.started)
        try await until("socket closed") { await socket.closed }
    }

    func testGreetingFailureStopsRingingAndOffersRetry() async throws {
        let (session, socket, audio) = try await ringingVoice()
        defer { session.suspend() }
        let message = "Reagent could not answer the call. Please try again."
        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true}"#))
        await socket.deliver(.string(#"{"type":"error","text":"\#(message)"}"#))
        try await until("greeting failure") { session.state == .failed }
        XCTAssertEqual(session.message, message)
        XCTAssertFalse(audio.isRinging)
        XCTAssertFalse(audio.started)
    }

    func testRouteRestartAfterIdleDoesNotLeavePlaybackStateStuck() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let pcm = voicePCM(milliseconds: 100, amplitude: 2_000)
        await socket.deliver(.string(#"{"type":"speaking"}"#))
        await socket.deliver(.data(pcm))
        try await until("playback") { audio.isPlaying }
        await socket.deliver(.string(#"{"type":"idle"}"#))
        try await until("idle received") { await socket.isAwaitingFrame }
        XCTAssertEqual(session.state, .speaking)

        audio.resetPlaybackAfterRouteChange()

        XCTAssertEqual(session.state, .listening)
        XCTAssertFalse(audio.isPlaying)
    }

    func testAudioInterruptionStaysVisibleAfterGracefulEnd() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        audio.interrupt()
        try await until("end command") { await socket.commands.map(\.type) == ["start", "end"] }
        await socket.deliver(.string(#"{"type":"draining"}"#))
        await socket.deliver(.string(##"{"type":"reply","handoffs":[{"destination":"#people"}]}"##))
        await socket.deliver(.string(#"{"type":"done"}"#))
        try await until("completion") { session.state == .completed }

        XCTAssertEqual(session.message, "Live audio was interrupted. Accepted work can still finish.")
        XCTAssertEqual(session.handoffs.count, 1)
    }

    func testSuspendClosesSocketAndClearsTemporaryHandoffs() async throws {
        let (session, socket, audio) = try await activeVoice()
        await socket.deliver(.string(##"{"type":"reply","handoffs":[{"destination":"#people"}]}"##))
        try await until("handoff") { session.handoffs.count == 1 }
        session.suspend()
        try await until("socket closed") { await socket.closed }
        XCTAssertEqual(session.state, .idle)
        XCTAssertFalse(audio.started)
        XCTAssertTrue(session.handoffs.isEmpty)
    }

    func testQuietSpeechStillSendsAudioAndCommits() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let softSpeech = voicePCM(milliseconds: 100, amplitude: 200)
        audio.capture(softSpeech)
        audio.capture(voicePCM(milliseconds: 500))
        try await until("quiet speech committed") { await socket.commands.map(\.type) == ["start", "commit"] }
        let sentFrames = await socket.sentAudio
        XCTAssertTrue(sentFrames.contains(softSpeech))
    }

    func testHandoffsAllowOnlyKnownDestinationsAndSafeDrafts() throws {
        let event = try XCTUnwrap(LiveVoiceServerEvent.parse("""
        {"type":"reply","text":"Temporary reply","handoffs":[
          {"destination":"#today","taskPrompt":"  Draft an email  ","label":"Spoofed"},
          {"destination":"#people","todoTitle":"Invalid destination"},
          {"destination":"https://example.com"},
          {"destination":"#todo","todoTitle":"Invalid\\nline break"}
        ]}
        """))
        XCTAssertEqual(event.handoffs.map(\.label), ["Review task in chat"])
        XCTAssertEqual(event.handoffs.first?.taskPrompt, "Draft an email")
        XCTAssertNil(LiveVoiceServerEvent.parse(#"{"type":"speaking","playbackSegment":"invalid UUID"}"#))
    }

}

@MainActor
private func ringingVoice() async throws -> (LiveVoiceSession, VoiceSocketFixture, VoiceAudioFixture) {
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
private func activeVoice() async throws -> (LiveVoiceSession, VoiceSocketFixture, VoiceAudioFixture) {
    let socket = VoiceSocketFixture()
    let audio = VoiceAudioFixture()
    let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") { socket }
    session.start()
    await socket.deliver(.string(#"{"type":"ready","playbackTiming":true}"#))
    do {
        try await until("listening") { session.state == .listening }
        return (session, socket, audio)
    } catch {
        session.suspend()
        throw error
    }
}

@MainActor
private func until(_ description: String, _ condition: () async -> Bool) async throws {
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

private struct CapturedVoiceCommand: Decodable {
    let type: String
    let workspaceId: String?
    let organisationId: String?
    let sourceSessionId: String?
    let greet: Bool?
    let transcription: Bool?
    let playedMs: Int?
    let beforePlayback: Bool?
    let playbackSegment: String?
}

private actor VoiceSocketFixture: LiveVoiceSocket {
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
private final class VoiceAudioFixture: LiveVoiceAudioServing {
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
    }
}

private func voicePCM(milliseconds: Int, amplitude: Int16 = 0) -> Data {
    let samples = Array(repeating: amplitude.littleEndian, count: milliseconds * 24)
    return samples.withUnsafeBytes { Data($0) }
}
