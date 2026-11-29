@testable import DSHOffice
import Foundation
import XCTest

@MainActor
final class LiveVoiceEircodeRecoveryTests: XCTestCase {
    func testCapabilityDecodesOptionalTranscriptSupportForLegacyServers() throws {
        let decoder = JSONDecoder()
        let current = try decoder.decode(
            LiveVoiceCapability.self,
            from: Data(
                #"""
                {"enabled":true,"consentRequired":false,"transcriptionEnabled":true,
                 "focusedCaptureEnabled":true}
                """#.utf8
            )
        )
        XCTAssertEqual(current.transcriptionEnabled, true)
        XCTAssertEqual(current.focusedCaptureEnabled, true)

        let legacy = try decoder.decode(
            LiveVoiceCapability.self,
            from: Data(#"{"enabled":true,"consentRequired":false,"supportsGreeting":true}"#.utf8)
        )
        XCTAssertNil(legacy.transcriptionEnabled)
        XCTAssertNil(legacy.focusedCaptureEnabled)
    }

    func testHTTPFeatureCapabilityGatesStartAdvertisement() async throws {
        let enabledSocket = VoiceSocketFixture()
        let enabled = LiveVoiceSession(
            audio: VoiceAudioFixture(), organisationID: "coonan", workspaceID: "workspace"
        ) { enabledSocket }
        enabled.start(capability: featureCapability(focusedCaptureEnabled: true))
        try await until("compatible start command") { await enabledSocket.commands.count == 1 }
        let compatibleStart = await enabledSocket.commands.first
        XCTAssertEqual(compatibleStart?.focusedCapture, true)
        enabled.suspend()

        let legacySocket = VoiceSocketFixture()
        let legacy = LiveVoiceSession(
            audio: VoiceAudioFixture(), organisationID: "coonan", workspaceID: "workspace"
        ) { legacySocket }
        legacy.start(capability: featureCapability(focusedCaptureEnabled: nil))
        try await until("legacy start command") { await legacySocket.commands.count == 1 }
        let legacyStart = await legacySocket.commands.first
        XCTAssertNil(legacyStart?.focusedCapture)
        legacy.suspend()
    }

    func testFocusedCaptureWaitsForAcknowledgementAndCommitsOnce() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let intakeID = "8ea7650a-afc6-400d-aba5-87734dd16896"
        let pcm = voicePCM(milliseconds: 100, amplitude: 2_000)
        await socket.deliver(.string(
            #"{"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","available":true}"#
        ))
        try await until("recovery offer") { session.eircodeRecovery?.intakeID == intakeID }

        audio.capture(pcm)
        try await until("hands-free audio before focus") { await socket.sentAudio == [pcm] }
        session.beginFocusedCapture()
        session.beginFocusedCapture()
        audio.capture(pcm)
        try await until("begin capture command") { await socket.commands.count == 2 }
        let begin = await socket.commands.last
        XCTAssertEqual(begin?.type, "focus_capture")
        XCTAssertEqual(begin?.intakeId, intakeID)
        XCTAssertEqual(begin?.action, "begin")
        let beforeAcknowledgement = await socket.sentAudio
        XCTAssertEqual(beforeAcknowledgement, [pcm])

        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"capturing"}"#
        ))
        try await until("capture acknowledged") { session.eircodeRecovery?.state == .capturing }
        audio.capture(pcm)
        try await until("focused audio") { await socket.sentAudio == [pcm, pcm] }
        let finalFrame = voicePCM(milliseconds: 100, amplitude: 3_000)
        audio.capture(finalFrame)
        session.endFocusedCapture()
        session.endFocusedCapture()
        audio.capture(pcm)
        try await until("end capture command") { await socket.commands.count == 3 }
        let end = await socket.commands.last
        let afterEnd = await socket.sentAudio
        XCTAssertEqual(end?.action, "end")
        XCTAssertEqual(afterEnd, [pcm, pcm, finalFrame])

        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"idle"}"#
        ))
        try await until("focused capture reset") { session.eircodeRecovery?.state == .offered }
    }

    func testMutingDuringFocusedCaptureDiscardsQueuedAndSubsequentMicrophoneAudio() async throws {
        let (session, socket, audio) = try await activeVoice(supportsMicrophoneStatus: true)
        defer { session.suspend() }
        await socket.deliver(.string(
            #"{"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","available":true}"#
        ))
        try await until("focused capture offered") { session.canBeginFocusedCapture }
        session.beginFocusedCapture()
        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"capturing"}"#
        ))
        try await until("focused capture active") { session.eircodeRecovery?.state == .capturing }
        let pcm = voicePCM(milliseconds: 100, amplitude: 2_000)
        audio.capture(pcm)
        session.setMicrophoneMuted(true)
        audio.capture(pcm)
        try await until("focus cancelled and mute reported") { await socket.commands.count == 4 }
        let commands = await socket.commands
        let audioAfterMute = await socket.sentAudio
        XCTAssertEqual(commands.map(\.action), [nil, "begin", "cancel", nil])
        XCTAssertEqual(commands.last?.muted, true)
        XCTAssertEqual(session.eircodeRecovery?.state, .ending)
        XCTAssertTrue(audioAfterMute.isEmpty)
    }

    func testReleasingBeforeAcknowledgementCancelsWithoutAudio() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        await socket.deliver(.string(
            #"{"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","available":true}"#
        ))
        try await until("recovery offer") { session.eircodeRecovery != nil }
        session.beginFocusedCapture()
        session.endFocusedCapture()
        audio.capture(voicePCM(milliseconds: 100, amplitude: 2_000))
        try await until("cancel command") { await socket.commands.count == 3 }
        let commands = await socket.commands
        let sentAudio = await socket.sentAudio
        XCTAssertEqual(commands.map(\.action), [nil, "begin", "cancel"])
        XCTAssertTrue(sentAudio.isEmpty)

        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"5ae9c922-fd1f-4f92-9ad7-7bc0101ae934","state":"capturing"}"#
        ))
        try await until("stale event read") { await socket.isAwaitingFrame }
        XCTAssertEqual(session.eircodeRecovery?.state, .ending)
        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"capturing"}"#
        ))
        try await until("late capture acknowledgement read") { await socket.isAwaitingFrame }
        audio.capture(voicePCM(milliseconds: 100, amplitude: 3_000))
        try await Task.sleep(for: .milliseconds(50))
        let audioAfterLateAcknowledgement = await socket.sentAudio
        XCTAssertEqual(session.eircodeRecovery?.state, .ending)
        XCTAssertTrue(audioAfterLateAcknowledgement.isEmpty)
        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"idle"}"#
        ))
        try await until("capture cancellation acknowledged") { session.eircodeRecovery?.state == .offered }
    }

    func testTypedEircodeAndDeclineAreScopedToCurrentRecovery() async throws {
        let (session, socket, _) = try await activeVoice()
        defer { session.suspend() }
        await socket.deliver(.string(
            #"{"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","available":true}"#
        ))
        try await until("typed recovery offer") { session.eircodeRecovery != nil }
        session.submitEircode("W91 Y04")
        XCTAssertEqual(session.eircodeRecovery?.state, .offered)
        session.submitEircode("  w91 y04d  ")
        session.submitEircode("D02 X285")
        try await until("typed Eircode command") { await socket.commands.count == 2 }
        let submit = await socket.commands.last
        XCTAssertEqual(submit?.type, "eircode_submit")
        XCTAssertEqual(submit?.intakeId, "8ea7650a-afc6-400d-aba5-87734dd16896")
        XCTAssertEqual(submit?.eircode, "W91 Y04D")
        session.declineEircodeRecovery()
        try await Task.sleep(for: .milliseconds(50))
        let commandCountAfterSubmittedDecline = await socket.commands.count
        XCTAssertEqual(commandCountAfterSubmittedDecline, 2)
        XCTAssertEqual(session.eircodeRecovery?.state, .submitted)

        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"idle"}"#
        ))
        try await until("focus idle event delivered") { await socket.isAwaitingFrame }
        XCTAssertEqual(session.eircodeRecovery?.state, .submitted)
        await socket.deliver(.string(
            #"""
            {"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896",
             "available":true,"message":"Reagent is still working. Wait a moment, then try again."}
            """#
        ))
        try await until("recovery restored") { session.eircodeRecovery?.state == .offered }
        XCTAssertNotNil(session.eircodeRecovery?.message)
        session.declineEircodeRecovery()
        try await until("decline command") { await socket.commands.count == 3 }
        let decline = await socket.commands.last
        XCTAssertEqual(decline?.type, "eircode_recovery_decline")
        XCTAssertEqual(decline?.intakeId, "8ea7650a-afc6-400d-aba5-87734dd16896")
        XCTAssertNil(session.eircodeRecovery)
    }

    func testUnavailableCaptureKeepsAudioGatedUntilHandsFreeIsConfirmed() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        await socket.deliver(.string(
            #"{"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","available":true}"#
        ))
        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"unavailable"}"#
        ))
        try await until("capture unavailable") { session.eircodeRecovery?.state == .unavailable }
        session.declineEircodeRecovery()
        audio.capture(voicePCM(milliseconds: 100, amplitude: 2_000))
        try await until("decline sent") { await socket.commands.last?.type == "eircode_recovery_decline" }
        let beforeHandsFree = await socket.sentAudio
        XCTAssertEqual(session.eircodeRecovery?.state, .declining)
        XCTAssertTrue(beforeHandsFree.isEmpty)

        await socket.deliver(.string(
            #"{"type":"eircode_recovery","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","available":false}"#
        ))
        try await until("recovery offer closed") { session.eircodeRecovery?.offerClosed == true }
        audio.capture(voicePCM(milliseconds: 100, amplitude: 3_000))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(session.eircodeRecovery?.state, .declining)
        let audioWhileRestoringHandsFree = await socket.sentAudio
        XCTAssertTrue(audioWhileRestoringHandsFree.isEmpty)

        await socket.deliver(.string(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"idle"}"#
        ))
        try await until("hands-free restored") { session.eircodeRecovery == nil }
        audio.capture(voicePCM(milliseconds: 100, amplitude: 2_000))
        try await until("hands-free audio") { await socket.sentAudio.count == 1 }
    }

    func testEventsRequireBoundedIdentifiersAndKnownStates() {
        XCTAssertNotNil(LiveVoiceServerEvent.parse(
            #"{"type":"ready","serverTurns":true,"focusedCapture":true}"#
        ))
        XCTAssertNil(LiveVoiceServerEvent.parse(
            #"{"type":"eircode_recovery","intakeId":"","available":true}"#
        ))
        XCTAssertNil(LiveVoiceServerEvent.parse(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"unknown"}"#
        ))
        let valid = LiveVoiceServerEvent.parse(
            #"{"type":"focus_capture","intakeId":"8ea7650a-afc6-400d-aba5-87734dd16896","state":"unavailable"}"#
        )
        XCTAssertEqual(valid?.focusCaptureState, .unavailable)
    }
}

private func featureCapability(focusedCaptureEnabled: Bool?) -> LiveVoiceCapability {
    LiveVoiceCapability(
        enabled: true,
        consentRequired: false,
        supportsGreeting: false,
        transcriptionEnabled: false,
        valuationJobs: false,
        valuationLiveActivities: false,
        focusedCaptureEnabled: focusedCaptureEnabled
    )
}
