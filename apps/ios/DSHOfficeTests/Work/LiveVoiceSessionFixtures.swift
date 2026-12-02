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
func activeVoice(
    supportsValuationJobs: Bool = false, supportsMicrophoneStatus: Bool = false
) async throws -> (LiveVoiceSession, VoiceSocketFixture, VoiceAudioFixture) {
    let socket = VoiceSocketFixture()
    let audio = VoiceAudioFixture()
    let session = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") { socket }
    session.start(supportsValuationJobs: supportsValuationJobs)
    let ready = supportsMicrophoneStatus
        ? #"{"type":"ready","playbackTiming":true,"playbackEvidence":true,"serverTurns":true,"microphoneStatus":true}"#
        : #"{"type":"ready","playbackTiming":true,"playbackEvidence":true,"serverTurns":true}"#
    await socket.deliver(.string(ready))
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
    let focusedCapture: Bool?
    let addressReviewId: String?
    let addressChoice: String?
    let playedMs: Int?
    let beforePlayback: Bool?
    let playbackSegment: String?
    let renderDelayMs: Int?
    let route: String?
    let conversationId: String?
    let batchId: String?
    let answers: [LiveVoiceValuationAnswer]?
    let muted: Bool?
    let intakeId: String?
    let action: String?
    let eircode: String?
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
    private var onCaptureGap: (@MainActor () -> Void)?
    private var onPlaybackRendered: (@MainActor (String?, Int, LiveVoicePlaybackRoute) -> Void)?
    private var onPlaybackDrained: (@MainActor () -> Void)?
    private var onInvalidated: (@MainActor () -> Void)?
    private(set) var playedFrames: [Data] = []
    private(set) var isPlaying = false
    private(set) var isRinging = false
    private(set) var startedWhileRinging = false
    private(set) var outputRoute = LiveVoiceOutputRoute.speaker
    private(set) var isActivitySoundPlaying = false
    private(set) var isMicrophoneMuted = false
    private(set) var isPlaybackDucked = false
    private(set) var greetingLatencyOrigins: [LiveVoiceGreetingLatencyOrigin] = []
    private(set) var greetingLatencyCancellations = 0
    private var greetingLatencyActive = false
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

    func setPlaybackDucked(_ ducked: Bool) { isPlaybackDucked = ducked }

    func beginGreetingLatency(_ origin: LiveVoiceGreetingLatencyOrigin) {
        cancelGreetingLatency()
        greetingLatencyOrigins.append(origin)
        greetingLatencyActive = true
    }

    func cancelGreetingLatency() {
        guard greetingLatencyActive else { return }
        greetingLatencyCancellations += 1
        greetingLatencyActive = false
    }

    func startActivitySound() { isActivitySoundPlaying = true }

    func stopActivitySound() { isActivitySoundPlaying = false }

    func start(
        onInput: @escaping @MainActor (Data) -> Void,
        onCaptureGap: @escaping @MainActor () -> Void,
        onPlaybackRendered: @escaping @MainActor (String?, Int, LiveVoicePlaybackRoute) -> Void,
        onPlaybackDrained: @escaping @MainActor () -> Void,
        onInvalidated: @escaping @MainActor () -> Void
    ) throws {
        startedWhileRinging = isRinging
        self.onInput = onInput
        self.onCaptureGap = onCaptureGap
        self.onPlaybackRendered = onPlaybackRendered
        self.onPlaybackDrained = onPlaybackDrained
        self.onInvalidated = onInvalidated
    }

    func capture(_ pcm: Data) { onInput?(pcm) }

    func captureGap() { onCaptureGap?() }

    func reportRendered(segment: String?, delay: Int, route: LiveVoicePlaybackRoute) {
        onPlaybackRendered?(segment, delay, route)
    }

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
        cancelGreetingLatency()
        stopRingback()
        onInput = nil
        onCaptureGap = nil
        onPlaybackRendered = nil
        onPlaybackDrained = nil
        onInvalidated = nil
        isPlaying = false
        isMicrophoneMuted = false
        isPlaybackDucked = false
    }
}

func voicePCM(milliseconds: Int, amplitude: Int16 = 0) -> Data {
    let samples = Array(repeating: amplitude.littleEndian, count: milliseconds * 24)
    return samples.withUnsafeBytes { Data($0) }
}

