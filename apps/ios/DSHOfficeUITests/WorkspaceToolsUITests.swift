import XCTest

final class WorkspaceToolsUITests: XCTestCase {
    @MainActor
    func testCalendarCreatesAndEditsAnEvent() {
        let app = launchFixture("Calendar")

        XCTAssertTrue(app.staticTexts["Vendor update"].waitForExistence(timeout: 5))
        app.buttons["New event"].tap()
        let title = app.textFields["Title"]
        XCTAssertTrue(title.waitForExistence(timeout: 3))
        title.tap()
        title.typeText("Follow-up inspection")
        app.switches["All day"].tap()
        type("Maynooth", into: app.textFields["Location"])
        type("Bring the BER report", into: app.textFields["Notes"])
        app.buttons["Save"].tap()

        XCTAssertTrue(app.staticTexts["Follow-up inspection"].waitForExistence(timeout: 5))
        app.buttons["calendar.event.created-event"].tap()
        XCTAssertTrue(app.navigationBars["Event"].waitForExistence(timeout: 3))
        XCTAssertEqual(app.textFields["Location"].value as? String, "Maynooth")
        app.buttons["Cancel"].tap()
    }

    @MainActor
    func testTodoCreatesSearchesAndEditsATask() {
        let app = launchFixture("To-Do")

        XCTAssertTrue(app.staticTexts["Confirm Saturday viewing"].waitForExistence(timeout: 5))
        type("Send vendor feedback", into: app.textFields["todo.create.title"])
        app.buttons["todo.create.add"].tap()
        XCTAssertTrue(app.staticTexts["Send vendor feedback"].waitForExistence(timeout: 5))

        let search = app.searchFields["Search to-dos"]
        type("vendor", into: search)
        app.keyboards.buttons["Search"].tap()
        XCTAssertTrue(app.staticTexts["Send vendor feedback"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["Confirm Saturday viewing"].exists)
        app.buttons["Clear text"].tap()
        app.buttons["Close"].tap()

        app.staticTexts["Send vendor feedback"].tap()
        XCTAssertTrue(app.navigationBars["To-Do"].waitForExistence(timeout: 3))
        type("\nCall before 5pm", into: app.descendants(matching: .any)["todo.detail.notes"].firstMatch)
        app.switches["Due date"].tap()
        type("Email the brochure", into: app.textFields["Add a step"])
        app.cells.buttons["Add"].tap()
        XCTAssertEqual(app.textFields["Step title"].value as? String, "Email the brochure")
        app.buttons["Save"].tap()
        let task = app.staticTexts["Send vendor feedback"]
        XCTAssertTrue(task.waitForExistence(timeout: 3))
        task.tap()
        XCTAssertTrue(app.textFields["Step title"].waitForExistence(timeout: 3))
        XCTAssertEqual(app.textFields["Step title"].value as? String, "Email the brochure")
    }

    @MainActor
    func testSharedEmailSwitchesInboxAndReadsMessage() {
        let app = launchFixture("Email")

        let mailbox = app.buttons["email.mailbox-picker"]
        XCTAssertTrue(mailbox.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Viewing request"].exists)
        mailbox.tap()
        XCTAssertTrue(app.navigationBars["Shared inboxes"].waitForExistence(timeout: 3))
        app.staticTexts["Lettings"].tap()

        let message = app.buttons["email.message.lettings-message"]
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        message.tap()
        XCTAssertTrue(app.navigationBars["Message"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Could I arrange a viewing for Saturday morning?"].exists)
        XCTAssertTrue(app.staticTexts["Plain-text view · External content is not loaded"].exists)
        app.buttons["Back to shared inbox"].tap()
        XCTAssertTrue(mailbox.waitForExistence(timeout: 3))
    }

    @MainActor
    private func launchFixture(_ destination: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--agency-fixture"]
        app.launch()
        XCTAssertTrue(app.tabBars.buttons["More"].waitForExistence(timeout: 5))
        app.tabBars.buttons["More"].tap()
        let link = app.buttons["more.\(destination)"]
        XCTAssertTrue(link.waitForExistence(timeout: 3))
        link.tap()
        return app
    }

    @MainActor
    private func type(_ text: String, into field: XCUIElement) {
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.tap()
        field.typeText(text)
    }
}
