import AVFAudio
import Foundation
import OSLog

struct LiveVoicePlaybackEvidence {
    struct Queued: Equatable {
        let generation: Int
        let frames: Int
    }

    struct Rendered: Equatable {
        let generation: Int
        let delayMilliseconds: Int
    }

    private(set) var generation = 0
    private(set) var hasRendered = false
    private var firstQueuedUptime: TimeInterval?

    mutating func reset() {
        generation &+= 1
        hasRendered = false
        firstQueuedUptime = nil
    }

    mutating func queued(frames: Int, at uptime: TimeInterval) -> Queued? {
        guard firstQueuedUptime == nil else { return nil }
        firstQueuedUptime = uptime
        return .init(generation: generation, frames: frames)
    }

    mutating func rendered(at uptime: TimeInterval) -> Rendered? {
        guard !hasRendered, let firstQueuedUptime else { return nil }
        hasRendered = true
        let elapsed = max(0, uptime - firstQueuedUptime)
        return .init(generation: generation, delayMilliseconds: Int((elapsed * 1_000).rounded()))
    }
}

struct LiveVoiceGreetingLatencyEvidence {
    enum Outcome: String, Equatable {
        case rendered, cancelled

        var evidenceLabel: String {
            switch self {
            case .rendered: "audio_player_data_played_back"
            case .cancelled: "not_rendered"
            }
        }
    }

    struct Measurement: Equatable {
        let outcome: Outcome
        let milliseconds: Int
    }

    private let startedAt: TimeInterval
    private(set) var isFinished = false

    init(startedAt: TimeInterval) {
        self.startedAt = startedAt
    }

    mutating func finish(_ outcome: Outcome, at uptime: TimeInterval) -> Measurement? {
        guard !isFinished else { return nil }
        isFinished = true
        let elapsed = max(0, uptime - startedAt)
        return .init(outcome: outcome, milliseconds: Int((elapsed * 1_000).rounded()))
    }
}

enum LiveVoiceGreetingLatencyOrigin: String, Equatable {
    case presentation, explicitCall, retry, consentAcceptance
}

@MainActor
final class LiveVoiceGreetingLatencyTrace {
    private static let signposter = OSSignposter(
        subsystem: "ai.khimba.reagent", category: "LiveVoicePerformance"
    )
    private static let logger = Logger(subsystem: "ai.khimba.reagent", category: "LiveVoicePerformance")

    private var evidence: LiveVoiceGreetingLatencyEvidence
    private let interval: OSSignpostIntervalState
    private let origin: LiveVoiceGreetingLatencyOrigin

    init(origin: LiveVoiceGreetingLatencyOrigin, startedAt: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        self.origin = origin
        evidence = LiveVoiceGreetingLatencyEvidence(startedAt: startedAt)
        let identifier = Self.signposter.makeSignpostID()
        interval = Self.signposter.beginInterval(
            "VoiceGreetingLatency", id: identifier, "origin=\(origin.rawValue, privacy: .public)"
        )
    }

    @discardableResult
    func finish(
        _ outcome: LiveVoiceGreetingLatencyEvidence.Outcome,
        route: LiveVoiceOutputRoute,
        at uptime: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> LiveVoiceGreetingLatencyEvidence.Measurement? {
        guard let measurement = evidence.finish(outcome, at: uptime) else { return nil }
        let originLabel = origin.rawValue
        let routeLabel = LiveVoiceAudioDiagnostics.label(route)
        let outcomeLabel = measurement.outcome.rawValue
        let evidenceLabel = measurement.outcome.evidenceLabel
        Self.signposter.endInterval(
            "VoiceGreetingLatency", interval,
            "outcome=\(outcomeLabel, privacy: .public) route=\(routeLabel, privacy: .public)"
        )
        Self.logger.notice(
            """
            event=voice_greeting_latency origin=\(originLabel, privacy: .public) \
            outcome=\(measurement.outcome.rawValue, privacy: .public) \
            latency_ms=\(measurement.milliseconds, privacy: .public) \
            route=\(routeLabel, privacy: .public) \
            evidence=\(evidenceLabel, privacy: .public)
            """
        )
        return measurement
    }
}

enum LiveVoiceAudioDiagnostics {
    private static let logger = Logger(subsystem: "ai.khimba.reagent", category: "LiveVoiceAudio")

    @MainActor
    static func beginGreetingLatency(_ origin: LiveVoiceGreetingLatencyOrigin) -> LiveVoiceGreetingLatencyTrace {
        LiveVoiceGreetingLatencyTrace(origin: origin)
    }

    static func rendered(_ evidence: LiveVoicePlaybackEvidence.Rendered, pending: Int, route: LiveVoiceOutputRoute) {
        logger.notice(
            """
            event=first_audio_rendered generation=\(evidence.generation, privacy: .public)
            confirmation_delay_ms=\(evidence.delayMilliseconds, privacy: .public) \
            pending_buffers=\(pending, privacy: .public) route=\(label(route), privacy: .public)
            """
        )
    }

