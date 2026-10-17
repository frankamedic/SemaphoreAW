import SwiftUI

/// Opens straight into recording: one tap to open, one tap to send.
struct VoiceRecordView: View {
    let conversationId: String

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var recorder = VoiceRecorder()
    @State private var pulse = false

    var body: some View {
        VStack(spacing: 10) {
            switch recorder.phase {
            case .idle:
                ProgressView()
                Text("Starting mic…").font(.footnote).foregroundStyle(.secondary)
            case .recording:
                recordingView
            case .finished:
                ProgressView()
            case .denied:
                Image(systemName: "mic.slash.fill").font(.title2).foregroundStyle(.red)
                Text("Microphone access is off. On the watch: Settings → Privacy & Security → Microphone → Semaphore.")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                Button("Close") { dismiss() }
            case let .failed(message):
                Image(systemName: "exclamationmark.triangle.fill").font(.title2).foregroundStyle(.yellow)
                Text(message).font(.footnote).multilineTextAlignment(.center)
                Button("Close") { dismiss() }
            }
        }
        .task {
            await recorder.start()
        }
        .onDisappear {
            if recorder.isRecording { recorder.cancel() }
        }
    }

    private var recordingView: some View {
        VStack(spacing: 12) {
            TimelineView(.periodic(from: .now, by: 0.25)) { _ in
                HStack(spacing: 6) {
                    Circle()
                        .fill(Color.red)
                        .frame(width: 10, height: 10)
                        .opacity(pulse ? 0.25 : 1)
                    Text(TimeLabel.duration(seconds: recorder.elapsed))
                        .font(.system(.title2, design: .rounded).monospacedDigit())
                }
                .onChange(of: recorder.elapsed >= VoiceRecorder.maxDuration) { _, capped in
                    if capped { send() }
                }
            }
            .onAppear {
                withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) { pulse = true }
            }
            Text("Max 2:00").font(.caption2).foregroundStyle(.secondary)
            HStack(spacing: 12) {
                Button(role: .cancel) {
                    recorder.cancel()
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.title3.weight(.semibold))
                }
                .accessibilityLabel("Discard")
                Button {
                    send()
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.title3.weight(.bold))
                }
                .tint(Palette.outgoing)
                .accessibilityLabel("Send voice message")
            }
        }
    }

    private func send() {
        guard recorder.isRecording else { return }
        let result = recorder.finish()
        dismiss()
        guard let result else { return }
        Task { await store.sendVoice(fileURL: result.url, durationMs: result.durationMs, in: conversationId) }
    }
}
