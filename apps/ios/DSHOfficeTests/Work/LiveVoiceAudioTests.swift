@testable import DSHOffice
import AVFAudio
import Foundation
import XCTest

@MainActor
final class LiveVoiceAudioTests: XCTestCase {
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

    func testVoiceActivityUsesPCMTimeAndBoundsPreRoll() {
        var speech = LiveVoiceSpeech()
        let quiet = voicePCM(milliseconds: 400)
        XCTAssertTrue(speech.consume(quiet).frames.isEmpty)
        let onset = speech.consume(voicePCM(milliseconds: 100, amplitude: 2_000))
        XCTAssertTrue(onset.started)
        XCTAssertEqual(onset.frames.map(\.count), [5_760, 4_800])
        XCTAssertFalse(speech.consume(quiet).ended)
        XCTAssertTrue(speech.consume(voicePCM(milliseconds: 100)).ended)
        XCTAssertFalse(speech.isSpeaking)
        XCTAssertTrue(speech.consume(Data([1])).frames.isEmpty)
    }

    func testVoiceActivityLearnsQuietBackgroundAndWaitsForSpeech() {
        var speech = LiveVoiceSpeech()
        for amplitude: Int16 in [70, 110, 150] {
            let ambient = voicePCM(milliseconds: 100, amplitude: amplitude)
            for _ in 0..<25 { XCTAssertTrue(speech.consume(ambient).frames.isEmpty) }
        }
        XCTAssertTrue(speech.consume(voicePCM(milliseconds: 100, amplitude: 450)).started)
        XCTAssertTrue(speech.consume(voicePCM(milliseconds: 500, amplitude: 150)).ended)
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

private func voicePCM(milliseconds: Int, amplitude: Int16 = 0) -> Data {
    let samples = Array(repeating: amplitude.littleEndian, count: milliseconds * 24)
    return samples.withUnsafeBytes { Data($0) }
}