    static func captureGap() {
        logger.notice("event=capture_gap")
    }

    static func queued(_ evidence: LiveVoicePlaybackEvidence.Queued, pending: Int, route: LiveVoiceOutputRoute) {
        logger.notice(
            """
            event=first_audio_queued generation=\(evidence.generation, privacy: .public) \
            frames=\(evidence.frames, privacy: .public)
            pending_buffers=\(pending, privacy: .public) route=\(label(route), privacy: .public)
            """
        )
    }

    static func interruption(
        reason: String, evidence: LiveVoicePlaybackEvidence, pending: Int, route: LiveVoiceOutputRoute
    ) {
        logger.notice(
            """
            event=audio_stopped reason=\(reason, privacy: .public) generation=\(evidence.generation, privacy: .public)
            rendered=\(evidence.hasRendered, privacy: .public) \
            pending_buffers=\(pending, privacy: .public) route=\(label(route), privacy: .public)
            """
        )
    }

    static func restarted(generation: Int, replayBuffers: Int, route: LiveVoiceOutputRoute) {
        logger.notice(
            """
            event=audio_engine_restarted generation=\(generation, privacy: .public)
            replay_buffers=\(replayBuffers, privacy: .public) route=\(label(route), privacy: .public)
            """
        )
    }

    static func route(_ route: LiveVoiceOutputRoute, generation: Int, pending: Int) {
        logger.notice(
            """
            event=audio_route generation=\(generation, privacy: .public) route=\(label(route), privacy: .public)
            pending_buffers=\(pending, privacy: .public)
            """
        )
    }

    static func label(_ route: LiveVoiceOutputRoute) -> String {
        switch route {
        case .receiver: "receiver"
        case .speaker: "speaker"
        case .external: "external"
        }
    }
}

enum VoiceRingback {
    static let waveform: Data = makeWaveform()

    private static func makeWaveform() -> Data {
        let sampleRate = UInt32(VoicePCM.sampleRate)
        let burstFrames = Int(sampleRate) * 2 / 5
        let gapFrames = Int(sampleRate) / 5
        let restFrames = Int(sampleRate) * 9 / 5
        let sampleCount = 2 * burstFrames + gapFrames + restFrames
        let payloadBytes = UInt32(sampleCount * VoicePCM.bytesPerFrame)
        var waveform = Data("RIFF".utf8)
        append(36 + payloadBytes, to: &waveform)
        waveform.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16), to: &waveform)
        append(UInt16(1), to: &waveform)
        append(UInt16(1), to: &waveform)
        append(sampleRate, to: &waveform)
        append(sampleRate * UInt32(VoicePCM.bytesPerFrame), to: &waveform)
        append(UInt16(VoicePCM.bytesPerFrame), to: &waveform)
        append(UInt16(16), to: &waveform)
        waveform.append(contentsOf: "data".utf8)
        append(payloadBytes, to: &waveform)

        var burst = Data(capacity: burstFrames * VoicePCM.bytesPerFrame)
        let fadeFrames = Double(sampleRate) * 0.015
        for index in 0..<burstFrames {
            let time = Double(index) / Double(sampleRate)
            let envelope = min(1, Double(index) / fadeFrames, Double(burstFrames - 1 - index) / fadeFrames)
            let tone = (sin(2 * .pi * 420 * time) + sin(2 * .pi * 480 * time)) * 0.5
            append(Int16(tone * envelope * 3_000), to: &burst)
        }
        waveform.append(burst)
        waveform.append(Data(count: gapFrames * VoicePCM.bytesPerFrame))
        waveform.append(burst)
        waveform.append(Data(count: restFrames * VoicePCM.bytesPerFrame))
        return waveform
    }

    private static func append<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        var bytes = value.littleEndian
        withUnsafeBytes(of: &bytes) { data.append(contentsOf: $0) }
    }
}

enum VoicePCM {
    static let sampleRate: Double = 24_000
    static let bytesPerFrame = MemoryLayout<Int16>.size
    static let playbackLimit = 120 * Int(sampleRate)

    static func milliseconds(_ frames: Int) -> Int {
        min(frames, playbackLimit) * 1_000 / Int(sampleRate)
    }

    static func playbackBuffer(_ pcm: Data, frames: Int, format: AVAudioFormat) -> AVAudioPCMBuffer? {
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
              let channel = buffer.floatChannelData?[0] else { return nil }
        buffer.frameLength = AVAudioFrameCount(frames)
        pcm.withUnsafeBytes { raw in
            for index in 0..<frames {
                let sample = raw.loadUnaligned(fromByteOffset: index * bytesPerFrame, as: Int16.self)
                channel[index] = Float(Int16(littleEndian: sample)) / 32_768
            }
        }
        return buffer
    }
}
