@testable import DSHOffice
import Foundation
import XCTest

@MainActor
final class LiveVoiceReliabilityTests: XCTestCase {
    func testSpeechCandidateDucksPlaybackUntilRejectedOrConfirmed() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let pcm = voicePCM(milliseconds: 100, amplitude: 2_000)
        await socket.deliver(.string(#"{"type":"speaking","playbackSegment":"c0247c3e-d40a-43f7-9c45-8a4f0502ed65"}"#))
        await socket.deliver(.data(pcm))
        try await until("reply playback") { audio.isPlaying }

        await socket.deliver(.string(#"{"type":"speech_candidate"}"#))
        try await until("candidate duck") { audio.isPlaybackDucked }
        XCTAssertTrue(audio.isPlaying)
        let candidateCommands = await socket.commands.map(\.type)
        XCTAssertEqual(candidateCommands, ["start"])

        await socket.deliver(.string(#"{"type":"speech_rejected"}"#))
        try await until("candidate rejected") { !audio.isPlaybackDucked }
        XCTAssertTrue(audio.isPlaying)

        await socket.deliver(.string(#"{"type":"speech_candidate"}"#))
        await socket.deliver(.string(#"{"type":"speech_started"}"#))
        try await until("confirmed interrupt") { await socket.commands.map(\.type) == ["start", "interrupt"] }
        XCTAssertFalse(audio.isPlaybackDucked)
        XCTAssertFalse(audio.isPlaying)
    }

    func testCaptureGapKeepsCallOpenAndCaptureResumes() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }

        audio.captureGap()

        try await until("capture gap") { await socket.commands.map(\.type) == ["start", "capture_gap"] }
        XCTAssertEqual(session.state, .listening)
        let pcm = voicePCM(milliseconds: 100, amplitude: 2_000)
        audio.capture(pcm)
        try await until("capture resumes") { await socket.sentAudio == [pcm] }
    }

    func testFirstRenderedPlaybackReportsContentFreeEvidence() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let segment = "c0247c3e-d40a-43f7-9c45-8a4f0502ed65"

        audio.reportRendered(segment: segment, delay: 325, route: .bluetooth)

        try await until("render evidence") { await socket.commands.count == 2 }
        let command = await socket.commands.last
        XCTAssertEqual(command?.type, "playback_rendered")
        XCTAssertEqual(command?.playbackSegment, segment)
        XCTAssertEqual(command?.renderDelayMs, 325)
        XCTAssertEqual(command?.route, "bluetooth")
    }

    func testSavedTaskHandoffsSurviveSpeechAndKeepDistinctConversationIDs() async throws {
        let (session, socket, _) = try await activeVoice()
        defer { session.suspend() }
        await socket.deliver(.string("""
        {"type":"reply","handoffs":[
          {"label":"Open task in Chat","destination":"#today","conversationId":"task-one"},
          {"label":"Open task in Chat","destination":"#today","conversationId":"task-two"}
        ]}
        """))
        try await until("saved task handoffs") { session.handoffs.count == 2 }

        await socket.deliver(.string(#"{"type":"speech_started"}"#))
        try await until("confirmed speech") { await socket.commands.map(\.type).contains("interrupt") }

        XCTAssertEqual(session.handoffs.map(\.conversationId), ["task-one", "task-two"])
        XCTAssertEqual(Set(session.handoffs.map(\.id)).count, 2)
    }
}
