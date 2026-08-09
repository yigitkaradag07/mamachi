import XCTest
@testable import Mamachi

final class AppModelControlTests: XCTestCase {
    @MainActor
    func testMuteMicrophoneDisengagesListeningWithoutDisconnectingVoice() {
        let model = AppModel()
        model.isEngaged = true
        model.voiceState = .listening
        model.microphoneLevel = 0.7

        model.muteMicrophone()

        XCTAssertFalse(model.isEngaged)
        XCTAssertEqual(model.voiceState, .connected)
        XCTAssertEqual(model.microphoneLevel, 0)
    }

    @MainActor
    func testOverlayRecoveryActionsForwardToApplicationDelegate() {
        let model = AppModel()
        var didHide = false
        var didQuit = false
        model.onHideOverlay = { didHide = true }
        model.onQuitApplication = { didQuit = true }

        model.hideOverlay()
        model.quitApplication()

        XCTAssertTrue(didHide)
        XCTAssertTrue(didQuit)
    }

    @MainActor
    func testComputerControlProfilesPersistAndRemainCustomizable() {
        preservingComputerControlDefaults {
            let defaults = UserDefaults.standard
            defaults.removeObject(forKey: "computerCapabilities")
            defaults.removeObject(forKey: "computerConfirmationMode")

            let initial = AppModel()
            XCTAssertEqual(initial.computerCapabilities, ComputerCapability.assistive)
            XCTAssertEqual(initial.computerConfirmationMode, .sensitive)

            initial.updateComputerControlSettings(
                capabilities: ComputerCapability.full,
                confirmationMode: .never
            )
            let restored = AppModel()
            XCTAssertEqual(ComputerControlProfile.matching(restored.computerCapabilities), .full)
            XCTAssertEqual(restored.computerConfirmationMode, .never)

            var customized = restored.computerCapabilities
            customized.remove(.shell)
            restored.updateComputerControlSettings(
                capabilities: customized,
                confirmationMode: .always
            )
            XCTAssertEqual(ComputerControlProfile.matching(restored.computerCapabilities), .custom)
            XCTAssertEqual(restored.computerConfirmationMode, .always)
        }
    }

    @MainActor
    func testVoiceEnginePersistsAndSyncs() {
        let defaults = UserDefaults.standard
        let previous = defaults.string(forKey: "voiceEngine")
        defer {
            if let previous {
                defaults.set(previous, forKey: "voiceEngine")
            } else {
                defaults.removeObject(forKey: "voiceEngine")
            }
        }
        defaults.removeObject(forKey: "voiceEngine")

        let model = AppModel()
        XCTAssertEqual(model.voiceEngine, .realtime, "Speech-to-speech is the default engine")

        model.setVoiceEngine(.cascade)
        XCTAssertEqual(model.voiceEngine, .cascade)
        XCTAssertEqual(defaults.string(forKey: "voiceEngine"), "cascade")
        XCTAssertEqual(AppModel().voiceEngine, .cascade)
    }

    func testOMPLoginDetectionAcceptsUsageAndNonUsageAccounts() {
        XCTAssertTrue(CodingAgentDiscovery.ompLoginAvailable(
            exitCode: 0,
            output: #"{"reports":[{"provider":"openai-codex"}],"accountsWithoutUsage":[]}"#
        ))
        XCTAssertTrue(CodingAgentDiscovery.ompLoginAvailable(
            exitCode: 0,
            output: #"{"reports":[],"accountsWithoutUsage":["provider-without-metering"]}"#
        ))
        XCTAssertFalse(CodingAgentDiscovery.ompLoginAvailable(
            exitCode: 1,
            output: #"{"reports":[{"provider":"openai-codex"}]}"#
        ))
        XCTAssertFalse(CodingAgentDiscovery.ompLoginAvailable(exitCode: 0, output: "not json"))
    }

    @MainActor
    func testDaemonWorkspaceRegistryReplacesLocallyRememberedRepositories() {
        preservingWorkspaceDefaults {
            UserDefaults.standard.set(["/tmp/gone"], forKey: "workspaces")
            let model = AppModel()

            model.applyWorkspaces([
                "workspace": "/tmp/api",
                "workspaces": [
                    ["path": "/tmp/api", "name": "api", "pinned": true],
                    ["path": "/tmp/web", "name": "web", "pinned": false],
                ],
            ])

            XCTAssertEqual(model.workspace, "/tmp/api")
            XCTAssertEqual(model.workspaces.map(\.path), ["/tmp/api", "/tmp/web"])
            // An adopted repository works this session but is not remembered
            // for the next launch.
            XCTAssertEqual(model.workspaces.map(\.pinned), [true, false])
            XCTAssertEqual(UserDefaults.standard.stringArray(forKey: "workspaces"), ["/tmp/api"])
            // A repository the daemon no longer reports is gone locally too.
            XCTAssertFalse(model.workspaces.contains { $0.path == "/tmp/gone" })
        }
    }

    @MainActor
    func testRemovingTheLastRepositoryIsRefused() {
        preservingWorkspaceDefaults {
            let model = AppModel()
            model.applyWorkspaces([
                "workspace": "/tmp/only",
                "workspaces": [["path": "/tmp/only", "name": "only", "pinned": true]],
            ])

            model.removeWorkspace("/tmp/only")

            XCTAssertEqual(model.workspaces.map(\.path), ["/tmp/only"])
            XCTAssertEqual(model.errorMessage, "Mamachi needs at least one repository.")
        }
    }

    private func preservingWorkspaceDefaults(_ body: () -> Void) {
        let defaults = UserDefaults.standard
        let priorWorkspace = defaults.object(forKey: "workspace")
        let priorWorkspaces = defaults.object(forKey: "workspaces")
        defer {
            if let priorWorkspace {
                defaults.set(priorWorkspace, forKey: "workspace")
            } else {
                defaults.removeObject(forKey: "workspace")
            }
            if let priorWorkspaces {
                defaults.set(priorWorkspaces, forKey: "workspaces")
            } else {
                defaults.removeObject(forKey: "workspaces")
            }
        }
        body()
    }

    private func preservingComputerControlDefaults(_ body: () -> Void) {
        let defaults = UserDefaults.standard
        let priorCapabilities = defaults.object(forKey: "computerCapabilities")
        let priorConfirmationMode = defaults.object(forKey: "computerConfirmationMode")
        defer {
            if let priorCapabilities {
                defaults.set(priorCapabilities, forKey: "computerCapabilities")
            } else {
                defaults.removeObject(forKey: "computerCapabilities")
            }
            if let priorConfirmationMode {
                defaults.set(priorConfirmationMode, forKey: "computerConfirmationMode")
            } else {
                defaults.removeObject(forKey: "computerConfirmationMode")
            }
        }
        body()
    }
}
