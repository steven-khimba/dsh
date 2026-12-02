import AVFAudio
import Foundation
import Synchronization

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
    private let gapReported = Mutex(false)

    init?(input: AVAudioFormat) {
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: VoicePCM.sampleRate,
            channels: 1,
            interleaved: true
        ), let converter = AVAudioConverter(from: input, to: format) else { return nil }
        self.converter = Mutex(converter)
    }

    func capture(
        _ input: AVAudioPCMBuffer, into stream: AsyncStream<Data>.Continuation,
        onGap: @escaping @Sendable () -> Void = {}
    ) {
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
            reportGap(onGap)
            return
        }
        guard !data.isEmpty else { return }
        switch stream.yield(data) {
        case .enqueued:
            gapReported.withLock { $0 = false }
        case .dropped:
            reportGap(onGap)
        case .terminated:
            break
        @unknown default:
            break
        }
    }

    private func reportGap(_ onGap: @escaping @Sendable () -> Void) {
        let shouldReport = gapReported.withLock { reported in
            guard !reported else { return false }
            reported = true
            return true
        }
        guard shouldReport else { return }
        LiveVoiceAudioDiagnostics.captureGap()
        onGap()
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
