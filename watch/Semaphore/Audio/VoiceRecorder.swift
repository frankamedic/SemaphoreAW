import AVFoundation
import Foundation
import Observation
import WatchKit

/// Records AAC/m4a voice notes, the same container Signal-iOS uses (audio/mp4).
@MainActor
@Observable
final class VoiceRecorder {
    enum Phase: Equatable {
        case idle
        case recording
        case finished
        case denied
        case failed(String)
    }

    static let maxDuration: TimeInterval = 120

    var phase: Phase = .idle
    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var startedAt: Date?
    @ObservationIgnored private var stoppedAt: Date?
    @ObservationIgnored private var fileURL: URL?

    var elapsed: TimeInterval {
        guard let startedAt else { return 0 }
        let end = stoppedAt ?? Date()
        return min(end.timeIntervalSince(startedAt), Self.maxDuration)
    }

    var isRecording: Bool { phase == .recording }

    func start() async {
        guard phase == .idle else { return }
        let granted = await Self.requestPermission()
        guard granted else {
            phase = .denied
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default)
            try session.setActive(true)
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).m4a")
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 24_000.0,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
            ]
            let rec = try AVAudioRecorder(url: url, settings: settings)
            rec.prepareToRecord()
            guard rec.record(forDuration: Self.maxDuration) else {
                phase = .failed("Couldn't start the microphone.")
                return
            }
            recorder = rec
            fileURL = url
            startedAt = Date()
            stoppedAt = nil
            phase = .recording
            WKInterfaceDevice.current().play(.start)
        } catch {
            phase = .failed("Microphone error: \(error.localizedDescription)")
        }
    }

    /// Stops and returns the file plus its duration in milliseconds, or nil if nothing usable was recorded.
    func finish() -> (url: URL, durationMs: Int)? {
        guard let rec = recorder, let url = fileURL else { return nil }
        let duration = elapsed
        rec.stop()
        stoppedAt = Date()
        recorder = nil
        deactivate()
        phase = .finished
        WKInterfaceDevice.current().play(.stop)
        guard duration >= 0.5 else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        return (url, Int(duration * 1000))
    }

    func cancel() {
        recorder?.stop()
        _ = recorder?.deleteRecording()
        recorder = nil
        if let fileURL { try? FileManager.default.removeItem(at: fileURL) }
        fileURL = nil
        deactivate()
        phase = .idle
    }

    private func deactivate() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private static func requestPermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }
}
