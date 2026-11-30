import AVFAudio
import Foundation
import OSLog
import Synchronization

struct LiveVoicePlaybackPosition: Sendable {
    var playedMilliseconds = 0
    var segment: String?
}

enum LiveVoiceOutputRoute: Equatable, Sendable {
    case receiver, speaker, external
}

@MainActor
final class LiveVoiceAudio {
    private static let logger = Logger(subsystem: "ai.khimba.reagent", category: "LiveVoiceAudio")

    private enum AudioError: Error {
        case unavailable
    }

    private enum Interruption: String {
        case captureEnded, playbackUnavailable, mediaServicesLost, mediaServicesReset, sessionInterrupted
        case engineRestartFailed
    }

    private struct PlaybackBuffer {
        let audio: AVAudioPCMBuffer
        let endFrame: Int
        let segment: String?
        let segmentOffset: Int

        var frameCount: Int { Int(audio.frameLength) }
    }

    private let session = AVAudioSession.sharedInstance()
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var ringbackPlayer: AVAudioPlayer?
    private var activityPlayer: AVAudioPlayer?
    private var activityFadeTask: Task<Void, Never>?
    private var playbackFormat: AVAudioFormat?
    private var input: AVAudioInputNode?
    private var microphoneMuted = false
    private var captureTask: Task<Void, Never>?
    private var captureStream: AsyncStream<Data>.Continuation?
    private var observers: [any NSObjectProtocol] = []
    private var onInvalidated: (@MainActor () -> Void)?
    private var onPlaybackDrained: (@MainActor () -> Void)?
    private var onOutputRouteChanged: (@MainActor (LiveVoiceOutputRoute) -> Void)?
    private var ownsSession = false
    private var audioGeneration = UUID()
    private var playbackGeneration = UUID()
    private var pending: [PlaybackBuffer] = []
    private var pendingFrames = 0
    private var endFrame = 0
    private var segment: String?
    private var segmentOffset = 0
    private var playbackEvidence = LiveVoicePlaybackEvidence()
    private var greetingLatency: LiveVoiceGreetingLatencyTrace?
    private var reportedRoute: LiveVoiceOutputRoute?

    var isPlaying: Bool { !pending.isEmpty }
    var outputRoute: LiveVoiceOutputRoute { Self.outputRoute(for: session.currentRoute) }

    isolated deinit {
        stop()
    }

    func requestMicrophonePermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    func setMicrophoneMuted(_ muted: Bool) {
        microphoneMuted = muted
        input?.isVoiceProcessingInputMuted = muted
    }

    func beginGreetingLatency(_ origin: LiveVoiceGreetingLatencyOrigin) {
        greetingLatency?.finish(.cancelled, route: outputRoute)
        greetingLatency = LiveVoiceAudioDiagnostics.beginGreetingLatency(origin)
    }

    func cancelGreetingLatency() {
        greetingLatency?.finish(.cancelled, route: outputRoute)
        greetingLatency = nil
    }

    func startRingback(onInvalidated: @escaping @MainActor () -> Void) throws {
        guard ringbackPlayer == nil else { return }
        do {
            try activateSession()
            let ringback = try AVAudioPlayer(data: VoiceRingback.waveform)
            ringback.numberOfLoops = -1
            guard ringback.play() else { throw AudioError.unavailable }
            ringbackPlayer = ringback
            self.onInvalidated = onInvalidated
            observeAudioSession()
            Self.logger.notice(
                "Ringback started route=\(LiveVoiceAudioDiagnostics.label(self.outputRoute), privacy: .public)"
            )
        } catch {
            Self.logger.error("Ringback failed with audio error \((error as NSError).code, privacy: .public)")
            stop()
            throw error
        }
    }

    func stopRingback() {
        // Keep the active route for the handoff from ringing to the agent's reply.
        if ringbackPlayer != nil {
            Self.logger.notice(
                "Ringback stopped route=\(LiveVoiceAudioDiagnostics.label(self.outputRoute), privacy: .public)"
            )
        }
        ringbackPlayer?.stop()
        ringbackPlayer = nil
    }

