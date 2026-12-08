import SwiftUI

enum OfficeTheme {
    static let canvas = Color("Canvas")
    static let surface = Color("Surface")
    static let primaryText = Color("PrimaryText")
    static let secondaryText = Color("SecondaryText")
    static let divider = Color("Divider")
    static let accent = Color("AccentColor")

    static let ink = Color(red: 0.067, green: 0.145, blue: 0.259)
    static let onInk = Color(red: 0.765, green: 0.847, blue: 0.945)
    static let draftingBlue = Color(red: 0.4, green: 0.73, blue: 1)
    static let actionFill = Color(red: 0, green: 0.4, blue: 0.8)
    static let accentWash = accent.opacity(0.10)
    static let controlRadius: CGFloat = 12
    static let panelRadius: CGFloat = 20
    static let pageMargin: CGFloat = 20
    static let minimumTarget: CGFloat = 44

    static func editorialTitle(size: CGFloat) -> Font {
        .system(size: size, weight: .regular, design: .serif)
    }
}

enum ChatAppearance {
    static let pageMargin: CGFloat = 16
    static let readingWidth: CGFloat = 620
    static let canvas = adaptive(light: 0xF9F6F1, dark: 0x0E1824)
    static let surface = adaptive(light: 0xFFFDFA, dark: 0x1B2A3A)
    static let divider = adaptive(light: 0xDDD8D0, dark: 0x35485A)
    static let bubble = adaptive(light: 0xE5ECF4, dark: 0x243A51)

    private static func adaptive(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((rgb >> 16) & 0xFF) / 255,
                green: CGFloat((rgb >> 8) & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255,
                alpha: 1
            )
        })
    }
}

private struct ReagentChatGlass: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let isFocused: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 24)
        if reduceTransparency {
            content
                .background(ChatAppearance.surface, in: shape)
                .overlay {
                    shape.strokeBorder(isFocused ? OfficeTheme.accent : ChatAppearance.divider)
                        .allowsHitTesting(false)
                }
        } else {
            content
                .glassEffect(.regular, in: shape)
                .overlay {
                    if isFocused { shape.strokeBorder(OfficeTheme.accent).allowsHitTesting(false) }
                }
        }
    }
}

struct OfficeMasthead<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) { content }
            .padding(24)
            .padding(.top, 64)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(alignment: .topTrailing) {
                MastheadDrawing()
                    .frame(width: 168, height: 140)
                    .offset(x: 25, y: -38)
            }
            .background {
                LinearGradient(
                    colors: [OfficeTheme.ink, Color(red: 0.09, green: 0.22, blue: 0.39)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
            }
            .clipShape(RoundedRectangle(cornerRadius: OfficeTheme.panelRadius))
    }
}

private struct MastheadDrawing: View {
    var body: some View {
        Canvas { context, size in
            let unit = min(size.width, size.height) / 6
            let centre = CGPoint(x: size.width / 2, y: size.height / 2)
            let grid = Path { path in
                for offset in -2...2 {
                    let step = CGFloat(offset) * unit
                    path.move(to: CGPoint(x: centre.x + step, y: 0))
                    path.addLine(to: CGPoint(x: centre.x + step, y: size.height))
                    path.move(to: CGPoint(x: 0, y: centre.y + step))
                    path.addLine(to: CGPoint(x: size.width, y: centre.y + step))
                }
            }
            context.stroke(grid, with: .color(OfficeTheme.draftingBlue.opacity(0.14)), lineWidth: 0.5)
            for offset in [CGFloat(-0.8), 0.0, 0.8] {
                let outline = Path { path in
                    let points = [
                        CGPoint(x: -2, y: 1.45), CGPoint(x: -2, y: -0.1),
                        CGPoint(x: 0, y: -1.9), CGPoint(x: 2, y: -0.1),
                        CGPoint(x: 2, y: 1.45), CGPoint(x: -2, y: 1.45)
                    ]
                    path.addLines(points.map {
                        CGPoint(x: centre.x + $0.x * unit, y: centre.y + ($0.y + offset) * unit)
                    })
                }
                context.stroke(outline, with: .color(OfficeTheme.draftingBlue.opacity(0.52)), lineWidth: 1)
            }
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}

struct OfficeIcon: View {
    let systemImage: String
    var size: CGFloat = 38

    var body: some View {
        Image(systemName: systemImage)
            .font(.system(size: size * 0.55, weight: .medium))
            .foregroundStyle(OfficeTheme.accent)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

struct OfficeRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed ? OfficeTheme.accentWash : .clear,
                in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
            )
    }
}

struct OfficeFactRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let label: String
    let value: String

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 4) {
                fieldLabel
                fieldValue
            }
        } else {
            LabeledContent {
                fieldValue.multilineTextAlignment(.trailing)
            } label: {
                fieldLabel
            }
        }
    }

    private var fieldLabel: some View {
        Text(label).foregroundStyle(OfficeTheme.secondaryText)
    }

    private var fieldValue: some View {
        Text(value).foregroundStyle(OfficeTheme.primaryText)
            .fixedSize(horizontal: false, vertical: true)
    }
}

extension View {
    func reagentChatGlass(isFocused: Bool = false) -> some View {
        modifier(ReagentChatGlass(isFocused: isFocused))
    }

    func officePanel() -> some View {
        let shape = RoundedRectangle(cornerRadius: OfficeTheme.panelRadius)
        return background(OfficeTheme.surface, in: shape)
            .overlay { shape.strokeBorder(OfficeTheme.divider, lineWidth: 1).allowsHitTesting(false) }
    }

    func officeList() -> some View {
        listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(OfficeTheme.canvas)
    }

    func officeProminentAction() -> some View {
        buttonStyle(.borderedProminent).tint(OfficeTheme.actionFill)
    }
}
