import SwiftUI

private struct LiveVoiceAccessKey: EnvironmentKey {
    static let defaultValue: LiveVoiceAccess? = nil
}

extension EnvironmentValues {
    var liveVoiceAccess: LiveVoiceAccess? {
        get { self[LiveVoiceAccessKey.self] }
        set { self[LiveVoiceAccessKey.self] = newValue }
    }
}

struct LiveVoiceButton: View {
    @Environment(\.liveVoiceAccess) private var access
    var sourceSessionID: String?

    var body: some View {
        if let access, access.isAvailable {
            Button {
                access.present(sourceSessionID: sourceSessionID)
            } label: {
                Label("Call Reagent", systemImage: "phone")
            }
            .accessibilityIdentifier("work.liveVoice")
        }
    }
}

struct LiveVoiceView: View {
    let access: LiveVoiceAccess
    let session: LiveVoiceSession
    @State private var privacy: PrivacyState = .checking

    private enum PrivacyState {
        case checking
        case ready(supportsGreeting: Bool, transcriptionEnabled: Bool)
        case review(AIDisclosure)
        case unavailable
        case failed
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    voiceHeader
                    controls
                }
                .frame(maxWidth: 460)
                .padding(.vertical, 40)
                .padding(.horizontal, OfficeTheme.pageMargin)
                .frame(maxWidth: .infinity)
            }
            .background(OfficeTheme.canvas)
            .navigationTitle("Live voice")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { access.close() }
                        .disabled(cannotDismiss)
                }
            }
        }
        .interactiveDismissDisabled(cannotDismiss)
        .task { await checkPrivacy() }
        .onChange(of: session.state) { _, state in
            if state == .completed { access.completePresentedCall(session) }
        }
    }

    private var cannotDismiss: Bool {
        session.isActive && session.state != .ending
    }

    private var voiceHeader: some View {
        VStack(spacing: 14) {
            Image(systemName: "waveform")
                .font(.system(size: 36, weight: .medium))
                .foregroundStyle(OfficeTheme.accent)
                .frame(width: 88, height: 88)
                .background(OfficeTheme.accent.opacity(0.1), in: Circle())
                .accessibilityHidden(true)
            Text(headline)
                .font(.title2.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("work.liveVoice.status")
            if let message = session.message {
                Text(message).foregroundStyle(OfficeTheme.secondaryText)
            } else if session.state == .idle {
                Text(idlePrivacyMessage)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .accessibilityIdentifier("work.liveVoice.privacy")
            } else if session.state == .ending {
                Text("Accepted work can finish after you close this screen.")
                    .foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .multilineTextAlignment(.center)
    }

    private var idlePrivacyMessage: String {
        if case .ready(_, let transcriptionEnabled) = privacy, transcriptionEnabled {
            return "Your spoken exchange is transcribed and saved privately in Reagent. "
                + "The audio remains temporary. You can review or delete the transcript like a conversation."
        }
        return "Talk to Reagent and hear replies. Voice is temporary. Saved work stays in Reagent."
    }

    private var headline: String {
        switch session.state {
        case .idle: "Talk to Reagent"
        case .connecting: "Ringing…"
        case .greeting: "Reagent answered"
        case .listening: "Listening"
        case .speaking: "Reagent is speaking"
        case .working: "Reagent is working"
        case .ending: "Ending call…"
        case .completed: session.message == nil ? "Call ended" : "Call interrupted"
        case .failed: "Live voice unavailable"
        }
    }

    @ViewBuilder
    private var controls: some View {
        if session.isActive {
            HStack(spacing: 14) {
                Menu {
                    Button { session.selectOutputRoute(.receiver) } label: {
                        Label("iPhone", systemImage: session.outputRoute == .receiver ? "checkmark" : "iphone")
                    }
                    Button { session.selectOutputRoute(.speaker) } label: {
                        Label("Speaker", systemImage: session.outputRoute == .speaker ? "checkmark" : "speaker.wave.2")
                    }
                    if session.outputRoute == .external {
                        Label("Audio device", systemImage: "checkmark")
                    }
                } label: {
                    Label(outputRouteLabel, systemImage: outputRouteIcon)
                        .frame(minHeight: OfficeTheme.minimumTarget)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("work.liveVoice.outputRoute")

                Button {
                    session.setActivitySoundsEnabled(!session.activitySoundsEnabled)
                } label: {
                    Label(
                        session.activitySoundsEnabled ? "Activity sound on" : "Activity sound off",
                        systemImage: session.activitySoundsEnabled ? "waveform" : "waveform.slash"
                    )
                    .labelStyle(.iconOnly)
                    .frame(minHeight: OfficeTheme.minimumTarget)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("work.liveVoice.activitySound")

                Button(role: .destructive) { session.end() } label: {
                    Label("End call", systemImage: "phone.down")
                        .frame(minHeight: OfficeTheme.minimumTarget)
                }
                .buttonStyle(.bordered)
                .disabled(session.state == .ending)
                .accessibilityIdentifier("work.liveVoice.end")
            }
        } else if session.state != .completed || session.message != nil {
            privacyControls
        }
    }

    private var outputRouteLabel: String {
        switch session.outputRoute {
        case .receiver: "iPhone"
        case .speaker: "Speaker"
        case .external: "Audio device"
        }
    }

    private var outputRouteIcon: String {
        switch session.outputRoute {
        case .receiver: "iphone"
        case .speaker: "speaker.wave.2"
        case .external: "airpodspro"
        }
    }

    @ViewBuilder
    private var privacyControls: some View {
        switch privacy {
        case .checking:
            ProgressView("Checking voice availability…")
        case .ready(let supportsGreeting, let transcriptionEnabled):
            Button {
                session.start(expectGreeting: supportsGreeting, saveTranscript: transcriptionEnabled)
            } label: {
                Label(session.state == .failed ? "Try again" : "Call Reagent", systemImage: "phone")
                    .frame(minHeight: OfficeTheme.minimumTarget)
            }
            .officeProminentAction()
            .accessibilityIdentifier("work.liveVoice.start")
        case .review(let disclosure):
            privacyDisclosure(disclosure)
        case .unavailable:
            Text("Live voice is unavailable for this workspace.")
                .foregroundStyle(OfficeTheme.secondaryText)
        case .failed:
            Text("Couldn’t check voice availability.").foregroundStyle(OfficeTheme.secondaryText)
            Button("Try again") { Task { await checkPrivacy() } }
        }
    }

    private func privacyDisclosure(_ disclosure: AIDisclosure) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("AI privacy").font(.headline)
            Text(disclosure.provider).font(.subheadline.weight(.medium))
            Text(disclosure.purpose)
            Text(disclosure.data)
            Button("I understand and agree") {
                Task { await acceptDisclosure(disclosure) }
            }
            .officeProminentAction()
        }
        .multilineTextAlignment(.leading)
    }

    private func checkPrivacy() async {
        privacy = .checking
        do {
            let capability = try await access.capability()
            try Task.checkCancellation()
            guard capability.enabled else {
                privacy = .unavailable
                return
            }
            if capability.consentRequired {
                let preference = try await access.privacy.preference()
                try Task.checkCancellation()
                privacy = preference.disclosure.map(PrivacyState.review) ?? .failed
            } else {
                let supportsGreeting = capability.supportsGreeting == true
                let transcriptionEnabled = capability.transcriptionEnabled == true
                privacy = .ready(supportsGreeting: supportsGreeting, transcriptionEnabled: transcriptionEnabled)
                access.startPresentedCall(
                    session, expectGreeting: supportsGreeting, saveTranscript: transcriptionEnabled
                )
            }
        } catch {
            if !Task.isCancelled { privacy = .failed }
        }
    }

    private func acceptDisclosure(_ disclosure: AIDisclosure) async {
        guard case .review = privacy else { return }
        privacy = .checking
        do {
            let preference = try await access.privacy.setConsent(true, version: disclosure.version)
            if preference.consented {
                await checkPrivacy()
            } else {
                privacy = .failed
            }
        } catch {
            privacy = .failed
        }
    }
}
