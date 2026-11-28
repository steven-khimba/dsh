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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let access: LiveVoiceAccess
    let session: LiveVoiceSession
    let workModel: WorkModel
    let valuationActivities: ValuationLiveActivities?
    @State private var privacy: PrivacyState = .checking

    private enum PrivacyState {
        case checking
        case ready(LiveVoiceCapability)
        case review(AIDisclosure)
        case unavailable
        case failed
    }

    var body: some View {
        NavigationStack {
            Group {
                if session.isActive {
                    activeCall
                } else {
                    ScrollView {
                        VStack(spacing: 24) {
                            voiceHeader
                            if let job = session.valuationJob {
                                valuationCard(job)
                            } else if session.state != .completed || session.message != nil {
                                privacyControls
                            }
                        }
                        .frame(maxWidth: 460)
                        .padding(.vertical, 40)
                        .padding(.horizontal, OfficeTheme.pageMargin)
                        .frame(maxWidth: .infinity)
                    }
                }
            }
            .background { OfficeTheme.canvas.ignoresSafeArea() }
            .navigationTitle("Live voice")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarVisibility(session.isActive ? .hidden : .visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { access.close() }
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

    private func valuationCard(_ job: LiveVoiceValuationJob) -> some View {
        let canTrack: Bool
        if case .ready(let capability) = privacy {
            canTrack = capability.valuationLiveActivities == true
        } else {
            canTrack = false
        }
        return LiveVoiceValuationCard(
            job: job, model: workModel, session: session, activities: canTrack ? valuationActivities : nil
        )
    }

    private var voiceHeader: some View {
        VStack(spacing: 14) {
            voiceBubble(size: 88)
            statusText.font(.title2.weight(.semibold))
            if let message = session.message {
                Text(message).foregroundStyle(OfficeTheme.secondaryText)
            } else if session.state == .idle {
                Text(idlePrivacyMessage)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .accessibilityIdentifier("work.liveVoice.privacy")
            }
        }
        .multilineTextAlignment(.center)
    }

    private var idlePrivacyMessage: String {
        if case .ready(let capability) = privacy, capability.transcriptionEnabled == true {
            return "Speech-to-text helps Reagent understand and recover Eircodes. "
                + "Saving is enabled, so your spoken exchange is transcribed and saved privately in Reagent. "
                + "The audio remains temporary. You can review or delete the transcript like a conversation."
        }
        return "Speech-to-text helps Reagent understand and recover Eircodes during the call. "
            + "It stays temporary unless saving is enabled, and audio remains temporary. Saved work stays in Reagent."
    }

    static func headline(for session: LiveVoiceSession) -> String {
        switch session.state {
        case .idle: "Talk to Reagent"
        case .connecting: "Ringing…"
        case .greeting: "Reagent answered"
        case .listening: session.isMicrophoneMuted ? "Microphone muted" : "Listening"
        case .speaking: "Reagent is speaking"
        case .working: "Reagent is working"
        case .ending: "Ending call…"
        case .completed: session.message == nil ? "Call ended" : "Call interrupted"
        case .failed: "Live voice unavailable"
        }
    }

    @ViewBuilder
    private var privacyControls: some View {
        switch privacy {
        case .checking:
            ProgressView("Checking voice availability…")
        case .ready(let capability):
            Button {
                let origin = session.state == .failed
                    ? LiveVoiceGreetingLatencyOrigin.retry : .explicitCall
                access.startPresentedCall(session, capability: capability, greetingLatencyOrigin: origin)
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
            Button("Try again") {
                session.beginGreetingLatency(.retry)
                Task { await checkPrivacy() }
            }
        }
    }

    private func privacyDisclosure(_ disclosure: AIDisclosure) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("AI privacy").font(.headline)
            Text(disclosure.provider).font(.subheadline.weight(.medium))
            Text(disclosure.purpose)
            Text(disclosure.data)
            Button("I understand and agree") {
                session.beginGreetingLatency(.consentAcceptance)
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
                session.cancelGreetingLatency()
                privacy = .unavailable
                return
            }
            if capability.consentRequired {
                let preference = try await access.privacy.preference()
                try Task.checkCancellation()
                if let disclosure = preference.disclosure {
                    session.cancelGreetingLatency()
                    privacy = .review(disclosure)
                } else {
                    session.cancelGreetingLatency()
                    privacy = .failed
                }
            } else {
                session.cancelGreetingLatency()
                privacy = .ready(capability)
            }
        } catch {
            session.cancelGreetingLatency()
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
                session.cancelGreetingLatency()
                privacy = .failed
            }
        } catch {
            session.cancelGreetingLatency()
            privacy = .failed
        }
    }
}

