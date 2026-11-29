import Foundation

extension LiveVoiceSession {
    func dismiss() {
        guard !isActive else { return }
        suspend()
    }

    func selectOutputRoute(_ route: LiveVoiceOutputRoute) {
        guard route != .external else { return }
        do {
            try audio.setOutputRoute(route)
            outputRoute = audio.outputRoute
        } catch {
            message = "The audio route could not be changed."
        }
    }

    func setMicrophoneMuted(_ muted: Bool) {
        guard isActive, state != .ending, muted != isMicrophoneMuted else { return }
        isMicrophoneMuted = muted
        audio.setMicrophoneMuted(muted)
        if muted {
            frames.removeAll { frame in
                if case .data = frame { return true }
                return false
            }
            endFocusedCapture(cancel: true)
        }
        if supportsMicrophoneStatus, let id = attempt {
            send(LiveVoiceCommand(type: .microphoneStatus, muted: muted), id: id)
        }
    }

    func beginGreetingLatency(_ origin: LiveVoiceGreetingLatencyOrigin) {
        audio.beginGreetingLatency(origin)
    }

    func cancelGreetingLatency() {
        audio.cancelGreetingLatency()
    }
}
