import XCTest

final class AppShellUITests: XCTestCase {
    #if REAGENT_DEMO
    @MainActor
    func testDemoLoginOpensTheCoonanProfile() {
        let app = XCUIApplication()
        app.launch()

        let enterDemo = app.buttons["account.sign-in-demo"]
        XCTAssertTrue(enterDemo.waitForExistence(timeout: 5))
        enterDemo.tap()
        XCTAssertTrue(app.tabBars.buttons["Today"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["account.sign-in-google"].exists)

        app.buttons["account.settings"].tap()
        XCTAssertTrue(app.staticTexts["Steven Kearney"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["stevenkearney@gmail.com"].exists)
        let agency = app.descendants(matching: .any)["account.demo.agency"].firstMatch
        XCTAssertEqual(agency.value as? String, "Coonan Property")
        app.buttons["account.sign-out"].tap()
        XCTAssertTrue(enterDemo.waitForExistence(timeout: 5))
        enterDemo.tap()
        XCTAssertTrue(app.tabBars.buttons["Today"].waitForExistence(timeout: 5))
    }
    #endif

    @MainActor
    func testBrowsesEveryCataloguePhotoAndReturnsToTheSelectedPhoto() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()
        let property = app.buttons["today.property.property-1"]
        XCTAssertTrue(property.waitForExistence(timeout: 6))
        property.tap()

        let browse = app.buttons["Browse all 3 photos"]
        XCTAssertTrue(browse.waitForExistence(timeout: 5))
        browse.tap()
        let next = app.buttons["Next photo"]
        let previous = app.buttons["Previous photo"]
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        XCTAssertFalse(previous.isEnabled)
        next.tap()
        XCTAssertTrue(app.staticTexts["2 of 3"].exists)
        next.tap()
        XCTAssertTrue(app.staticTexts["3 of 3"].exists)
        XCTAssertFalse(next.isEnabled)
        previous.tap()
        XCTAssertTrue(app.staticTexts["2 of 3"].exists)

        app.buttons["Close photo gallery"].tap()
        XCTAssertTrue(app.buttons["Open photo 2 of 3"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testTodayOpensTheAuthoritativePropertyRecord() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()

        let action = app.buttons["today.property.property-1"]
        XCTAssertTrue(action.waitForExistence(timeout: 5))
        action.tap()

        XCTAssertTrue(app.navigationBars["Coach House Yard"].waitForExistence(timeout: 5))
        assertReadOnlyPropertyNotice(in: app)
    }

    @MainActor
    func testTabRevisitPreservesPropertyNavigation() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()

        let properties = app.tabBars.buttons["Properties"]
        XCTAssertTrue(properties.waitForExistence(timeout: 5))
        properties.tap()
        let property = app.staticTexts["Coach House Yard"]
        XCTAssertTrue(property.waitForExistence(timeout: 5))
        property.tap()
        XCTAssertTrue(app.navigationBars["Coach House Yard"].waitForExistence(timeout: 5))

        app.tabBars.buttons["Chat"].tap()
        XCTAssertTrue(app.navigationBars["Chat"].waitForExistence(timeout: 5))
        properties.tap()

        XCTAssertTrue(app.navigationBars["Coach House Yard"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testAgencyFixtureShowsChatInMainTabs() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()

        XCTAssertTrue(app.tabBars.buttons["Today"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.tabBars.buttons["Properties"].exists)
        XCTAssertTrue(app.tabBars.buttons["People"].exists)
        XCTAssertTrue(app.tabBars.buttons["More"].exists)
        XCTAssertTrue(app.tabBars.buttons["Chat"].exists)
        XCTAssertFalse(app.tabBars.buttons["Files"].exists)

        let conversation = app.buttons["today.conversation.conversation-1"]
        XCTAssertTrue(conversation.waitForExistence(timeout: 2))
        conversation.tap()
        XCTAssertTrue(app.staticTexts["Prepare the campaign summary."].waitForExistence(timeout: 2))
        XCTAssertFalse(app.staticTexts["Unsupported rich conversation content"].exists)
        XCTAssertTrue(app.buttons["account.settings"].waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.buttons["Review AI privacy to start"].waitForExistence(timeout: 2))
        XCTAssertFalse(app.descendants(matching: .any)["work.composer.message"].exists)

        app.tabBars.buttons["Properties"].tap()
        XCTAssertTrue(app.buttons["account.settings"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Coach House Yard"].waitForExistence(timeout: 2))
        app.staticTexts["Coach House Yard"].tap()
        XCTAssertTrue(app.navigationBars["Coach House Yard"].waitForExistence(timeout: 2))
        assertReadOnlyPropertyNotice(in: app)

        let peopleTab = app.tabBars.buttons["People"]
        if peopleTab.exists { app.swipeUp() }
        XCTAssertTrue(peopleTab.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.tabBars.buttons["Properties"].isSelected)
        attachScreenshot(from: app, name: "Floating tabs collapsed")

        app.swipeDown()
        XCTAssertTrue(peopleTab.waitForExistence(timeout: 3))
        attachScreenshot(from: app, name: "Floating tabs expanded")
        peopleTab.tap()
        XCTAssertTrue(app.staticTexts["Ada Lovelace"].waitForExistence(timeout: 2))
        app.staticTexts["Ada Lovelace"].tap()
        XCTAssertTrue(app.navigationBars["Ada Lovelace"].waitForExistence(timeout: 2))
        let email = NSPredicate(format: "label CONTAINS %@ OR value == %@", "ada@example.test", "ada@example.test")
        XCTAssertTrue(app.descendants(matching: .any).matching(email).firstMatch.exists)
        XCTAssertTrue(app.staticTexts["Contact details are read only."].exists)

        app.tabBars.buttons["More"].tap()
        XCTAssertTrue(app.navigationBars["More"].waitForExistence(timeout: 2))
        XCTAssertFalse(app.buttons["more.Work"].exists)
        XCTAssertTrue(app.staticTexts["Settings"].exists)
        app.buttons["more.Settings"].tap()
        XCTAssertTrue(app.navigationBars["Account"].waitForExistence(timeout: 2))
    }

    @MainActor
    func testCompactHeadersKeepDirectoryAndChatActionsAvailable() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()

        let people = app.tabBars.buttons["People"]
        XCTAssertTrue(people.waitForExistence(timeout: 5))
        people.tap()
        let directory = app.buttons["people.directory-menu"]
        XCTAssertTrue(directory.waitForExistence(timeout: 3))
        XCTAssertTrue(app.searchFields["Search people"].exists)
        attachScreenshot(from: app, name: "Compact People header")
        directory.tap()
        app.buttons["Organisations"].tap()
        XCTAssertTrue(app.searchFields["Search organisations"].waitForExistence(timeout: 3))

        app.tabBars.buttons["Chat"].tap()
        let toolbar = app.navigationBars["Chat"]
        XCTAssertTrue(toolbar.buttons["work.newConversation"].waitForExistence(timeout: 3))
        XCTAssertTrue(toolbar.buttons["account.settings"].exists)
        let createdAt = Date(timeIntervalSince1970: 1_795_521_600)
        let timestamp = createdAt.formatted(date: .abbreviated, time: .shortened)
        XCTAssertTrue(app.staticTexts[timestamp].waitForExistence(timeout: 3))
        attachScreenshot(from: app, name: "Compact Chat header")
        toolbar.buttons["work.more"].tap()
        app.buttons["Files"].tap()
        XCTAssertTrue(app.navigationBars["Files"].waitForExistence(timeout: 3))
    }

    @MainActor
    func testOpensAndClosesWorkspacePDF() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()

        let chat = app.tabBars.buttons["Chat"]
        XCTAssertTrue(chat.waitForExistence(timeout: 5))
        chat.tap()
        app.navigationBars["Chat"].buttons["work.more"].tap()
        app.buttons["Files"].tap()
        let file = app.staticTexts["Campaign summary.pdf"]
        XCTAssertTrue(file.waitForExistence(timeout: 5))
        file.tap()
        XCTAssertTrue(app.navigationBars["Campaign summary.pdf"].waitForExistence(timeout: 5))
        attachScreenshot(from: app, name: "Workspace PDF preview")
        app.buttons["Close"].tap()
        XCTAssertTrue(file.waitForExistence(timeout: 5))
    }

    @MainActor
    func testConversationEntryAndComposer() {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()

        XCTAssertTrue(app.buttons["today.openConversations"].waitForExistence(timeout: 5))
        let chat = app.tabBars.buttons["Chat"]
        XCTAssertTrue(chat.isHittable)
        chat.tap()
        XCTAssertTrue(app.navigationBars["Chat"].waitForExistence(timeout: 5))
        app.staticTexts["Preparing the campaign"].tap()

        let review = app.buttons["Review AI privacy to start"]
        XCTAssertTrue(review.waitForExistence(timeout: 5))
        review.tap()
        XCTAssertTrue(app.staticTexts["Provider: Fixture provider"].waitForExistence(timeout: 5))
        app.buttons["I understand and agree"].tap()

        let message = app.descendants(matching: .any)["work.composer.message"]
        let send = app.buttons["work.composer.send"]
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        XCTAssertFalse(send.isEnabled)
        message.tap()
        message.typeText("Summarise this campaign.")
        XCTAssertTrue(send.isHittable)
        XCTAssertTrue(send.isEnabled)
        attachScreenshot(from: app, name: "Reagent composer with keyboard")
        send.tap()
        XCTAssertTrue(app.staticTexts["The summary is ready for review."].exists)
        XCTAssertFalse(send.isEnabled)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        attachScreenshot(from: app, name: "Reagent conversation")
    }

    @MainActor
    private func assertReadOnlyPropertyNotice(in app: XCUIApplication, line: UInt = #line) {
        let notice = app.staticTexts["Property details are read only."]
        if !notice.exists { app.swipeUp() }
        XCTAssertTrue(notice.waitForExistence(timeout: 3), line: line)
    }

    @MainActor
    private func attachScreenshot(from app: XCUIApplication, name: String) {
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    @MainActor
    func testNewChatKeepsDraftWhileRetryingCreation() {
        let app = XCUIApplication()
        app.launchArguments = ["--workspace-fixture"]
        app.launch()

        let newChat = app.buttons["work.newConversation"]
        XCTAssertTrue(newChat.waitForExistence(timeout: 5))
        newChat.tap()
        let composer = app.descendants(matching: .any)["work.composer.message"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertTrue(composer.isEnabled)
        composer.tap()
        composer.typeText("Draft a vendor update.")

        let retry = app.buttons["work.newChat.retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 8))
        XCTAssertEqual(composer.value as? String, "Draft a vendor update.")
        XCTAssertFalse(app.alerts["Conversation request"].exists)
        retry.tap()
        let privacy = app.buttons["Review AI privacy to start"]
        XCTAssertTrue(privacy.waitForExistence(timeout: 5))
        privacy.tap()
        app.buttons["I understand and agree"].tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertEqual(composer.value as? String, "Draft a vendor update.")
    }

    @MainActor
    func testGeneralWorkspaceHidesAgencyDestinations() {
        let app = XCUIApplication()
        app.launchArguments = ["--workspace-fixture"]
        app.launch()

        XCTAssertTrue(app.tabBars.buttons["Chat"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.tabBars.buttons["More"].exists)
        XCTAssertFalse(app.tabBars.buttons["Today"].exists)
        XCTAssertFalse(app.tabBars.buttons["People"].exists)
    }
}

extension AppShellUITests {
    @MainActor
    func testTodayPresentsEveryFixtureSectionAndOpensRecentWork() {
        let app = launchAgencyFixture()

        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Up next"].exists)
        XCTAssertTrue(app.staticTexts["Shared"].exists)
        XCTAssertTrue(app.staticTexts["Coach House Yard, Celbridge, Co. Kildare"].exists)
        XCTAssertTrue(app.staticTexts["Review property details"].exists)
        XCTAssertTrue(app.staticTexts["Continue working"].exists)
        XCTAssertTrue(app.staticTexts["Private"].exists)
        XCTAssertTrue(app.staticTexts["Preparing the campaign"].exists)
        XCTAssertTrue(app.staticTexts["Scheduled deliveries"].exists)
        XCTAssertTrue(app.staticTexts["No scheduled deliveries in the next seven days."].exists)

        app.buttons["today.conversation.conversation-1"].tap()
        XCTAssertTrue(app.navigationBars["Preparing the campaign"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Prepare the campaign summary."].exists)
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Today"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testPropertiesSearchesForMatchesAndNoResultsThenShowsAllFacts() {
        let app = launchAgencyFixture()
        app.tabBars.buttons["Properties"].tap()

        let search = app.searchFields["Search properties"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("Coach")
        XCTAssertTrue(app.staticTexts["Coach House Yard"].waitForExistence(timeout: 3))
        app.buttons["Clear text"].tap()
        search.typeText("Missing")
        XCTAssertTrue(app.staticTexts["Coach House Yard"].waitForNonExistence(timeout: 3))
        app.buttons["Clear text"].tap()
        XCTAssertTrue(app.staticTexts["Coach House Yard"].waitForExistence(timeout: 3))

        app.staticTexts["Coach House Yard"].tap()
        XCTAssertTrue(app.navigationBars["Coach House Yard"].waitForExistence(timeout: 5))
        for value in ["€725,000", "For Sale", "Residential", "House", "4", "3", "182 m²"] {
            assertText(value, in: app)
        }
        assertReadOnlyPropertyNotice(in: app)
    }

    @MainActor
    func testPeopleSearchesEveryDirectoryAndOpensContactActions() {
        let app = launchAgencyFixture()
        app.tabBars.buttons["People"].tap()

        let search = app.searchFields["Search people"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("Ada")
        app.keyboards.buttons["Search"].tap()
        XCTAssertTrue(app.staticTexts["Ada Lovelace"].waitForExistence(timeout: 3))
        app.buttons["Clear text"].tap()
        search.typeText("Missing")
        app.keyboards.buttons["Search"].tap()
        XCTAssertTrue(app.staticTexts["Ada Lovelace"].waitForNonExistence(timeout: 3))
        app.buttons["Clear text"].tap()
        XCTAssertTrue(app.staticTexts["Ada Lovelace"].waitForExistence(timeout: 3))

        selectPeopleDirectory("Organisations", in: app)
        XCTAssertTrue(app.searchFields["Search organisations"].waitForExistence(timeout: 3))
        exerciseAndClearSearch(app.searchFields["Search organisations"], in: app)
        selectPeopleDirectory("Groups", in: app)
        XCTAssertTrue(app.searchFields["Search groups"].waitForExistence(timeout: 3))
        exerciseAndClearSearch(app.searchFields["Search groups"], in: app)
        selectPeopleDirectory("Staff", in: app)
        XCTAssertTrue(app.staticTexts["Grace Hopper"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["grace@example.test"].exists)
        XCTAssertTrue(app.staticTexts["Staff details are read only."].exists)
        let staffSearch = app.searchFields["Search staff"]
        staffSearch.tap()
        staffSearch.typeText("Missing")
        XCTAssertTrue(app.staticTexts["Grace Hopper"].waitForNonExistence(timeout: 3))
        app.buttons["Clear text"].tap()
        XCTAssertTrue(app.staticTexts["Grace Hopper"].waitForExistence(timeout: 3))

        selectPeopleDirectory("People", in: app)
        app.staticTexts["Ada Lovelace"].tap()
        XCTAssertTrue(app.navigationBars["Ada Lovelace"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["Email ada@example.test"].exists)
        XCTAssertTrue(app.buttons["Copy ada@example.test"].exists)
        XCTAssertTrue(app.staticTexts["Mobile"].exists)
        XCTAssertTrue(app.staticTexts["+44 7700 900 142"].exists)
        XCTAssertTrue(app.buttons["Call +44 7700 900 142"].isHittable)
        XCTAssertTrue(app.buttons["Message +44 7700 900 142"].isHittable)
        attachScreenshot(from: app, name: "People contact actions")
        XCTAssertTrue(app.staticTexts["No connected records."].exists)
        XCTAssertTrue(app.staticTexts["Contact details are read only."].exists)
    }

    @MainActor
    private func launchAgencyFixture() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()
        return app
    }

    @MainActor
    private func selectPeopleDirectory(_ title: String, in app: XCUIApplication) {
        let closeSearch = app.buttons["Close"]
        if closeSearch.exists { closeSearch.tap() }
        app.buttons["people.directory-menu"].tap()
        app.cells.buttons[title].tap()
    }

    @MainActor
    private func exerciseAndClearSearch(_ search: XCUIElement, in app: XCUIApplication) {
        search.tap()
        search.typeText("Missing")
        XCTAssertEqual(search.value as? String, "Missing")
        app.buttons["Clear text"].tap()
    }

    @MainActor
    private func assertText(_ text: String, in app: XCUIApplication, line: UInt = #line) {
        let element = app.staticTexts[text]
        for _ in 0..<3 where !element.exists { app.swipeUp() }
        XCTAssertTrue(element.waitForExistence(timeout: 3), "Missing text: \(text)", line: line)
    }
}