private extension LiveVoiceView {
    var activeCall: some View {
        VStack(spacing: 0) {
            callHeader
                .padding(.top, 8)
            GeometryReader { geometry in
                ScrollView {
                    VStack(spacing: 22) {
                        if session.eircodeRecovery != nil, session.state != .ending {
                            LiveVoiceEircodeRecoveryView(session: session)
                        } else if let review = session.addressReview, session.state != .ending {
                            addressReview(review)
                        } else if let job = session.valuationJob {
                            compactStatus
                            valuationCard(job)
                        } else {
                            focusContent
                        }
                    }
                    .padding(.vertical, 16)
                    .frame(maxWidth: .infinity, minHeight: geometry.size.height)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            callDock
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 12)
        .frame(maxWidth: 460)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(OfficeTheme.primaryText)
    }

    var callHeader: some View {
        HStack(spacing: 10) {
            Image(systemName: "waveform.circle.fill")
                .font(.title2)
                .foregroundStyle(OfficeTheme.accent)
                .accessibilityHidden(true)
            Text("Reagent")
                .font(.headline)
            Spacer(minLength: 4)
            if session.state == .ending {
                Button("Close") { access.close() }
                    .frame(minHeight: OfficeTheme.minimumTarget)
            } else {
                if let startedAt = session.callStartedAt {
                    Text(startedAt, style: .timer)
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(OfficeTheme.secondaryText)
                        .fixedSize()
                        .accessibilityLabel(Text("Elapsed call time \(Text(startedAt, style: .timer))"))
                }
                Menu {
                    Toggle("Activity sounds", isOn: Binding(
                        get: { session.activitySoundsEnabled },
                        set: { session.setActivitySoundsEnabled($0) }
                    ))
                    .accessibilityIdentifier("work.liveVoice.activitySound")
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.headline)
                        .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
                        .background(OfficeTheme.surface, in: Circle())
                }
                .tint(OfficeTheme.primaryText)
                .accessibilityLabel("Call options")
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    var focusContent: some View {
        VStack(spacing: 20) {
            ViewThatFits(in: .horizontal) {
                voiceBubble(size: 176, outerRings: true)
                voiceBubble(size: 120, outerRings: true)
            }
            statusText
                .font(.largeTitle.weight(.semibold))
                .multilineTextAlignment(.center)
                .frame(maxWidth: 280)
            if let message = session.message {
                Text(message)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .multilineTextAlignment(.center)
            } else if session.state == .ending {
                Text("Accepted work can finish after you close this screen.")
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .multilineTextAlignment(.center)
            } else if microphoneAvailable && !waitingWhileMuted {
                Label(
                    session.isMicrophoneMuted ? "Microphone muted" : "Microphone on",
                    systemImage: session.isMicrophoneMuted ? "mic.slash" : "mic"
                )
                .font(.subheadline.weight(.medium))
                .foregroundStyle(OfficeTheme.secondaryText)
            }
        }
    }

    var statusText: some View {
        Text(Self.headline(for: session))
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("work.liveVoice.status")
    }

    var microphoneAvailable: Bool {
        session.state == .listening || session.state == .working || session.state == .speaking
    }

    var waitingWhileMuted: Bool { session.state == .listening && session.isMicrophoneMuted }

    var compactStatus: some View {
        HStack(spacing: 12) {
            voiceBubble(size: 38)
            statusText
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(OfficeTheme.accent)
        }
    }

    func addressReview(_ review: LiveVoiceAddressReview) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            compactStatus
            if let message = session.message {
                Text(message).foregroundStyle(OfficeTheme.secondaryText)
            }
            VStack(alignment: .leading, spacing: 14) {
                Image(systemName: "mappin.and.ellipse")
                    .font(.title3)
                    .foregroundStyle(OfficeTheme.accent)
                    .frame(width: 48, height: 48)
                    .background(OfficeTheme.accentWash, in: Circle())
                    .accessibilityHidden(true)
                Text("Is this the property?")
                    .font(.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                addressDetail(review.address)
                addressChoices
                    .padding(.top, 4)
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(OfficeTheme.surface, in: RoundedRectangle(cornerRadius: OfficeTheme.panelRadius))
            .overlay {
                RoundedRectangle(cornerRadius: OfficeTheme.panelRadius)
                    .strokeBorder(OfficeTheme.divider)
                    .allowsHitTesting(false)
            }
        }
    }

    func addressDetail(_ address: String) -> some View {
        let parts = address.split(separator: ",", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
        return VStack(alignment: .leading, spacing: 3) {
            Text(parts.first ?? address)
                .font(.system(.title2, design: .serif))
            if parts.count == 2 {
                Text(parts[1]).foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .textSelection(.enabled)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(address)
        .accessibilityIdentifier("work.liveVoice.address")
    }

    var addressChoices: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { addressButtons(singleLine: true) }
            VStack(spacing: 8) { addressButtons(singleLine: false) }
        }
        .disabled(!session.canChooseAddress)
    }

    @ViewBuilder func addressButtons(singleLine: Bool) -> some View {
        Button { session.chooseAddress(.confirm) } label: {
            Text("Confirm address")
                .fixedSize(horizontal: singleLine, vertical: false)
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(VoiceCallButtonStyle(fill: OfficeTheme.actionFill, ink: .white))
        .accessibilityIdentifier("work.liveVoice.confirmAddress")

        Button { session.chooseAddress(.correct) } label: {
            Text("Correct address")
                .fixedSize(horizontal: singleLine, vertical: false)
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(VoiceCallButtonStyle(fill: OfficeTheme.accentWash, ink: OfficeTheme.accent))
        .accessibilityIdentifier("work.liveVoice.correctAddress")
    }

    func voiceBubble(size: CGFloat, outerRings: Bool = false) -> some View {
        let isPlaying = session.isPlayingReply
        let animates = isPlaying && !reduceMotion
        let diameter = size + (outerRings ? 56 : 0)
        return TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !animates)) { timeline in
            let pulse = animates ? (1 + sin(timeline.date.timeIntervalSinceReferenceDate * 8)) / 2 : 0
            ZStack {
                if outerRings {
                    Circle().strokeBorder(OfficeTheme.accent.opacity(0.11)).frame(width: size + 56, height: size + 56)
                    Circle().strokeBorder(OfficeTheme.accent.opacity(0.19)).frame(width: size + 28, height: size + 28)
                }
                Image(systemName: waitingWhileMuted ? "mic.slash" : "waveform")
                    .font(.system(size: size * 0.37, weight: .medium))
                    .foregroundStyle(OfficeTheme.accent)
                    .frame(width: size, height: size)
                    .background(OfficeTheme.accent.opacity(isPlaying ? 0.15 : 0.10), in: Circle())
                    .overlay {
                        if outerRings || animates {
                            Circle()
                                .strokeBorder(OfficeTheme.accent.opacity(0.30 - 0.14 * pulse), lineWidth: 1.5)
                                .scaleEffect(1 + 0.10 * pulse)
                        }
                    }
                    .scaleEffect(1 + 0.025 * pulse)
            }
        }
        .frame(width: diameter, height: diameter)
        .accessibilityHidden(true)
    }

    var callDock: some View {
        VStack(spacing: 10) {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: 8))
                : AnyLayout(HStackLayout(spacing: 10))
            layout {
                Button {
                    session.setMicrophoneMuted(!session.isMicrophoneMuted)
                } label: {
                    Label(
                        session.isMicrophoneMuted ? "Unmute" : "Mute",
                        systemImage: session.isMicrophoneMuted ? "mic.slash" : "mic"
                    )
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(VoiceCallButtonStyle(
                    fill: session.isMicrophoneMuted ? OfficeTheme.accentWash : OfficeTheme.surface,
                    ink: OfficeTheme.primaryText, border: OfficeTheme.divider
                ))
                .accessibilityIdentifier("work.liveVoice.mute")
                .accessibilityValue(session.isMicrophoneMuted ? "Microphone muted" : "Microphone on")
                .disabled(!microphoneAvailable)
                outputControl
            }
            Button(role: .destructive) { session.end() } label: {
                Label("End call", systemImage: "phone.down.fill")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(VoiceCallButtonStyle(fill: VoiceCallButtonStyle.destructiveFill, ink: .white, height: 52))
            .accessibilityIdentifier("work.liveVoice.end")
        }
        .padding(.top, 10)
        .disabled(session.state == .ending)
    }

    var outputControl: some View {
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
                .frame(maxWidth: .infinity)
                .modifier(VoiceCallControlFace(
                    fill: OfficeTheme.surface, ink: OfficeTheme.primaryText, border: OfficeTheme.divider
                ))
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel("Audio output")
        .accessibilityValue(outputRouteLabel)
        .accessibilityIdentifier("work.liveVoice.outputRoute")
    }

    var outputRouteLabel: String {
        switch session.outputRoute {
        case .receiver: "iPhone"
        case .speaker: "Speaker"
        case .external: "Audio device"
        }
    }

    var outputRouteIcon: String {
        switch session.outputRoute {
        case .receiver: "iphone"
        case .speaker: "speaker.wave.2"
        case .external: "airpodspro"
        }
    }
}