@MainActor
final class LiveVoiceValuationQuestionsTests: XCTestCase {
    func testValuationQuestionsSubmitOnceAndIgnoreStaleReplies() async throws {
        let (session, socket, _) = try await activeVoice(supportsValuationJobs: true)
        defer { session.suspend() }

        await socket.deliver(.string(jobFrame()))
        try await until("valuation questions") { session.canAnswerValuation }
        let batch = try XCTUnwrap(session.valuationJob?.questions)
        XCTAssertEqual(session.valuationJob?.progress?.stepsCompleted, 3)
        XCTAssertEqual(session.valuationJob?.progress?.research, .running)
        let answers = [
            LiveVoiceValuationAnswer(id: "inspection", selected: ["Desktop"], custom: nil),
            LiveVoiceValuationAnswer(id: "age", selected: [], custom: "Built in 1932")
        ]
        session.answerValuation(batch, answers: [answers[0]])
        XCTAssertTrue(session.canAnswerValuation)
        session.answerValuation(batch, answers: answers)
        session.answerValuation(batch, answers: answers)
        try await until("the answer was sent") { await socket.commands.count == 2 }
        let sent = await socket.commands.last
        XCTAssertEqual(sent?.type, "valuation_answer")
        XCTAssertEqual(sent?.conversationId, "valuation-chat")
        XCTAssertEqual(sent?.batchId, "batch-one")
        XCTAssertEqual(sent?.answers, answers)

        await socket.deliver(.string(jobFrame(checks: 4)))
        try await until("updated counters") { session.valuationJob?.progress?.stepsCompleted == 4 }
        await socket.deliver(.string(answerResult(batch: "stale", accepted: true)))
        await socket.deliver(.string(answerResult(batch: "batch-one", accepted: false)))
        try await until("retry enabled") { session.canAnswerValuation }
        session.answerValuation(batch, answers: answers)
        try await until("retry sent") { await socket.commands.count == 3 }
        await socket.deliver(.string(answerResult(batch: "batch-one", accepted: true)))
        try await until("answers accepted") { session.valuationAnswer.submission == .accepted }
        XCTAssertFalse(session.canAnswerValuation)
        await socket.deliver(.string(jobFrame(batch: "batch-two")))
        try await until("next batch") { session.canAnswerValuation }
        session.answerValuation(batch, answers: answers)
        XCTAssertTrue(session.canAnswerValuation, "A stale form cannot submit its answers to a new batch")
    }

    func testValuationJobRecognisesOnlyTheKnownFailureReason() throws {
        func job(status: String, reason: String) throws -> LiveVoiceValuationJob {
            let event = #"""
            {"type":"valuation_job","valuationJob":{
              "conversationId":"ios-valuation","status":"\#(status)","failureReason":"\#(reason)"
            }}
            """#
            return try XCTUnwrap(LiveVoiceServerEvent.parse(event)?.valuationJob)
        }

        XCTAssertTrue(try job(status: "failed", reason: "model_quota").modelQuotaReached)
        XCTAssertFalse(try job(status: "failed", reason: "another_reason").modelQuotaReached)
        XCTAssertFalse(try job(status: "running", reason: "model_quota").modelQuotaReached)
    }

    func testMalformedQuestionDataKeepsJobAndChatAvailable() throws {
        let frame = jobFrame().replacingOccurrences(of: #""id":"age""#, with: #""id":"inspection""#)
        let job = try XCTUnwrap(LiveVoiceServerEvent.parse(frame)?.valuationJob)
        XCTAssertEqual(job.conversationId, "valuation-chat")
        XCTAssertEqual(job.status, .needsInput)
        XCTAssertNil(job.questions)
        XCTAssertEqual(job.progress?.stepsRunning, 1)
    }

    private func answerResult(batch: String, accepted: Bool) -> String {
        """
        {"type":"valuation_answer_result","conversationId":"valuation-chat","batchId":"\(batch)","accepted":\(accepted)}
        """
    }

    private func jobFrame(batch: String = "batch-one", checks: Int = 3) -> String {
        """
        {"type":"valuation_job","valuationJob":{"conversationId":"valuation-chat","status":"needs_input",
        "questions":{"batchId":"\(batch)","items":[
        {"id":"inspection","question":"How was it inspected?","options":[{"label":"Desktop"},{"label":"In person"}]},
        {"id":"age","question":"When was it built?"}]},
        "progress":{"stepsCompleted":\(checks),"stepsRunning":1,"research":"running"}}}
        """
    }
}
