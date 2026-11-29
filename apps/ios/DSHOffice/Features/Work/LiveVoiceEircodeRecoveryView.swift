import SwiftUI

struct LiveVoiceEircodeRecoveryView: View {
    let session: LiveVoiceSession
    @State private var eircode = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Eircode recovery")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(OfficeTheme.accent)
            VStack(alignment: .leading, spacing: 14) {
                Image(systemName: "character.cursor.ibeam")
                    .font(.title3)
                    .foregroundStyle(OfficeTheme.accent)
                    .frame(width: 48, height: 48)
                    .background(OfficeTheme.accentWash, in: Circle())
                    .accessibilityHidden(true)
                Text("Let’s get the Eircode clearly")
                    .font(.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Text("Hold while you spell it, or enter all seven characters below. "
                     + "Speech-to-text follows your call privacy setting.")
                    .foregroundStyle(OfficeTheme.secondaryText)
                if let message = session.eircodeRecovery?.message {
                    Text(message).foregroundStyle(OfficeTheme.secondaryText)
                }
                captureControls
                typedEntry
                Button("Continue speaking") {
                    eircode = ""
                    session.declineEircodeRecovery()
                }
                .frame(maxWidth: .infinity)
                .disabled(!canDeclineRecovery)
                .accessibilityIdentifier("work.liveVoice.eircode.decline")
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

    @ViewBuilder private var captureControls: some View {
        if session.eircodeRecovery?.state == .declining {
            if session.eircodeRecovery?.message == nil {
                ProgressView("Returning to hands-free voice…")
            }
        } else if session.eircodeRecovery?.state == .unavailable {
            Text("Focused capture is unavailable. Type the Eircode or continue speaking.")
                .font(.subheadline)
                .foregroundStyle(OfficeTheme.secondaryText)
        } else {
            FocusedEircodeCaptureControl(session: session)
            Button(session.isFocusedCaptureActive ? "Finish spelling" : "Tap to start spelling") {
                session.toggleFocusedCapture()
            }
            .frame(maxWidth: .infinity)
            .buttonStyle(VoiceCallButtonStyle(
                fill: OfficeTheme.accentWash, ink: OfficeTheme.accent, border: OfficeTheme.divider
            ))
            .disabled(!session.isFocusedCaptureActive && !session.canBeginFocusedCapture)
            .accessibilityIdentifier("work.liveVoice.eircode.tapCapture")
        }
    }

    private var typedEntry: some View {
        Group {
            TextField("Eircode", text: $eircode)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .textContentType(.postalCode)
                .submitLabel(.done)
                .onSubmit { submit() }
                .accessibilityIdentifier("work.liveVoice.eircode.input")
            Button("Use typed Eircode") { submit() }
                .frame(maxWidth: .infinity)
                .buttonStyle(VoiceCallButtonStyle(fill: OfficeTheme.actionFill, ink: .white))
                .disabled(LiveVoiceSession.submittableEircode(eircode) == nil || !canSubmitTypedEircode)
                .accessibilityIdentifier("work.liveVoice.eircode.submit")
        }
    }

    private var canSubmitTypedEircode: Bool {
        guard let state = session.eircodeRecovery?.state else { return false }
        return state == .offered || state == .unavailable
    }

    private var canDeclineRecovery: Bool {
        guard let recovery = session.eircodeRecovery, !recovery.offerClosed else { return false }
        return recovery.state == .offered || recovery.state == .unavailable
    }

    private func submit() {
        session.submitEircode(eircode)
        if session.eircodeRecovery?.state == .submitted { eircode = "" }
    }
}

private struct FocusedEircodeCaptureControl: View {
    let session: LiveVoiceSession
    @State private var pressing = false

    var body: some View {
        Label(label, systemImage: session.isFocusedCaptureActive ? "mic.fill" : "mic")
            .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget)
            .modifier(VoiceCallControlFace(
                fill: session.isFocusedCaptureActive ? OfficeTheme.actionFill : OfficeTheme.surface,
                ink: session.isFocusedCaptureActive ? .white : OfficeTheme.primaryText,
                border: OfficeTheme.divider
            ))
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard !pressing else { return }
                        pressing = true
                        session.beginFocusedCapture()
                    }
                    .onEnded { _ in
                        guard pressing else { return }
                        pressing = false
                        session.endFocusedCapture()
                    }
            )
            .accessibilityElement()
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(session.isFocusedCaptureActive ? "Finish spelling Eircode" : "Hold to spell Eircode")
            .accessibilityHint("Press and hold while speaking. VoiceOver users can use the tap control below.")
            .accessibilityIdentifier("work.liveVoice.eircode.holdCapture")
            .allowsHitTesting(session.canBeginFocusedCapture || session.isFocusedCaptureActive)
            .opacity(session.canBeginFocusedCapture || session.isFocusedCaptureActive ? 1 : 0.5)
    }

    private var label: String {
        switch session.eircodeRecovery?.state {
        case .starting: "Preparing…"
        case .capturing: "Release when finished"
        default: "Hold to spell"
        }
    }
}