    func start(
        onInput: @escaping @MainActor (Data) -> Void,
        onPlaybackDrained: @escaping @MainActor () -> Void,
        onInvalidated: @escaping @MainActor () -> Void
    ) throws {
        resetAudio(keepingRingback: true)
        do {
            guard AVAudioApplication.shared.recordPermission == .granted else { throw AudioError.unavailable }
            try activateSession()
            let engine = AVAudioEngine()
            self.engine = engine
            let capture = try configure(engine)
            engine.prepare()
            try engine.start()
            self.onInvalidated = onInvalidated
            self.onPlaybackDrained = onPlaybackDrained
            consumeCapture(capture, onInput: onInput)
            observeEngineConfiguration(engine)
            observeAudioSession()
        } catch {
            Self.logger.error("Duplex audio failed with audio error \((error as NSError).code, privacy: .public)")
            stop()
            throw error
        }
    }

    private func activateSession() throws {
        guard !ownsSession else { return }
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
        try session.setActive(true)
        ownsSession = true
        if outputRoute == .receiver { try session.overrideOutputAudioPort(.speaker) }
        notifyOutputRoute()
    }

    private func configure(_ engine: AVAudioEngine) throws -> AsyncStream<Data> {
        guard session.isInputAvailable,
              let playbackFormat = AVAudioFormat(standardFormatWithSampleRate: VoicePCM.sampleRate, channels: 1) else {
            throw AudioError.unavailable
        }
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(true)
        input.isVoiceProcessingInputMuted = microphoneMuted
        let hardwareFormat = input.outputFormat(forBus: 0)
        let outputFormat = engine.outputNode.inputFormat(forBus: 0)
        guard hardwareFormat.sampleRate > 0, hardwareFormat.channelCount > 0,
              outputFormat.sampleRate > 0, outputFormat.channelCount > 0,
              let conversion = VoiceCapture(input: hardwareFormat) else {
            throw AudioError.unavailable
        }
        let player = AVAudioPlayerNode()
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: playbackFormat)
        self.player = player
        self.playbackFormat = playbackFormat
        let stream = AsyncStream<Data>.makeStream(bufferingPolicy: .bufferingOldest(8))
        captureStream = stream.continuation
        let tap: @Sendable (AVAudioPCMBuffer, AVAudioTime) -> Void = { buffer, _ in
            conversion.capture(buffer, into: stream.continuation)
        }
        let tapFrames = AVAudioFrameCount(hardwareFormat.sampleRate / 10)
        input.installTap(onBus: 0, bufferSize: tapFrames, format: nil, block: tap)
        self.input = input
        return stream.stream
    }

    private func consumeCapture(_ capture: AsyncStream<Data>, onInput: @escaping @MainActor (Data) -> Void) {
        let generation = audioGeneration
        captureTask = Task { @MainActor [weak self] in
            for await data in capture {
                guard !Task.isCancelled else { return }
                onInput(data)
            }
            guard !Task.isCancelled else { return }
            self?.invalidate(generation, reason: .captureEnded)
        }
    }

    func beginPlaybackSegment(_ segment: String?) {
        self.segment = segment
        segmentOffset = 0
    }

    func enqueuePlayback(_ pcm: Data) {
        guard let player, let playbackFormat, !pcm.isEmpty, pcm.count.isMultiple(of: VoicePCM.bytesPerFrame) else {
            return
        }
        let frames = pcm.count / VoicePCM.bytesPerFrame
        guard frames <= VoicePCM.playbackLimit - pendingFrames, pending.count < 512,
              let buffer = VoicePCM.playbackBuffer(pcm, frames: frames, format: playbackFormat) else {
            invalidate(audioGeneration, reason: .playbackUnavailable)
            return
        }
        schedulePlayback(buffer, using: player, segment: segment, offset: segmentOffset)
        segmentOffset += frames
        if !player.isPlaying { player.play() }
    }

    @discardableResult
    func clearPlayback() -> LiveVoicePlaybackPosition {
        let position = playbackPosition()
        resetPlaybackQueue()
        beginPlaybackSegment(nil)
        return position
    }

    func stop() {
        cancelGreetingLatency()
        resetAudio()
        microphoneMuted = false
        if ownsSession {
            ownsSession = false
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func resetAudio(keepingRingback: Bool = false) {
        if !keepingRingback { stopRingback() }
        stopActivitySound()
        onInvalidated = nil
        onPlaybackDrained = nil
        audioGeneration = UUID()
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        captureTask?.cancel()
        captureTask = nil
        captureStream?.finish()
        captureStream = nil
        resetPlaybackQueue()
        beginPlaybackSegment(nil)
        input?.removeTap(onBus: 0)
        input = nil
        engine?.stop()
        engine = nil
        player = nil
        playbackFormat = nil
    }

    private func invalidate(_ generation: UUID, reason: Interruption) {
        guard generation == audioGeneration, let onInvalidated else { return }
        LiveVoiceAudioDiagnostics.interruption(
            reason: reason.rawValue, evidence: playbackEvidence, pending: pending.count, route: outputRoute
        )
        stop()
        onInvalidated()
    }

    private func observeAudioSession() {
        observe(AVAudioSession.mediaServicesWereLostNotification, reason: .mediaServicesLost)
        observe(AVAudioSession.mediaServicesWereResetNotification, reason: .mediaServicesReset)
        observe(AVAudioSession.interruptionNotification, reason: .sessionInterrupted) { notification in
            let reason = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            return reason == AVAudioSession.InterruptionType.began.rawValue
        }
        let routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: session, queue: nil
        ) { [weak self] _ in
            Task { @MainActor in self?.notifyOutputRoute() }
        }
        observers.append(routeObserver)
        // Route changes are expected when a Bluetooth device becomes available or
        // the call hands over from ringback to duplex audio. AVAudioEngine reports
        // any configuration work separately, where we can recover the engine
        // without tearing down the WebSocket and the entire call.
    }

    private func observeEngineConfiguration(_ engine: AVAudioEngine) {
        let generation = audioGeneration
        let observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            Task { @MainActor in self?.recoverEngine(generation: generation) }
        }
        observers.append(observer)
    }

    private func recoverEngine(generation: UUID) {
        guard generation == audioGeneration, let engine else { return }
        if engine.isRunning { return }
        // A stopped engine may discard buffers it has not finished playing.
        let unplayed = pending
        resetPlaybackQueue()
        do {
            engine.prepare()
            try engine.start()
            input?.isVoiceProcessingInputMuted = microphoneMuted
            if let player, !unplayed.isEmpty {
                LiveVoiceAudioDiagnostics.restarted(
                    generation: playbackEvidence.generation, replayBuffers: unplayed.count, route: outputRoute
                )
                for buffer in unplayed {
                    schedulePlayback(buffer.audio, using: player, segment: buffer.segment, offset: buffer.segmentOffset)
                }
                player.play()
            }
        } catch {
            Self.logger.error("Audio restart failed with audio error \((error as NSError).code, privacy: .public)")
            invalidate(generation, reason: .engineRestartFailed)
        }
    }

    private func observe(
        _ name: Notification.Name,
        reason: Interruption,
        when matches: @escaping @Sendable (Notification) -> Bool = { _ in true }
    ) {
        let generation = audioGeneration
        let observer = NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) {
            [weak self] notification in
            guard matches(notification) else { return }
            Task { @MainActor in self?.invalidate(generation, reason: reason) }
        }
        observers.append(observer)
    }

}

