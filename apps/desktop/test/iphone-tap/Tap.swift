import XCTest

/// Taps the link named LABEL in the running app, as a finger would: iOS ignores links that a
/// script "clicks" when they open a new window.
final class Tap: XCTestCase {
    @MainActor
    func testTap() {
        let app = XCUIApplication(bundleIdentifier: "com.cloudmailmcp.app")
        app.activate()
        let label = ProcessInfo.processInfo.environment["LABEL"] ?? ""
        let link = app.webViews.links[label].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 60), "no link named \(label)")
        link.tap()
    }
}
