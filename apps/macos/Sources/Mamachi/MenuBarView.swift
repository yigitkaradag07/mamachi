import AppKit
import SwiftUI

struct MenuBarView: View {
    @ObservedObject var model: AppModel
    let showOverlay: () -> Void
    let hideOverlay: () -> Void

    var body: some View {
        Group {
            Label(model.menuBarStatusText, systemImage: model.menuBarSystemImage)
                .foregroundStyle(.secondary)

            Divider()

            Button {
                showOverlay()
                model.toggleEngagement()
            } label: {
                Label(model.isEngaged ? "Sleep microphone" : "Talk to Mamachi", systemImage: model.isEngaged ? "mic.slash" : "mic")
            }
            .keyboardShortcut(.space, modifiers: [.option])

            Button {
                model.setInteractionMode(.text)
                model.drawerExpanded = true
                showOverlay()
            } label: {
                Label("Open Silent Chat", systemImage: "text.bubble")
            }

            if model.pendingBrief != nil {
                Button {
                    showOverlay()
                    model.toggleEngagement()
                } label: {
                    Label("Listen to Waiting Update", systemImage: "bell.badge")
                }
            }

            Button("Open Mamachi", action: showOverlay)
            Button("Hide Indicator", action: hideOverlay)

            Divider()

            if let task = model.activeTask {
                VStack(alignment: .leading) {
                    Text("Coding")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(task.objective)
                        .lineLimit(2)
                    Text(task.state.replacingOccurrences(of: "_", with: " ").capitalized)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if task.state == "paused" || task.state == "awaiting_user" {
                    Button("Resume Coding") { model.controlActiveTask("resume") }
                } else if task.state == "running" || task.state == "pause_requested" {
                    Button("Pause Coding") { model.controlActiveTask("pause") }
                }
                Button("Cancel Coding", role: .destructive) { model.controlActiveTask("cancel") }
            } else {
                Text(model.daemonConnected ? "Coder idle" : "Starting daemon…")
                    .foregroundStyle(.secondary)
            }

            Divider()

            if model.workspaces.count > 1 {
                Menu {
                    ForEach(model.workspaces) { repository in
                        Button {
                            model.focusWorkspace(repository.path)
                        } label: {
                            Label(
                                repository.name,
                                systemImage: repository.path == model.workspace ? "checkmark" : "folder"
                            )
                        }
                    }
                    Divider()
                    Button("Add Repository…") { model.chooseWorkspace() }
                } label: {
                    Label(
                        "\(model.workspaceName(model.workspace)) +\(model.workspaces.count - 1)",
                        systemImage: "folder"
                    )
                }
            } else {
                Button {
                    model.chooseWorkspace()
                } label: {
                    Label(model.workspaceName(model.workspace), systemImage: "folder")
                }
            }

            Button(action: model.openSettings) {
                Label("Settings…", systemImage: "gear")
            }

            Divider()

            Button("Quit Mamachi", action: model.quitApplication)
                .keyboardShortcut("q")
        }
    }
}
