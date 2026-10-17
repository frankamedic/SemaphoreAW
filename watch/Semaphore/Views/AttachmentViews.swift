import SwiftUI
import UIKit

struct AttachmentView: View {
    let attachment: Attachment
    let outgoing: Bool

    var body: some View {
        switch attachment.kind {
        case "image":
            AttachmentImage(attachment: attachment)
        case "audio":
            VoiceRow(attachment: attachment, outgoing: outgoing)
        case "video":
            Label("Video — open on phone", systemImage: "video.fill")
                .font(.footnote)
                .foregroundStyle(outgoing ? Color.white : Color.primary)
        default:
            Label(attachment.filename ?? "File", systemImage: "doc.fill")
                .font(.footnote)
                .lineLimit(1)
                .foregroundStyle(outgoing ? Color.white : Color.primary)
        }
    }
}

struct AttachmentImage: View {
    let attachment: Attachment

    @Environment(AppStore.self) private var store
    @State private var image: UIImage?
    @State private var failed = false

    private var aspect: CGFloat {
        guard let w = attachment.width, let h = attachment.height, w > 0, h > 0 else { return 4.0 / 3.0 }
        return max(0.6, min(2.0, CGFloat(w) / CGFloat(h)))
    }

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else if failed {
                Image(systemName: "photo")
                    .font(.title3)
                    .foregroundStyle(.secondary)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity)
        .aspectRatio(aspect, contentMode: .fit)
        .background(Color.black.opacity(0.2))
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .task(id: attachment.id) {
            await load()
        }
    }

    private func load() async {
        guard image == nil, !attachment.isLocal, let client = store.api else { return }
        do {
            let data = try await MediaLoader.shared.imageData(id: attachment.id, thumb: 300, client: client)
            if let decoded = UIImage(data: data) {
                image = decoded
            } else {
                failed = true
            }
        } catch is CancellationError {
        } catch {
            failed = true
        }
    }
}

struct VoiceRow: View {
    let attachment: Attachment
    let outgoing: Bool

    @Environment(AppStore.self) private var store

    var body: some View {
        let player = VoicePlayer.shared
        let isPlaying = player.playingId == attachment.id
        let isLoading = player.loadingId == attachment.id
        let tint: Color = outgoing ? .white : Palette.outgoing
        return HStack(spacing: 6) {
            Button {
                Task { await player.toggle(attachment, store: store) }
            } label: {
                ZStack {
                    Circle().fill(tint.opacity(outgoing ? 0.25 : 0.18))
                    if isLoading {
                        ProgressView()
                            .scaleEffect(0.6)
                    } else {
                        Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(tint)
                    }
                }
                .frame(width: 30, height: 30)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isPlaying ? "Pause voice message" : "Play voice message")

            VStack(alignment: .leading, spacing: 3) {
                ProgressView(value: isPlaying ? player.progress : 0)
                    .tint(tint)
                Text(TimeLabel.duration(ms: attachment.durationMs))
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(outgoing ? Color.white.opacity(0.85) : Color.secondary)
            }
        }
        .frame(minWidth: 110)
    }
}
