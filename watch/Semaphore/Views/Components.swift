import SwiftUI

/// Initials in a colored circle; color is stable per title.
struct Avatar: View {
    let title: String
    let isGroup: Bool

    var body: some View {
        ZStack {
            Circle().fill(Palette.color(for: title).gradient)
            if isGroup {
                Image(systemName: "person.3.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.white)
            } else {
                Text(initials)
                    .font(.system(size: 12, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
            }
        }
        .accessibilityHidden(true)
    }

    private var initials: String {
        let parts = title.split(whereSeparator: { $0 == " " || $0 == "-" }).prefix(2)
        let letters = parts.compactMap { $0.first }.map { String($0) }.joined()
        return letters.isEmpty ? "?" : letters.uppercased()
    }
}

enum Palette {
    static let colors: [Color] = [
        Color(red: 0.36, green: 0.42, blue: 0.95),
        Color(red: 0.90, green: 0.36, blue: 0.40),
        Color(red: 0.20, green: 0.62, blue: 0.50),
        Color(red: 0.85, green: 0.52, blue: 0.18),
        Color(red: 0.60, green: 0.38, blue: 0.85),
        Color(red: 0.16, green: 0.58, blue: 0.80),
        Color(red: 0.78, green: 0.35, blue: 0.62),
        Color(red: 0.45, green: 0.55, blue: 0.25),
    ]

    static func color(for name: String) -> Color {
        var hash: UInt32 = 5381
        for b in name.utf8 { hash = (hash &* 33) &+ UInt32(b) }
        return colors[Int(hash % UInt32(colors.count))]
    }

    static let outgoing = Color(red: 0.17, green: 0.42, blue: 0.93)
    static let incoming = Color.gray.opacity(0.28)
}

enum TimeLabel {
    private static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.timeStyle = .short
        f.dateStyle = .none
        return f
    }()

    private static let dayFormatter: DateFormatter = {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("EEE")
        return f
    }()

    private static let dateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMd")
        return f
    }()

    /// "now", "5m", "3:41 PM", "Tue", "Oct 3"
    static func short(_ date: Date, now: Date = Date()) -> String {
        let secs = now.timeIntervalSince(date)
        if secs < 60 { return "now" }
        if secs < 3600 { return "\(Int(secs / 60))m" }
        let cal = Calendar.current
        if cal.isDateInToday(date) { return timeFormatter.string(from: date) }
        if secs < 6 * 86400 { return dayFormatter.string(from: date) }
        return dateFormatter.string(from: date)
    }

    static func clock(_ date: Date) -> String { timeFormatter.string(from: date) }

    static func duration(ms: Int?) -> String {
        guard let ms, ms > 0 else { return "0:00" }
        let s = Int((Double(ms) / 1000).rounded())
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    static func duration(seconds: TimeInterval) -> String {
        let s = Int(seconds)
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// Tappable error row shown at the top of lists.
struct ErrorBanner: View {
    let text: String
    var action: (() -> Void)?

    var body: some View {
        Button {
            action?()
        } label: {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.yellow)
                Text(text)
                    .font(.footnote)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.yellow.opacity(0.15).clipShape(RoundedRectangle(cornerRadius: 10)))
    }
}
