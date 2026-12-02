import Foundation

@MainActor
final class LiveVoiceOutboundWriter {
    private let limit = 16
    private var frames: [URLSessionWebSocketTask.Message] = []
    private var task: Task<Void, Never>?

    func enqueue(
        _ frame: URLSessionWebSocketTask.Message, gap: URLSessionWebSocketTask.Message?,
        socket: any LiveVoiceSocket, onFailure: @escaping @MainActor () -> Void
    ) -> Bool {
        if frames.count >= limit {
            let audioCount = frames.reduce(into: 0) { count, queued in
                if case .data = queued { count += 1 }
            }
            guard audioCount > 0 else { return false }
            removeAudio()
            if case .data = frame {
                if let gap { frames.append(gap) }
                start(socket: socket, onFailure: onFailure)
                return true
            }
            guard frames.count + (gap == nil ? 1 : 2) <= limit else { return false }
            if let gap { frames.append(gap) }
        }
        frames.append(frame)
        start(socket: socket, onFailure: onFailure)
        return true
    }

    func reportGap(
        _ gap: URLSessionWebSocketTask.Message, socket: any LiveVoiceSocket,
        onFailure: @escaping @MainActor () -> Void
    ) {
        removeAudio()
        guard frames.count < limit else { return onFailure() }
        frames.append(gap)
        start(socket: socket, onFailure: onFailure)
    }

    func reset() {
        task?.cancel()
        task = nil
        frames.removeAll()
    }

    func removeAudio() {
        frames.removeAll { if case .data = $0 { true } else { false } }
    }

    private func start(socket: any LiveVoiceSocket, onFailure: @escaping @MainActor () -> Void) {
        guard task == nil else { return }
        task = Task { [weak self] in
            do {
                while !Task.isCancelled, let next = self?.next() { try await socket.send(next) }
            } catch {
                onFailure()
            }
        }
    }

    private func next() -> URLSessionWebSocketTask.Message? {
        guard !frames.isEmpty else {
            task = nil
            return nil
        }
        return frames.removeFirst()
    }
}