extension LiveVoiceAudio {
    private func completedPlayback(through completedFrame: Int, generation: UUID) {
        guard generation == playbackGeneration, engine?.isRunning == true else { return }
        if let evidence = playbackEvidence.rendered(at: ProcessInfo.processInfo.systemUptime) {
            LiveVoiceAudioDiagnostics.rendered(evidence, pending: pending.count, route: outputRoute)
            // This playback callback is a repeatable render proxy. Route, volume, and the physical environment
            // still determine whether a person actually hears the greeting.
            greetingLatency?.finish(.rendered, route: outputRoute)
            greetingLatency = nil
        }
        while let buffer = pending.first, buffer.endFrame <= completedFrame {
            pendingFrames -= buffer.frameCount
            pending.removeFirst()
        }
        if pending.isEmpty {
            resetPlaybackQueue()
            onPlaybackDrained?()
        }
    }

    private func resetPlaybackQueue() {
        playbackGeneration = UUID()
        playbackEvidence.reset()
        pending.removeAll(keepingCapacity: true)
        pendingFrames = 0
        endFrame = 0
        player?.stop()
    }

    private func renderedFrame(_ player: AVAudioPlayerNode) -> Int {
        guard let nodeTime = player.lastRenderTime,
              let playerTime = player.playerTime(forNodeTime: nodeTime),
              playerTime.isSampleTimeValid, playerTime.sampleRate > 0 else { return 0 }
        let scaledFrame = Double(playerTime.sampleTime) * VoicePCM.sampleRate / playerTime.sampleRate
        return max(0, Int(scaledFrame))
    }

