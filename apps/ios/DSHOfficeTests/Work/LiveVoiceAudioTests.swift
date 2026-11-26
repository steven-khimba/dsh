@testable import DSHOffice
import AVFAudio
import Foundation
import XCTest

@MainActor
final class LiveVoiceAudioTests: XCTestCase {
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

private enum LiveVoiceAudioTestError: Error {
    case missingChannel
}
