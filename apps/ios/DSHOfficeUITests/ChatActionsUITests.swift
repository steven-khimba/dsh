import XCTest

final class ChatActionsUITests: XCTestCase {
    @MainActor
    func testStreamingConversationPreservesReadingPositionAndStopsAfterReconnect() {
        let app = launchChatFixture(additionalArguments: ["--chat-stream-fixture"])
        attachScreenshot(from: app, name: "Reagent chat history")
        acceptFixtureChatPrivacy(in: app)
        app.staticTexts["Preparing the campaign"].tap()

        let stream = app.staticTexts["I’m reviewing recent buyer interest before drafting the campaign update."]
        let status = app.descendants(matching: .any)["work.conversation.working"].firstMatch
        XCTAssertTrue(stream.waitForExistence(timeout: 5))
        XCTAssertTrue(status.exists)
        XCTAssertTrue(app.tabBars.buttons["Chat"].isHittable)
        attachScreenshot(from: app, name: "Reagent chat running")

        let transcript = app.scrollViews["work.conversation.transcript"]
        transcript.swipeDown(velocity: .fast)
        let jump = app.buttons["work.conversation.jumpToLatest"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        XCTAssertGreaterThanOrEqual(jump.frame.height, 44)
        attachScreenshot(from: app, name: "Reagent chat scrolled back")

        let reconnecting = app.descendants(matching: .any)["work.conversation.reconnecting"].firstMatch
        XCTAssertTrue(reconnecting.waitForExistence(timeout: 10))
        XCTAssertTrue(reconnecting.waitForNonExistence(timeout: 8))
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(jump.isHittable)
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Writing campaign update"].exists)

        let stop = app.buttons["work.conversation.stop"]
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertGreaterThanOrEqual(stop.frame.height, 44)
        stop.tap()

        let saved = app.staticTexts["I kept the campaign notes gathered before you stopped the response."]
        XCTAssertTrue(saved.waitForExistence(timeout: 5))
        XCTAssertTrue(status.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons.matching(identifier: "work.conversation.copyReply").firstMatch.exists)
        XCTAssertTrue(app.buttons["Expand research"].exists)
        attachScreenshot(from: app, name: "Reagent chat at rest")
    }

    @MainActor
    private func acceptFixtureChatPrivacy(in app: XCUIApplication) {
        app.staticTexts["Vendor follow-up"].tap()
        let review = app.buttons["Review AI privacy to start"]
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        review.tap()
        app.buttons["I understand and agree"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["work.composer.message"].waitForExistence(timeout: 5))
        app.navigationBars.buttons["Chat"].tap()
    }

    @MainActor
    func testConversationActivityShowsCompactRowsAndDisclosesDetails() {
        let app = launchChatFixture()
        let conversation = app.staticTexts["Property valuation"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 5))
        conversation.tap()
        let subject = app.navigationBars.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "Detached home in Naas")).firstMatch
        XCTAssertTrue(subject.waitForExistence(timeout: 5))
        let activity = app.buttons["work.conversation.activity"]
        XCTAssertTrue(activity.waitForExistence(timeout: 5))
        let search = app.buttons["work.conversation.activity.row.search"]
        let searchDetail = app.staticTexts["Naas comparable sales"]
        XCTAssertTrue(search.isHittable)
        XCTAssertFalse(searchDetail.exists)
        let subagent = app.buttons["work.conversation.activity.row.subagent"]
        let subagentDetail = app.staticTexts["Reviewing Naas comparables"]
        XCTAssertTrue(subagentDetail.exists)
        XCTAssertFalse(app.staticTexts["Web page fetch requested…"].exists)
        let fetch = app.descendants(matching: .any)
            .matching(identifier: "work.conversation.activity.row.activity:hosted:5:web_fetch").firstMatch
        XCTAssertTrue(fetch.label.contains("2 requests"))

        app.buttons["Review AI privacy to start"].tap()
        let accept = app.buttons["I understand and agree"]
        XCTAssertTrue(accept.waitForExistence(timeout: 5))
        accept.tap()
        XCTAssertTrue(app.descendants(matching: .any)["work.composer.message"].waitForExistence(timeout: 5))
        attachScreenshot(from: app, name: "Dense Reagent activity timeline")

        search.tap()
        XCTAssertTrue(searchDetail.waitForExistence(timeout: 3))
        search.tap()
        XCTAssertTrue(searchDetail.waitForNonExistence(timeout: 3))
        subagent.tap()
        XCTAssertTrue(subagentDetail.waitForNonExistence(timeout: 3))
        subagent.tap()
        XCTAssertTrue(subagentDetail.waitForExistence(timeout: 3))
        activity.tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 3))
        activity.tap()
        XCTAssertTrue(search.waitForExistence(timeout: 3))

        let transcript = app.scrollViews["work.conversation.transcript"]
        transcript.swipeUp()
        let sources = app.descendants(matching: .any).matching(identifier: "work.conversation.sources").firstMatch
        XCTAssertTrue(sources.waitForExistence(timeout: 3))
        sources.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Price Register"))
            .firstMatch.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Draft Probate Valuation.docx"].exists)
        transcript.swipeDown()
        let brief = app.descendants(matching: .any)
            .matching(identifier: "work.conversation.valuation-brief").firstMatch
        XCTAssertTrue(brief.waitForExistence(timeout: 3))
    }

    @MainActor
    func testSavedCallLabelsClippedSpeech() {
        let app = launchChatFixture()
        let conversation = app.staticTexts["Viewing notes"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 5))
        conversation.tap()
        XCTAssertTrue(app.staticTexts["What’s the valuation for, and"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Incomplete voice segment"].exists)
    }

    @MainActor
    func testDeleteConversationAlertIsCentredAndTargetsTheSwipedRow() {
        let app = launchChatFixture()
        let target = app.staticTexts["Quarterly vendor update"]
        XCTAssertTrue(target.waitForExistence(timeout: 5))

        revealActions(for: "Quarterly vendor update", in: app)
        let deleteAction = app.buttons["Delete"]
        XCTAssertTrue(deleteAction.waitForExistence(timeout: 3))
        deleteAction.tap()

        let alert = app.alerts["Delete conversation?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        XCTAssertLessThan(abs(alert.frame.midX - app.frame.midX), 2)
        XCTAssertLessThan(abs(alert.frame.midY - app.frame.midY), app.frame.height * 0.2)
        XCTAssertTrue(alert.staticTexts[
            "“Quarterly vendor update” and its draft will be permanently removed from your workspace."
        ].exists)
        attachScreenshot(from: app, name: "Centred conversation deletion alert")

        alert.buttons["Cancel"].tap()
        XCTAssertTrue(target.waitForExistence(timeout: 3))
        revealActions(for: "Quarterly vendor update", in: app)
        XCTAssertTrue(deleteAction.waitForExistence(timeout: 3))
        deleteAction.tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        alert.buttons["Delete conversation"].tap()
        XCTAssertTrue(target.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Preparing the campaign"].exists)
    }

    @MainActor
    func testChatSearchMatchesAndClearsAnEmptyResult() {
        let app = launchChatFixture()
        let search = app.searchFields["Search conversation titles"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("Vendor")
        XCTAssertTrue(app.staticTexts["Vendor follow-up"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["Preparing the campaign"].exists)

        app.buttons["Clear text"].tap()
        search.typeText("No matching title")
        XCTAssertTrue(app.staticTexts["Vendor follow-up"].waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.descendants(matching: .any)["work.search.empty"].firstMatch.waitForExistence(timeout: 3))
        attachScreenshot(from: app, name: "Chat search with no results")
        app.buttons["Clear text"].tap()
        XCTAssertTrue(app.staticTexts["Preparing the campaign"].waitForExistence(timeout: 3))
    }

    @MainActor
    func testRenamesConversationAfterValidatingTheTitle() {
        let app = launchChatFixture()
        let target = app.staticTexts["Vendor follow-up"]
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        revealActions(for: "Vendor follow-up", in: app)
        app.buttons["Rename"].tap()
        let title = app.descendants(matching: .any)["work.rename.title"]
        XCTAssertTrue(title.waitForExistence(timeout: 3))
        let save = app.navigationBars["Rename conversation"].buttons["Save"]
        XCTAssertFalse(save.isEnabled)

        title.tap(withNumberOfTaps: 3, numberOfTouches: 1)
        title.typeText(" ")
        XCTAssertFalse(save.isEnabled)
        title.tap(withNumberOfTaps: 3, numberOfTouches: 1)
        title.typeText("Vendor update ready")
        XCTAssertTrue(save.isEnabled)
        attachScreenshot(from: app, name: "Validated conversation title")
        save.tap()
        XCTAssertTrue(app.staticTexts["Vendor update ready"].waitForExistence(timeout: 5))
        XCTAssertFalse(target.exists)
    }

    @MainActor
    func testForkConversationCanBeCancelledThenConfirmed() {
        let app = launchChatFixture()
        let source = app.staticTexts["Viewing notes"]
        XCTAssertTrue(source.waitForExistence(timeout: 5))
        revealActions(for: "Viewing notes", in: app)
        app.buttons["Fork"].tap()
        let alert = app.alerts["Fork conversation?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        XCTAssertTrue(alert.staticTexts[
            "Copy “Viewing notes” through its latest completed turn. The original will remain in Chat."
        ].exists)
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(source.waitForExistence(timeout: 3))

        revealActions(for: "Viewing notes", in: app)
        app.buttons["Fork"].tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 3))
        alert.buttons["Fork conversation"].tap()
        XCTAssertTrue(app.navigationBars["Fork of Viewing notes"].waitForExistence(timeout: 5))
        attachScreenshot(from: app, name: "Forked conversation")
    }

    @MainActor
    private func launchChatFixture(additionalArguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"] + additionalArguments
        app.launch()
        let chat = app.tabBars.buttons["Chat"]
        XCTAssertTrue(chat.waitForExistence(timeout: 5))
        chat.tap()
        return app
    }

    @MainActor
    private func revealActions(for title: String, in app: XCUIApplication, line: UInt = #line) {
        let label = app.staticTexts[title]
        XCTAssertTrue(label.waitForExistence(timeout: 3), line: line)
        let row = app.cells.containing(.staticText, identifier: title).firstMatch
        if row.exists {
            row.swipeLeft()
            return
        }
        let verticalOffset = (label.frame.midY - app.frame.minY) / app.frame.height
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.87, dy: verticalOffset))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.24, dy: verticalOffset))
        start.press(forDuration: 0.05, thenDragTo: end)
    }

    @MainActor
    private func attachScreenshot(from app: XCUIApplication, name: String) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
