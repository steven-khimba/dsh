@testable import DSHOffice
import AVFAudio
import Foundation
import XCTest

@MainActor
final class LiveVoiceAudioTests: XCTestCase {
    func testCapabilityStartCancelsIneligibleGreetingAndSeparatesRetry() {
        let audio = VoiceAudioFixture()
        let first = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") {
            VoiceSocketFixture()
        }
        first.beginGreetingLatency(.presentation)
        first.start(capability: voiceCapability(supportsGreeting: false))

        XCTAssertEqual(audio.greetingLatencyOrigins, [.presentation])
        XCTAssertEqual(audio.greetingLatencyCancellations, 1)
        first.suspend()

        let retry = LiveVoiceSession(audio: audio, organisationID: "coonan", workspaceID: "workspace") {
            VoiceSocketFixture()
        }
        retry.start(capability: voiceCapability(supportsGreeting: true), greetingLatencyOrigin: .retry)

        XCTAssertEqual(audio.greetingLatencyOrigins, [.presentation, .retry])
        XCTAssertEqual(audio.greetingLatencyCancellations, 1)
        retry.suspend()
        XCTAssertEqual(audio.greetingLatencyCancellations, 2)
    }

    func testGreetingLatencyEvidenceFinishesExactlyOnce() {
        var evidence = LiveVoiceGreetingLatencyEvidence(startedAt: 10)

        XCTAssertEqual(
            evidence.finish(.rendered, at: 10.425),
            .init(outcome: .rendered, milliseconds: 425)
        )
        XCTAssertTrue(evidence.isFinished)
        XCTAssertNil(evidence.finish(.cancelled, at: 11))
    }

    func testGreetingLatencyEvidenceClampsClockRegression() {
        var evidence = LiveVoiceGreetingLatencyEvidence(startedAt: 10)

        XCTAssertEqual(
            evidence.finish(.cancelled, at: 9),
            .init(outcome: .cancelled, milliseconds: 0)
        )
    }

    func testGreetingLatencyEvidenceLabelsOnlyRenderedPlaybackAsConfirmed() {
        XCTAssertEqual(
            LiveVoiceGreetingLatencyEvidence.Outcome.rendered.evidenceLabel,
            "audio_player_data_played_back"
        )
        XCTAssertEqual(
            LiveVoiceGreetingLatencyEvidence.Outcome.cancelled.evidenceLabel,
            "not_rendered"
        )
    }

    func testActivitySoundWaitsForTheServerFlagAndReplyPlayback() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }

        await socket.deliver(.string(#"{"type":"working","workspacePending":true,"activitySound":false}"#))
        await socket.deliver(.string(#"{"type":"thinking"}"#))
        try await until("workspace work") { session.state == .working }
        XCTAssertFalse(audio.isActivitySoundPlaying)

        await socket.deliver(.string(#"{"type":"working","workspacePending":true,"activitySound":true}"#))
        try await until("delayed activity sound") { audio.isActivitySoundPlaying }
        await socket.deliver(.string(#"{"type":"speaking","playbackSegment":"c0247c3e-d40a-43f7-9c45-8a4f0502ed65"}"#))
        await socket.deliver(.data(voicePCM(milliseconds: 100)))
        try await until("reply playback") { audio.isPlaying }
        await socket.deliver(.string(#"{"type":"idle"}"#))
        XCTAssertFalse(audio.isActivitySoundPlaying)

        audio.completePlayback()
        try await until("activity sound after reply") { audio.isActivitySoundPlaying }
        await socket.deliver(.string(#"{"type":"speech_started"}"#))
        try await until("activity sound stopped for caller") { !audio.isActivitySoundPlaying }
        await socket.deliver(.string(#"{"type":"speech_stopped"}"#))
        try await until("activity sound resumed after caller") { audio.isActivitySoundPlaying }

        await socket.deliver(.string(#"{"type":"working","workspacePending":false}"#))
        try await until("activity sound completed") { !audio.isActivitySoundPlaying }
    }

    func testPlaybackEvidenceDistinguishesQueuedFromRenderedAudio() {
        var evidence = LiveVoicePlaybackEvidence()

        XCTAssertEqual(evidence.queued(frames: 2_400, at: 10), .init(generation: 0, frames: 2_400))
        XCTAssertNil(evidence.queued(frames: 4_800, at: 10.01))
        XCTAssertFalse(evidence.hasRendered)
        XCTAssertEqual(evidence.rendered(at: 10.125), .init(generation: 0, delayMilliseconds: 125))
        XCTAssertTrue(evidence.hasRendered)
        XCTAssertNil(evidence.rendered(at: 10.25))
    }

    func testPlaybackEvidenceResetCreatesANewGeneration() {
        var evidence = LiveVoicePlaybackEvidence()
        _ = evidence.queued(frames: 2_400, at: 10)
        _ = evidence.rendered(at: 10.1)

        evidence.reset()

        XCTAssertEqual(evidence.generation, 1)
        XCTAssertFalse(evidence.hasRendered)
        XCTAssertNil(evidence.rendered(at: 11))
        XCTAssertEqual(evidence.queued(frames: 4_800, at: 11), .init(generation: 1, frames: 4_800))
    }

    func testCaptureRebuildsConverterWhenRouteSampleRateChanges() async throws {
        let original = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let changed = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1))
        let capture = try XCTUnwrap(VoiceCapture(input: original))
        let stream = AsyncStream<Data>.makeStream(bufferingPolicy: .unbounded)

        capture.capture(try inputBuffer(format: original, frames: 4_800), into: stream.continuation)
        capture.capture(try inputBuffer(format: changed, frames: 4_410), into: stream.continuation)
        stream.continuation.finish()

        var converted: [Data] = []
        for await data in stream.stream { converted.append(data) }
        XCTAssertEqual(converted.count, 2)
        XCTAssertTrue(converted.allSatisfy { !$0.isEmpty && $0.count.isMultiple(of: 2) })
    }

    private func inputBuffer(format: AVAudioFormat, frames: AVAudioFrameCount) throws -> AVAudioPCMBuffer {
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        buffer.frameLength = frames
        guard let channel = buffer.floatChannelData?[0] else { throw LiveVoiceAudioTestError.missingChannel }
        for frame in 0..<Int(frames) { channel[frame] = Float(frame % 16) / 32 }
        return buffer
    }
}

private func voiceCapability(supportsGreeting: Bool) -> LiveVoiceCapability {
    LiveVoiceCapability(
        enabled: true,
        consentRequired: false,
        supportsGreeting: supportsGreeting,
        transcriptionEnabled: true,
        valuationJobs: true,
        valuationLiveActivities: true,
        focusedCaptureEnabled: true
    )
}

private enum LiveVoiceAudioTestError: Error {
    case missingChannel
}