    private func playbackPosition() -> LiveVoicePlaybackPosition {
        guard let player, let lastBuffer = pending.last else {
            return .init(playedMilliseconds: VoicePCM.milliseconds(segmentOffset), segment: segment)
        }
        let latencyFrames = Int(player.outputPresentationLatency * VoicePCM.sampleRate)
        let audibleFrame = max(0, renderedFrame(player) - latencyFrames)
        let buffer = pending.first { $0.endFrame > audibleFrame } ?? lastBuffer
        let withinBuffer = min(buffer.frameCount, max(0, audibleFrame - (buffer.endFrame - buffer.frameCount)))
        let playedMilliseconds = VoicePCM.milliseconds(buffer.segmentOffset + withinBuffer)
        return .init(playedMilliseconds: playedMilliseconds, segment: buffer.segment)
    }

    private func schedulePlayback(
        _ buffer: AVAudioPCMBuffer, using player: AVAudioPlayerNode, segment: String?, offset: Int
    ) {
        let frames = Int(buffer.frameLength)
        let startFrame = max(endFrame, renderedFrame(player))
        endFrame = startFrame + frames
        pending.append(.init(audio: buffer, endFrame: endFrame, segment: segment, segmentOffset: offset))
        pendingFrames += frames
        if let evidence = playbackEvidence.queued(frames: frames, at: ProcessInfo.processInfo.systemUptime) {
            LiveVoiceAudioDiagnostics.queued(evidence, pending: pending.count, route: outputRoute)
        }
        let generation = playbackGeneration
        let completedFrame = endFrame
        let completion: @Sendable (AVAudioPlayerNodeCompletionCallbackType) -> Void = { [weak self] _ in
            Task { @MainActor in self?.completedPlayback(through: completedFrame, generation: generation) }
        }
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack, completionHandler: completion)
    }

    func setOutputRoute(_ route: LiveVoiceOutputRoute) throws {
        switch route {
        case .receiver:
            if let receiver = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                try session.setPreferredInput(receiver)
            }
            try session.overrideOutputAudioPort(.none)
        case .speaker:
            try session.setPreferredInput(nil)
            try session.overrideOutputAudioPort(.speaker)
        case .external:
            return
        }
        notifyOutputRoute()
    }

    func setOutputRouteChangeHandler(_ handler: (@MainActor (LiveVoiceOutputRoute) -> Void)?) {
        onOutputRouteChanged = handler
        handler?(outputRoute)
    }

    func startActivitySound() {
        activityFadeTask?.cancel()
        if let activityPlayer {
            activityPlayer.setVolume(0.18, fadeDuration: 0.08)
            return
        }
        guard let player = try? AVAudioPlayer(data: VoiceActivitySound.waveform) else { return }
        player.numberOfLoops = -1
        player.volume = 0
        player.prepareToPlay()
        guard player.play() else { return }
        player.setVolume(0.18, fadeDuration: 0.08)
        activityPlayer = player
    }

    func stopActivitySound() {
        guard let player = activityPlayer else { return }
        activityFadeTask?.cancel()
        player.setVolume(0, fadeDuration: 0.075)
        activityFadeTask = Task { [weak self, weak player] in
            try? await Task.sleep(for: .milliseconds(90))
            guard !Task.isCancelled, let self, self.activityPlayer === player else { return }
            player?.stop()
            self.activityPlayer = nil
        }
    }

    private func notifyOutputRoute() {
        let route = outputRoute
        if route != reportedRoute {
            reportedRoute = route
            LiveVoiceAudioDiagnostics.route(route, generation: playbackEvidence.generation, pending: pending.count)
        }
        onOutputRouteChanged?(route)
    }

    private static func outputRoute(for route: AVAudioSessionRouteDescription) -> LiveVoiceOutputRoute {
        guard let output = route.outputs.first else { return .receiver }
        switch output.portType {
        case .builtInSpeaker: return .speaker
        case .builtInReceiver: return .receiver
        default: return .external
        }
    }
}

