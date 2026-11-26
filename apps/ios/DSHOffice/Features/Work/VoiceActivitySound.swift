import Foundation

enum VoiceActivitySound {
    static let waveform: Data = makeWaveform()

    private static func makeWaveform() -> Data {
        let sampleRate = UInt32(24_000)
        let sampleCount = Int(sampleRate) * 4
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

        var noise = UInt32(0x7265_6167)
        for index in 0..<sampleCount {
            noise = 1_664_525 &* noise &+ 1_013_904_223
            let air = Int32(Int16(bitPattern: UInt16(truncatingIfNeeded: noise >> 16))) / 256
            let clickPosition = index % Int(sampleRate)
            let click = clickPosition < 500 ? Int32(sin(Double(clickPosition) * 0.16) * 600) : 0
            append(Int16(clamping: air + click), to: &waveform)
        }
        return waveform
    }

    private static func append<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        var bytes = value.littleEndian
        withUnsafeBytes(of: &bytes) { data.append(contentsOf: $0) }
    }
}
