import Foundation

enum VoiceActivitySound {
    static let waveform: Data = makeWaveform()

    private static func makeWaveform() -> Data {
        let sampleRate = UInt32(24_000)
        let sampleCount = Int(sampleRate) * 8
        let bytesPerFrame = UInt32(MemoryLayout<Int16>.size)
        let payloadBytes = UInt32(sampleCount) * bytesPerFrame
        var waveform = Data("RIFF".utf8)
        append(36 + payloadBytes, to: &waveform)
        waveform.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16), to: &waveform)
        append(UInt16(1), to: &waveform)
        append(UInt16(1), to: &waveform)
        append(sampleRate, to: &waveform)
        append(sampleRate * bytesPerFrame, to: &waveform)
        append(UInt16(bytesPerFrame), to: &waveform)
        append(UInt16(16), to: &waveform)
        waveform.append(contentsOf: "data".utf8)
        append(payloadBytes, to: &waveform)

        // A small, quiet electric-piano phrase. Keeping the source inline avoids an
        // asset download during a live call and makes the loop safe to use offline.
        let notes = [293.66, 369.99, 440.0, 369.99, 329.63, 392.0, 493.88, 392.0,
                     261.63, 329.63, 392.0, 329.63, 293.66, 349.23, 440.0, 349.23]
        let stepSeconds = 0.5
        for index in 0..<sampleCount {
            let time = Double(index) / Double(sampleRate)
            let step = min(notes.count - 1, Int(time / stepSeconds))
            let elapsed = time.truncatingRemainder(dividingBy: stepSeconds)
            let envelope = min(1, elapsed / 0.025) * exp(-4.8 * elapsed)
            let frequency = notes[step]
            let melody = sin(2 * .pi * frequency * elapsed)
                + 0.32 * sin(4 * .pi * frequency * elapsed)
                + 0.08 * sin(6 * .pi * frequency * elapsed)
            let harmony = sin(2 * .pi * (frequency / 2) * time) * 0.12
            append(Int16(clamping: Int32((melody * envelope * 2_000 + harmony * 150).rounded())), to: &waveform)
        }
        return waveform
    }

    private static func append<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        var bytes = value.littleEndian
        withUnsafeBytes(of: &bytes) { data.append(contentsOf: $0) }
    }
}
