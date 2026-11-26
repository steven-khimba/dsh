@testable import DSHOffice
import XCTest

final class TodoMessageCaptureViewTests: XCTestCase {
    func testSuggestedTitleUsesFirstLineAndStaysWithinOwnerLimit() {
        let title = ConversationHistoryView.suggestedTodoTitle(
            "  Follow   up with the buyer\nThis second line is context only.  "
        )

        XCTAssertEqual(title, "Follow up with the buyer")
        XCTAssertLessThanOrEqual(title.utf16.count, 100)
    }

    func testSuggestedTitleDoesNotSplitALongGrapheme() {
        let family = "👨‍👩‍👧‍👦"
        let title = ConversationHistoryView.suggestedTodoTitle(
            String(repeating: "a", count: 98) + family + " later"
        )

        XCTAssertEqual(title, String(repeating: "a", count: 98) + "…")
        XCTAssertLessThanOrEqual(title.utf16.count, 100)
    }
}
