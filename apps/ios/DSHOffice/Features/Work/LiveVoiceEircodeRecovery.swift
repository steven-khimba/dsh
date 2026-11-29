import Foundation

extension LiveVoiceSession {
    enum FocusedCaptureState: Equatable {
        case offered, starting, capturing, ending, submitted, unavailable, declining
    }

    struct EircodeRecovery: Equatable {
        let intakeID: String
        var state: FocusedCaptureState
        var focusUnavailable = false
        var offerClosed = false
        var message: String?
    }

    var canBeginFocusedCapture: Bool {
        guard let recovery = eircodeRecovery else { return false }
        return recovery.state == .offered && state == .listening && !isMicrophoneMuted
    }

    var isFocusedCaptureActive: Bool {
        guard let state = eircodeRecovery?.state else { return false }
        return state == .starting || state == .capturing
    }

    func beginFocusedCapture() {
        guard canBeginFocusedCapture, let id = attempt, var recovery = eircodeRecovery else { return }
        removeQueuedAudio()
        recovery.state = .starting
        recovery.message = nil
        eircodeRecovery = recovery
        send(LiveVoiceCommand(type: .focusCapture, intakeId: recovery.intakeID, action: .begin), id: id)
        scheduleFocusedCaptureTimeout(id: id, intakeID: recovery.intakeID)
    }

    func endFocusedCapture(cancel: Bool = false) {
        guard let id = attempt, var recovery = eircodeRecovery else { return }
        let action: LiveVoiceFocusCaptureAction
        switch recovery.state {
        case .starting:
            action = .cancel
        case .capturing:
            action = cancel ? .cancel : .end
        default:
            return
        }
        recovery.state = .ending
        // Finish after the last captured frames drain. Cancellation discards them.
        if action == .cancel { removeQueuedAudio() }
        eircodeRecovery = recovery
        send(LiveVoiceCommand(type: .focusCapture, intakeId: recovery.intakeID, action: action), id: id)
        scheduleFocusedCaptureTimeout(id: id, intakeID: recovery.intakeID)
    }

    func toggleFocusedCapture() {
        if isFocusedCaptureActive { endFocusedCapture() } else { beginFocusedCapture() }
    }

    func submitEircode(_ raw: String) {
        guard let id = attempt, var recovery = eircodeRecovery,
              [.offered, .unavailable].contains(recovery.state),
              let eircode = Self.submittableEircode(raw) else { return }
        recovery.state = .submitted
        recovery.message = nil
        eircodeRecovery = recovery
        removeQueuedAudio()
        send(LiveVoiceCommand(type: .eircodeSubmit, intakeId: recovery.intakeID, eircode: eircode), id: id)
    }

    func declineEircodeRecovery() {
        guard let id = attempt, var recovery = eircodeRecovery,
              recovery.state == .offered || recovery.state == .unavailable else { return }
        if recovery.state == .unavailable {
            recovery.state = .declining
            eircodeRecovery = recovery
        } else {
            eircodeRecovery = nil
        }
        send(LiveVoiceCommand(type: .eircodeRecoveryDecline, intakeId: recovery.intakeID), id: id)
    }

    func updateEircodeRecovery(_ event: LiveVoiceServerEvent) {
        guard isActive, state != .connecting, state != .ending, let intakeID = event.intakeId else { return }
        guard event.available == true else {
            if var recovery = eircodeRecovery, recovery.intakeID == intakeID {
                cancelFocusedCaptureTimeout()
                let focusIsUncertain = recovery.focusUnavailable
                    || [.starting, .capturing, .ending, .unavailable, .declining].contains(recovery.state)
                if focusIsUncertain {
                    recovery.offerClosed = true
                    recovery.state = .declining
                    recovery.message = nil
                    eircodeRecovery = recovery
                    if let id = attempt { scheduleFocusedCaptureTimeout(id: id, intakeID: intakeID) }
                } else {
                    eircodeRecovery = nil
                }
            }
            return
        }
        if eircodeRecovery?.intakeID != intakeID {
            cancelFocusedCaptureTimeout()
            eircodeRecovery = EircodeRecovery(intakeID: intakeID, state: .offered, message: event.message)
        } else if let message = event.message, var recovery = eircodeRecovery {
            recovery.offerClosed = false
            recovery.state = recovery.focusUnavailable ? .unavailable : .offered
            recovery.message = message
            eircodeRecovery = recovery
        }
    }

    func updateFocusedCapture(_ event: LiveVoiceServerEvent) {
        guard var recovery = eircodeRecovery, event.intakeId == recovery.intakeID,
              let serverState = event.focusCaptureState,
              serverState != .capturing || recovery.state == .starting else { return }
        cancelFocusedCaptureTimeout()
        switch serverState {
        case .capturing:
            recovery.state = .capturing
        case .idle:
            recovery.focusUnavailable = false
            if recovery.offerClosed || recovery.state == .declining {
                eircodeRecovery = nil
                return
            }
            if recovery.state != .submitted { recovery.state = .offered }
        case .unavailable:
            recovery.focusUnavailable = true
            if recovery.offerClosed {
                recovery.state = .declining
                recovery.message = "Hands-free voice could not be restored. End the call and try again."
            } else if recovery.state != .submitted {
                recovery.state = .unavailable
            }
        }
        eircodeRecovery = recovery
    }

    static func submittableEircode(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard value.utf8.count <= 32, value.rangeOfCharacter(from: .controlCharacters) == nil,
              value.range(of: #"^[A-Z0-9](?:[\s\p{Pd}]*[A-Z0-9]){6}$"#, options: .regularExpression) != nil
        else { return nil }
        let compact = value.replacingOccurrences(of: #"[\s\p{Pd}]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "O", with: "0")
        let format = #"^(?:[AC-FHKNPRTV-Y][0-9]{2}|D6W)[0-9AC-FHKNPRTV-Y]{4}$"#
        guard compact.range(of: format, options: .regularExpression) != nil else { return nil }
        return value
    }

    private func removeQueuedAudio() {
        frames.removeAll { if case .data = $0 { true } else { false } }
    }

    private func cancelFocusedCaptureTimeout() {
        focusedCaptureTimeout?.cancel()
        focusedCaptureTimeout = nil
    }

    private func scheduleFocusedCaptureTimeout(id: UUID, intakeID: String) {
        cancelFocusedCaptureTimeout()
        focusedCaptureTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, self.attempt == id, var recovery = self.eircodeRecovery,
                  recovery.intakeID == intakeID,
                  [.starting, .ending, .declining].contains(recovery.state) else { return }
            recovery.state = recovery.offerClosed ? .declining : .unavailable
            recovery.focusUnavailable = true
            if recovery.offerClosed {
                recovery.message = "Hands-free voice could not be restored. End the call and try again."
            }
            self.eircodeRecovery = recovery
            self.focusedCaptureTimeout = nil
        }
    }
}
