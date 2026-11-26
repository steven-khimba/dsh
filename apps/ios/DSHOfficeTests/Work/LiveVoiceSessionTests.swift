@testable import DSHOffice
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
        XCTAssertTrue(audio.isActivitySoundPlaying)
        await socket.deliver(.string(#"{"type":"speech_started"}"#))
        try await until("activity sound stopped for caller") { !audio.isActivitySoundPlaying }
        await socket.deliver(.string(#"{"type":"speech_stopped"}"#))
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

    func testHandshakeStreamsAudioAndEndsGracefully() async throws {
        let socket = VoiceSocketFixture()
        let audio = VoiceAudioFixture()
        let session = LiveVoiceSession(
            audio: audio, organisationID: "coonan", workspaceID: "workspace", sourceSessionID: "conversation"
        ) { socket }
        defer { session.suspend() }
        session.start(supportsValuationJobs: true)

        try await until("start command") { await socket.commands.count == 1 }
        let start = await socket.commands.first
        XCTAssertEqual(start?.type, "start")
        XCTAssertEqual(start?.workspaceId, "workspace")
        XCTAssertEqual(start?.organisationId, "coonan")
        XCTAssertEqual(start?.sourceSessionId, "conversation")
        XCTAssertNil(start?.greet)
        XCTAssertNil(start?.transcription)
        XCTAssertEqual(start?.serverTurns, true)
        XCTAssertEqual(start?.addressReview, true)
        XCTAssertEqual(start?.valuationJobs, true)
        XCTAssertNil(session.callStartedAt)
        XCTAssertTrue(audio.isRinging)
        XCTAssertFalse(audio.started)

        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true,"serverTurns":true}"#))
        try await until("listening") { session.state == .listening }
        XCTAssertNotNil(session.callStartedAt)
        XCTAssertFalse(audio.isRinging)
        XCTAssertTrue(audio.started)
        audio.capture(voicePCM(milliseconds: 100, amplitude: 4_000))
        audio.capture(voicePCM(milliseconds: 200))
        audio.capture(voicePCM(milliseconds: 300))
        try await until("captured audio") { await socket.sentAudio.count == 3 }
        let capturedFrames = await socket.sentAudio
        XCTAssertEqual(capturedFrames.map(\.count), [4_800, 9_600, 14_400])
        let commandsBeforeDetection = await socket.commands.map(\.type)
        XCTAssertEqual(commandsBeforeDetection, ["start"])
        XCTAssertEqual(session.state, .listening)
        await socket.deliver(.string(#"{"type":"speech_started"}"#))
        try await until("speech acknowledgement") { await socket.commands.count == 2 }
        let report = await socket.commands.last
        XCTAssertEqual(report?.type, "interrupt")
        XCTAssertNil(report?.beforePlayback)
        XCTAssertNil(report?.playedMs)
        XCTAssertNil(report?.playbackSegment)
        await socket.deliver(.string(#"{"type":"speech_stopped"}"#))
        try await until("provider ended the turn") { session.state == .working }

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

    func testMissingServerTurnSupportFailsBeforeStartingAudio() async throws {
        let (session, socket, audio) = try await ringingVoice()
        defer { session.suspend() }

        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true}"#))

        try await until("unsupported gateway") { session.state == .failed }
        XCTAssertEqual(session.message, "Live voice needs a server update. Try again later.")
        XCTAssertFalse(audio.started)
        XCTAssertFalse(audio.isRinging)
    }

    func testAddressChoicesWaitForPlaybackAndSendOncePerReview() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let reviewID = "8ea7650a-afc6-400d-aba5-87734dd16896"
        let review = #"""
        {"type":"address_review","addressReview":{"id":"\#(reviewID)","address":"Oakfield House, Naas"}}
        """#
        await socket.deliver(.string(#"{"type":"speaking"}"#))
        await socket.deliver(.data(voicePCM(milliseconds: 100, amplitude: 2_000)))
        await socket.deliver(.string(review))
        await socket.deliver(.string(#"{"type":"idle"}"#))
        try await until("address review") { session.addressReview?.id == reviewID }
        XCTAssertEqual(session.addressReview?.address, "Oakfield House, Naas")
        XCTAssertFalse(session.canChooseAddress)
        session.chooseAddress(.confirm)
        audio.completePlayback()

        for (index, choice) in [LiveVoiceAddressChoice.confirm, .correct].enumerated() {
            await socket.deliver(.string(review))
            try await until("address choices available") { session.canChooseAddress }
            session.chooseAddress(choice)
            session.chooseAddress(choice)
            XCTAssertFalse(session.canChooseAddress)
            try await until("address choice") { await socket.commands.count == index + 2 }
            let command = await socket.commands.last
            XCTAssertEqual(command?.type, "address_choice")
            XCTAssertEqual(command?.addressReviewId, reviewID)
            XCTAssertEqual(command?.addressChoice, choice.rawValue)
            await socket.deliver(.string(#"{"type":"address_review_closed"}"#))
            try await until("address card closed") { session.addressReview == nil }
        }
    }

    func testAddressReviewRejectsMissingIdentifierAndControlCharacters() {
        let emptyID = #"{"type":"address_review","addressReview":{"id":"", "address":"House"}}"#
        let invalidAddress = #"""
        {"type":"address_review","addressReview":{
          "id":"8ea7650a-afc6-400d-aba5-87734dd16896","address":"House\nNaas"
        }}
        """#
        XCTAssertNil(LiveVoiceServerEvent.parse(emptyID))
        XCTAssertNil(LiveVoiceServerEvent.parse(invalidAddress))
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
        XCTAssertNil(start?.valuationJobs)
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
        XCTAssertTrue(session.isPlayingReply)
        audio.position.playedMilliseconds = 25
        audio.capture(voicePCM(milliseconds: 100, amplitude: 4_000))
        try await until("microphone audio was sent") { await socket.sentAudio.count == 1 }
        XCTAssertTrue(audio.isPlaying)
        await socket.deliver(.string(#"{"type":"speech_started"}"#))
        await socket.deliver(.string(#"{"type":"speaking"}"#))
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
        XCTAssertFalse(session.isPlayingReply)

        await socket.deliver(.string(#"{"type":"speech_stopped"}"#))
        await socket.deliver(.data(pcm))
        await socket.deliver(.string(#"{"type":"speaking"}"#))
        await socket.deliver(.data(pcm))
        try await until("fresh reply playback") { audio.playedFrames == [pcm, pcm] }
        XCTAssertTrue(session.isPlayingReply)
        audio.completePlayback()
        XCTAssertFalse(session.isPlayingReply)
    }

    func testBargeInBeforePlaybackOmitsAnEarlierSegment() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        audio.position = LiveVoicePlaybackPosition(
            playedMilliseconds: 80, segment: "8ea7650a-afc6-400d-aba5-87734dd16896"
        )
        await socket.deliver(.string(#"{"type":"thinking"}"#))
        try await until("working") { session.state == .working }
        await socket.deliver(.string(#"{"type":"speech_started"}"#))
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
        await retrySocket.deliver(.string(#"{"type":"ready","playbackTiming":true,"serverTurns":true}"#))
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
    func testValuationProgressAndReportRemainAvailableAfterEndingCall() async throws {
        let (session, socket, _) = try await activeVoice()
        defer { session.suspend() }

        await socket.deliver(.string(#"""
        {"type":"valuation_job","valuationJob":{
          "conversationId":"ios-valuation","status":"running","stage":"checking_comparables"
        }}
        """#))
        try await until("valuation running") { session.valuationJob?.status == .running }
        XCTAssertEqual(session.valuationJob?.stage, "checking_comparables")
        session.end()
        XCTAssertEqual(session.state, .ending)
        XCTAssertEqual(session.valuationJob?.conversationId, "ios-valuation")

        let referenceId = "8ea7650a-afc6-400d-aba5-87734dd16896"
        await socket.deliver(.string(#"""
        {"type":"valuation_job","valuationJob":{
          "conversationId":"ios-valuation","status":"completed","filename":"Valuation.docx",
          "referenceId":"\#(referenceId)"
        }}
        """#))
        await socket.deliver(.string(#"{"type":"done"}"#))
        try await until("call ended") { session.state == .completed }
        XCTAssertEqual(session.valuationJob?.filename, "Valuation.docx")
        XCTAssertEqual(session.valuationJob?.referenceId, referenceId)

        session.dismiss()
        XCTAssertNil(session.valuationJob)
    }

    func testValuationPreviewMatchesOnlyTheReadyWordResultInTheAcceptedChat() throws {
        let id = "8ea7650a-afc6-400d-aba5-87734dd16896"
        let event = #"""
        {"type":"valuation_job","valuationJob":{
          "conversationId":"ios-valuation","status":"completed","referenceId":"\#(id)"
        }}
        """#
        let job = try XCTUnwrap(LiveVoiceServerEvent.parse(event)?.valuationJob)
        let type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        func result(chat: String, reference: String = id, mediaType: String = type) -> ConversationResultReference {
            ConversationResultReference(
                conversationID: chat, referenceID: reference, filename: "Valuation.docx", contentType: mediaType,
                version: 1, digest: String(repeating: "a", count: 64), bytes: 100
            )
        }
        XCTAssertTrue(job.matchesReadyReport(result(chat: "ios-valuation")))
        XCTAssertFalse(job.matchesReadyReport(result(chat: "other-chat")))
        XCTAssertFalse(job.matchesReadyReport(result(chat: "ios-valuation", reference: UUID().uuidString)))
        XCTAssertFalse(job.matchesReadyReport(result(chat: "ios-valuation", mediaType: "application/pdf")))
    }

    func testValuationJobCannotPointOutsideTheConversationAPI() {
        let invalidID = #"""
        {"type":"valuation_job","valuationJob":{"conversationId":"../files","status":"completed"}}
        """#
        let invalidFile = #"""
        {"type":"valuation_job","valuationJob":{
          "conversationId":"ios-valuation","status":"completed","filename":"../Valuation.docx","referenceId":"oops"
        }}
        """#
        XCTAssertNil(LiveVoiceServerEvent.parse(invalidID))
        let repeatable = LiveVoiceServerEvent.parse(invalidFile)?.valuationJob
        XCTAssertTrue(repeatable != nil && repeatable?.filename == nil && repeatable?.referenceId == nil)
    }

    func testMuteDropsQueuedMicrophoneAudioAndLeavesPlaybackRunning() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let pcm = voicePCM(milliseconds: 100, amplitude: 2_000)
        await socket.deliver(.string(#"{"type":"speaking"}"#))
        await socket.deliver(.data(pcm))
        try await until("reply playing") { session.isPlayingReply }

        audio.capture(pcm)
        session.setMicrophoneMuted(true)
        audio.capture(pcm)
        let silentFrame = Data(count: pcm.count)
        try await until("only synthetic silence sent") { await socket.sentAudio == [silentFrame] }
        XCTAssertTrue(audio.isMicrophoneMuted)
        XCTAssertTrue(session.isPlayingReply)

        session.setMicrophoneMuted(false)
        audio.capture(pcm)
        try await until("capture restored") { await socket.sentAudio == [silentFrame, pcm] }
        XCTAssertFalse(audio.isMicrophoneMuted)
        session.setMicrophoneMuted(true)
        session.end()
        XCTAssertFalse(session.isMicrophoneMuted)
        XCTAssertFalse(audio.isMicrophoneMuted)
    }

    func testRingsUntilFirstGreetingAudioAndListensAfterPlayback() async throws {
        let (session, socket, audio) = try await ringingVoice()
        defer { session.suspend() }
        let start = await socket.commands.first
        XCTAssertEqual(start?.greet, true)
        let greeting = voicePCM(milliseconds: 100, amplitude: 2_000)
        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true,"serverTurns":true}"#))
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
        try await until("first microphone audio") { await socket.sentAudio == [greeting, quiet] }
        let initialCommands = await socket.commands.map(\.type)
        XCTAssertEqual(initialCommands, ["start"])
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
        await socket.deliver(.string(#"{"type":"ready","playbackTiming":true,"serverTurns":true}"#))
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

    func testQuietAudioStreamsWithoutLocalTurnDetection() async throws {
        let (session, socket, audio) = try await activeVoice()
        defer { session.suspend() }
        let softSpeech = voicePCM(milliseconds: 100, amplitude: 200)
        audio.capture(softSpeech)
        audio.capture(voicePCM(milliseconds: 500))
        audio.capture(Data([1]))
        try await until("quiet audio forwarded") { await socket.sentAudio.count == 2 }
        let sentFrames = await socket.sentAudio
        let commands = await socket.commands.map(\.type)
        XCTAssertEqual(sentFrames, [softSpeech, voicePCM(milliseconds: 500)])
        XCTAssertEqual(commands, ["start"])
        XCTAssertEqual(session.state, .listening)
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
