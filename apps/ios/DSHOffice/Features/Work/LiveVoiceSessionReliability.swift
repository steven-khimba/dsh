import Foundation

extension LiveVoiceSession {
    func reportPlaybackRendered(segment: String?, delay: Int, route: LiveVoicePlaybackRoute, id: UUID) {
        guard attempt == id, supportsPlaybackEvidence, let segment, UUID(uuidString: segment) != nil else { return }
        send(LiveVoiceCommand(
            type: .playbackRendered, playbackSegment: segment, renderDelayMs: min(max(0, delay), 10_000), route: route
        ), id: id)
    }

    func beginProviderSpeechCandidate(_ id: UUID) {
        guard attempt == id, [.listening, .working, .speaking].contains(state),
              !providerSpeechCandidate, !providerSpeechActive else { return }
        providerSpeechCandidate = true
        audio.setPlaybackDucked(true)
        audio.stopActivitySound()
    }

    func rejectProviderSpeechCandidate(_ id: UUID) {
        guard attempt == id, providerSpeechCandidate, !providerSpeechActive else { return }
        providerSpeechCandidate = false
        audio.setPlaybackDucked(false)
        updateActivitySound()
    }
}
