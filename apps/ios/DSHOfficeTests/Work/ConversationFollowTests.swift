@testable import DSHOffice
import Foundation
import Testing

struct ConversationFollowTests {
    @Test func decodesKeepalivesAndUTF8WithoutSplittingAnUpdate() throws {
        var parser = ConversationSSEDecoder()
        let delta = """
            {"type":"assistant","phase":"delta","epoch":"one","revision":2,
             "attemptId":"a","text":"€🏠","truncated":false}
            """
        let frames = try decode(
            ": keepalive\r\n\r\nevent: assistant\r\ndata: "
                + delta.replacingOccurrences(of: "\n", with: "\r\ndata: ") + "\r\n\r\n",
            with: &parser
        )
        #expect(frames.count == 1)
        #expect(frames.first?.text == "€🏠")
        #expect(throws: ConversationStreamError.updateRequired) {
            try decode("event: new-required-frame\n", with: &parser)
        }
    }

    @Test func resnapshotsAfterGapAndDiscardsAbandonedText() throws {
        var state = try ConversationFollowState(conversationId: "work", snapshot: frame(snapshot))
        try state.apply(frame("""
            {"type":"assistant","epoch":"one","revision":2,"phase":"start","attemptId":"a","startedAfterSequence":4}
            """))
        try state.apply(frame("""
            {"type":"assistant","epoch":"one","revision":3,"phase":"delta","attemptId":"a",
             "text":"Draft","truncated":false}
            """))
        #expect(state.assistant?.text == "Draft")

        let end = """
            {"type":"assistant","epoch":"one","revision":4,"phase":"end","attemptId":"a",
             "outcome":"abandoned","sequence":null}
            """
        try state.apply(frame(end))
        #expect(state.assistant == nil)
        #expect(throws: ConversationStreamError.discontinuity) {
            try state.apply(frame(end.replacingOccurrences(of: "\"revision\":4", with: "\"revision\":6")))
        }
        #expect(state.revision == 4)

        let replacement = snapshot.replacingOccurrences(of: "\"one\"", with: "\"two\"")
        state = try ConversationFollowState(conversationId: "work", snapshot: frame(replacement))
        #expect(state.epoch == "two")
        #expect(state.assistant == nil)
    }

    @Test func replacementKeepsOlderPagingFromResurrectingRemovedItems() throws {
        var state = try ConversationFollowState(conversationId: "work", snapshot: frame(snapshot))
        let replace = """
            {"type":"durable","epoch":"one","revision":2,"cursor":7,"operation":"replace",
             "replace":{"startSequence":1,"endSequence":4},"items":[{"kind":"unsupported","sequence":7}]}
            """
        try state.apply(frame(replace))
        let older = ConversationHistoryPage(
            conversationId: "work", revision: "owner", eventCount: 8,
            items: [.unsupported(sequence: 0, time: nil), .unsupported(sequence: 2, time: nil)],
            nextBefore: nil, richParity: "partial"
        )
        try state.prepend(older, before: 3)
        #expect(state.items.map(\.sequence) == [0, 7])
        #expect(state.nextBefore == nil)
    }

    @Test func assistantActivityResnapshotsAndClearsWithoutLosingText() throws {
        let baseline = """
            {"attemptId":"a","startedAfterSequence":4,"text":"","textTruncated":false,
             "activity":{"id":"thought-a","kind":"thinking","state":"running","title":"Thinking"}}
            """
        let activeSnapshot = snapshot.replacingOccurrences(
            of: "\"assistant\":null", with: "\"assistant\":\(baseline)"
        )
        var state = try ConversationFollowState(conversationId: "work", snapshot: frame(activeSnapshot))
        #expect(state.liveActivity?.state == .running)
        #expect(state.liveActivity?.sequence == 5)
        try state.apply(frame("""
            {"type":"assistant","epoch":"one","revision":2,"phase":"delta","attemptId":"a",
             "text":"Checking", "truncated":false}
            """))
        #expect(state.liveActivity?.id == "thought-a")
        try state.apply(frame("""
            {"type":"assistant","epoch":"one","revision":3,"phase":"delta","attemptId":"a",
             "text":" CRM", "truncated":false,"activity":null}
            """))
        #expect(state.liveActivity == nil)
        #expect(state.assistant?.text == "Checking CRM")
    }

    @Test func nativeSourceSectionRequiresASafeListOfLinks() {
        let answer = ConversationAssistantContent("""
            The **draft** is ready.

            Sources:
            - [Price Register](<https://example.com/register>)
            """)
        #expect(answer.body == "The **draft** is ready.")
        #expect(answer.sources.map(\.title) == ["Price Register"])
        #expect(answer.sources.first?.url.host == "example.com")
        let unsafe = "Sources:\n- [Open](file:///private/file)"
        #expect(ConversationAssistantContent(unsafe).body == unsafe)
        #expect(ConversationAssistantContent.markdown(unsafe).runs.allSatisfy { $0.link == nil })
        #expect(ConversationAssistantContent("Sources:\n- Still to be supplied").sources.isEmpty)
        let windows = ConversationAssistantContent(
            "Reply first.\r\nNext line.\r\n\r\nSources:\r\n- [Price Register](https://example.com)"
        )
        #expect(windows.body == "Reply first.\nNext line.")
        #expect(windows.sources.count == 1)
    }

    @Test func nativeLinksRequireHttps() {
        let httpSource = "Sources:\n- [Open](http://example.com/page)"
        #expect(ConversationAssistantContent(httpSource).sources.isEmpty)
        #expect(ConversationAssistantContent.markdown("See [x](http://example.com)").runs.allSatisfy { $0.link == nil })
        #expect(ConversationAssistantContent.markdown("See [x](https://example.com)").runs.contains { $0.link != nil })
    }

    @Test func nativeTimelineSuppressesOnlyProgressWithAMatchingActivity() {
        let fetch = "_Web page fetch requested…_"
        let search = "_Web search requested…_"
        let text = "I’ll review the register.\n\n" + fetch + "\n\n" + search
        #expect(ConversationWebProgress.remove([.fetch], from: text) == "I’ll review the register.\n\n" + search)
        #expect(ConversationWebProgress.remove([], from: text) == text)
        #expect(ConversationWebProgress.remove([.fetch], from: fetch).isEmpty)
        let pending = ConversationWebProgress.liveContent(fetch + fetch + search)
        #expect(pending.steps == [.fetch, .search])
        #expect(pending.text.isEmpty)
        let partial = ConversationWebProgress.liveContent(fetch + "_Web search")
        #expect(partial.steps == [.fetch])
        #expect(partial.text.isEmpty)
        let answer = ConversationWebProgress.liveContent(fetch + search + "Visible reply.")
        #expect(answer.steps == [.fetch, .search])
        #expect(answer.text == "Visible reply.")
        let quoted = "Visible reply. " + fetch
        #expect(ConversationWebProgress.liveContent(quoted).text == quoted)
    }

    @Test func valuationBriefUnderstandsNativeVoiceAndPropertyLaunches() throws {
        let voice = try #require(ConversationValuationBrief(message: """
            /property-valuation
            Prepare the draft property valuation report requested during my live Reagent call.
            {"subject":"House in Naas","purpose":"Probate","inspectionScope":"Desktop","verifiedAddress":"Naas"}
            """))
        #expect(voice.subject == "House in Naas")
        #expect(voice.subtitle == "Naas")
        #expect(voice.inspectionScope == "Desktop")

        let property = try #require(ConversationValuationBrief(message: """
            /property-valuation
            Prepare a private valuation draft using the selected CRM property.
            {"purpose":"Probate"}
            """))
        #expect(property.purpose == "Probate")
        #expect(property.subtitle == nil)
        let untitled = ConversationSummary(id: "work", title: "Untitled conversation",
                                           createdAt: 0, eventCount: 0, revision: "0")
        #expect(ConversationValuationBrief.displayTitle(untitled.displayTitle, hasBrief: true) == "Property valuation")
        #expect(ConversationValuationBrief.displayTitle(untitled.displayTitle, hasBrief: false) == "New chat")
        #expect(ConversationValuationBrief.displayTitle("Oriel inspection", hasBrief: true) == "Oriel inspection")

        let detachedPrompt = "Prepare a private standalone valuation draft using the supplied subject."
            + " Do not search CRM for a property."
        let detached = try #require(ConversationValuationBrief(message: """
            /property-valuation
            \(detachedPrompt)
            {"purpose":"Sale","suppliedSubject":{"address":"Naas","eircode":"W91 A000","propertyType":"House"}}
            """))
        #expect(detached.subtitle == "Naas")
        #expect(detached.eircode == "W91 A000")
        #expect(detached.propertyType == "House")
        #expect(ConversationValuationBrief(message: "/property-valuation\nCustom notes\n{\"purpose\":\"Sale\"}") == nil)
    }

    @Test func rejectsABaselineForAnotherConversationAndOverlongSSELines() throws {
        #expect(throws: ConversationStreamError.invalidFrame) {
            try ConversationFollowState(conversationId: "other", snapshot: frame(snapshot))
        }
        var parser = ConversationSSEDecoder()
        #expect(throws: ConversationStreamError.invalidFrame) {
            try decode(String(repeating: "x", count: 3 * 1024 * 1024 + 1), with: &parser)
        }
    }

    @Test func controlFramesDistinguishAnOmittedTurnFromAnExplicitClear() throws {
        var state = try ConversationFollowState(conversationId: "work", snapshot: frame(snapshot))
        try state.apply(frame("""
            {"type":"durable","epoch":"one","revision":2,"cursor":5,"operation":"append","items":[],
             "activeTurn":{"sequence":5,"startedAt":1795521600000}}
            """))
        #expect(state.activeTurn == ConversationActiveTurn(sequence: 5, startedAt: 1_795_521_600_000))
        try state.apply(frame("""
            {"type":"durable","epoch":"one","revision":3,"cursor":6,"operation":"append",
             "items":[{"kind":"unsupported","sequence":6}]}
            """))
        #expect(state.activeTurn?.sequence == 5)
        try state.apply(frame("""
            {"type":"durable","epoch":"one","revision":4,"cursor":7,"operation":"append","items":[],
             "activeTurn":null}
            """))
        #expect(state.activeTurn == nil)
        #expect(state.cursor == 7)
        #expect(state.items.map(\.sequence) == [4, 6])
    }

    @Test func rejectsUnboundOrInvalidTurnUpdatesBeforeAdvancingTheCursor() throws {
        var state = try ConversationFollowState(conversationId: "work", snapshot: frame(snapshot))
        for payload in [
            "",
            ",\"activeTurn\":{\"sequence\":4,\"startedAt\":1000}",
            ",\"activeTurn\":{\"sequence\":5,\"startedAt\":1000.5}",
        ] {
            let invalid = try frame("""
                {"type":"durable","epoch":"one","revision":2,"cursor":5,"operation":"append","items":[]\(payload)}
                """)
            #expect(throws: ConversationStreamError.invalidFrame) { try state.apply(invalid) }
            #expect(state.cursor == 4)
        }
        let badSnapshot = snapshot.replacingOccurrences(
            of: "\"assistant\":null", with: "\"activeTurn\":{\"sequence\":5,\"startedAt\":1000}"
        )
        #expect(throws: ConversationStreamError.invalidFrame) {
            try ConversationFollowState(conversationId: "work", snapshot: frame(badSnapshot))
        }
    }

    private var snapshot: String {
        """
        {"type":"snapshot","epoch":"one","revision":1,"conversationId":"work","cursor":4,
         "hasMore":true,"nextBefore":3,"items":[{"kind":"unsupported","sequence":4}],"assistant":null}
        """
    }

    private func frame(_ json: String) throws -> ConversationStreamFrame {
        try JSONDecoder().decode(ConversationStreamFrame.self, from: Data(json.utf8))
    }

    private func decode(_ text: String, with parser: inout ConversationSSEDecoder) throws -> [ConversationStreamFrame] {
        try text.utf8.compactMap { try parser.push($0) }
    }
}
