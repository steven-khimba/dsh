import ActivityKit
import SwiftUI
import WidgetKit

@main
struct ValuationActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ValuationActivityAttributes.self) { context in
            HStack(spacing: 14) {
                statusIcon(context)
                    .font(.title2)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Reagent valuation").font(.headline)
                    statusText(context).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .accessibilityElement(children: .combine)
            .widgetURL(destination(context))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label("Reagent valuation", systemImage: "doc.text")
                        .font(.subheadline.weight(.semibold))
                }
                DynamicIslandExpandedRegion(.bottom) {
                    statusText(context).font(.headline)
                }
            } compactLeading: {
                Image(systemName: "doc.text").accessibilityLabel("Reagent valuation")
            } compactTrailing: {
                statusIcon(context).accessibilityLabel(statusText(context))
            } minimal: {
                statusIcon(context).accessibilityLabel(statusText(context))
            }
            .widgetURL(destination(context))
        }
    }

    private func statusText(_ context: ActivityViewContext<ValuationActivityAttributes>) -> Text {
        context.isStale ? Text("Open Reagent to check") : Text(context.state.status.title)
    }

    private func statusIcon(_ context: ActivityViewContext<ValuationActivityAttributes>) -> Image {
        Image(systemName: context.isStale ? "clock.arrow.circlepath" : context.state.status.symbol)
    }

    private func destination(_ context: ActivityViewContext<ValuationActivityAttributes>) -> URL? {
        guard let configuration = try? AppConfiguration.bundled() else { return nil }
        return context.attributes.destination(origin: configuration.apiOrigin)
    }
}