final class VoiceCapture: Sendable {
    // The converter reads this buffer synchronously while the tap still owns it.
    private struct TapBuffer: @unchecked Sendable {
        let buffer: AVAudioPCMBuffer
        var offset: AVAudioFrameCount = 0

        mutating func read(maxFrames: AVAudioFrameCount) -> AVAudioPCMBuffer? {
            let count = min(maxFrames, buffer.frameLength - offset)
            guard count > 0 else { return nil }
            defer { offset += count }
            if count == buffer.frameLength { return buffer }
            guard let output = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: count) else { return nil }
            output.frameLength = count
            let bytesPerFrame = Int(buffer.format.streamDescription.pointee.mBytesPerFrame)
            let sourceOffset = Int(offset) * bytesPerFrame
            let byteCount = Int(count) * bytesPerFrame
            let source = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
            let destination = UnsafeMutableAudioBufferListPointer(output.mutableAudioBufferList)
            for (inputChannel, outputChannel) in zip(source, destination) {
                guard let inputData = inputChannel.mData, let outputData = outputChannel.mData else { return nil }
                outputData.copyMemory(from: inputData.advanced(by: sourceOffset), byteCount: byteCount)
            }
            return output
        }
    }

    private let converter: Mutex<AVAudioConverter>

    init?(input: AVAudioFormat) {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: VoicePCM.sampleRate,
            channels: 1,
            interleaved: true
        ), let converter = AVAudioConverter(from: input, to: format) else { return nil }
        self.converter = Mutex(converter)
    }

    func capture(_ input: AVAudioPCMBuffer, into stream: AsyncStream<Data>.Continuation) {
        guard input.frameLength > 0 else { return }
        let data: Data? = converter.withLock { converter in
            if input.format != converter.inputFormat {
                guard let replacement = AVAudioConverter(from: input.format, to: converter.outputFormat) else {
                    return nil
                }
                converter = replacement
            }
            return convert(input, using: converter)
        }
        guard let data else {
            stream.finish()
            return
        }
        guard !data.isEmpty else { return }
        if case .dropped = stream.yield(data) { stream.finish() }
    }

    private func convert(_ input: AVAudioPCMBuffer, using converter: AVAudioConverter) -> Data? {
        guard input.format == converter.inputFormat else { return nil }
        let frames = ceil(Double(input.frameLength) / input.format.sampleRate * VoicePCM.sampleRate)
        // Leave room for resampling delay when a route provides input in uneven batches.
        guard frames <= 24_000 else { return nil }
        let capacity = AVAudioFrameCount(frames) + 256
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else {
            return nil
        }
        let remaining = Mutex(TapBuffer(buffer: input))
        var error: NSError?
        let result = converter.convert(to: output, error: &error) { packets, status in
            let buffer = remaining.withLock { $0.read(maxFrames: packets) }
            status.pointee = buffer == nil ? .noDataNow : .haveData
            return buffer
        }
        guard result != .error, let samples = output.int16ChannelData?[0] else { return nil }
        // All supported iOS targets store Int16 in little-endian order.
        return Data(bytes: samples, count: Int(output.frameLength) * VoicePCM.bytesPerFrame)
    }
}
