import Foundation

extension LiveVoiceSession {
    enum FocusedCaptureState: Equatable {
        case offered, starting, capturing, ending, submitted, unavailable, declining
    }

    struct EircodeRecovery: Equatable {
        let intakeID: String
        var state: FocusedCaptureState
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
        eircodeRecovery = recovery
        send(LiveVoiceCommand(type: .focusCapture, intakeId: recovery.intakeID, action: .begin), id: id)
        scheduleFocusedCaptureTimeout(id: id, intakeID: recovery.intakeID)
    }

    func endFocusedCapture() {
        guard let id = attempt, var recovery = eircodeRecovery else { return }
        let action: LiveVoiceFocusCaptureAction
        switch recovery.state {
        case .starting:
            action = .cancel
        case .capturing:
            action = .end
        default:
            return
        }
        recovery.state = .ending
        removeQueuedAudio()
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
        eircodeRecovery = recovery
        removeQueuedAudio()
        send(LiveVoiceCommand(type: .eircodeSubmit, intakeId: recovery.intakeID, eircode: eircode), id: id)
    }

    func declineEircodeRecovery() {
        guard let id = attempt, var recovery = eircodeRecovery else { return }
        if recovery.state != .offered {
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
            if eircodeRecovery?.intakeID == intakeID {
                cancelFocusedCaptureTimeout()
                eircodeRecovery = nil
            }
            return
        }
        if eircodeRecovery?.intakeID != intakeID {
            cancelFocusedCaptureTimeout()
            eircodeRecovery = EircodeRecovery(intakeID: intakeID, state: .offered)
        }
    }

    func updateFocusedCapture(_ event: LiveVoiceServerEvent) {
        guard var recovery = eircodeRecovery, event.intakeId == recovery.intakeID,
              let serverState = event.focusCaptureState else { return }
        cancelFocusedCaptureTimeout()
        switch serverState {
        case .capturing:
            guard recovery.state == .starting else { return }
            recovery.state = .capturing
        case .idle:
            if recovery.state == .declining {
                eircodeRecovery = nil
                return
            }
            recovery.state = .offered
        case .unavailable:
            recovery.state = .unavailable
        }
        eircodeRecovery = recovery
    }

    private static func submittableEircode(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !value.isEmpty, value.utf8.count <= 16,
              value.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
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
                  recovery.state == .starting || recovery.state == .ending else { return }
            recovery.state = .unavailable
            self.eircodeRecovery = recovery
            self.focusedCaptureTimeout = nil
        }
    }
}
