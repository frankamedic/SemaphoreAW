import AVFoundation
import Foundation
import Observation

/// Plays one voice note at a time through the watch speaker (or connected AirPods).
@MainActor
@Observable
final class VoicePlayer {
    static let shared = VoicePlayer()

    var playingId: String?
    var loadingId: String?
    var progress: Double = 0
    var errorMessage: String?

    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var timer: Timer?
    /// True only while this player holds the audio session. Deactivating a session we never
    /// activated still notifies other audio clients, which knocks system dictation out of
    /// voice mode when the thread disappears behind the text-input screen.
    @ObservationIgnored private var sessionActive = false
    private let delegate = PlayerDelegate()

    init() {
        delegate.onFinish = { [weak self] in
            Task { @MainActor in self?.stop() }
        }
    }

    func toggle(_ attachment: Attachment, store: AppStore) async {
        if playingId == attachment.id {
            stop()
            return
        }
        stop()
        loadingId = attachment.id
        defer { if loadingId == attachment.id { loadingId = nil } }
        do {
            let url: URL
            if attachment.isLocal {
                url = Cache.pendingVoiceURL(String(attachment.id.dropFirst("local:".count)))
            } else {
                guard let client = store.api else { return }
                url = try await MediaLoader.shared.audioFile(id: attachment.id, client: client)
            }
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
            sessionActive = true
            let p = try AVAudioPlayer(contentsOf: url)
            p.delegate = delegate
            p.prepareToPlay()
            guard p.play() else {
                errorMessage = "Couldn't play this voice message."
                releaseSession()
                return
            }
            player = p
            playingId = attachment.id
            progress = 0
            errorMessage = nil
            startTimer()
        } catch is CancellationError {
            releaseSession()
        } catch {
            errorMessage = "Couldn't play: \(error.localizedDescription)"
            releaseSession()
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        player?.stop()
        player = nil
        playingId = nil
        progress = 0
        releaseSession()
    }

    private func releaseSession() {
        guard sessionActive else { return }
        sessionActive = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func startTimer() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
    }

    private func tick() {
        guard let p = player, p.duration > 0 else { return }
        progress = min(1, p.currentTime / p.duration)
    }
}

private final class PlayerDelegate: NSObject, AVAudioPlayerDelegate {
    var onFinish: (() -> Void)?

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        onFinish?()
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        onFinish?()
    }
}
