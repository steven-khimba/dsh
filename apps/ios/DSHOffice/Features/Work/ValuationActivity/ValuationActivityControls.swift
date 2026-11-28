import SwiftUI

struct ValuationActivityControls: View {
    let job: LiveVoiceValuationJob
    let activities: ValuationLiveActivities

    var body: some View {
        switch activities.tracking[job.conversationId] {
        case .connecting:
            ProgressView("Setting up Live Activity…")
            stopButton
        case .tracking:
            stopButton
        case .failed:
            Text("Couldn’t start the Live Activity. You can follow the valuation in Chat.")
                .font(.subheadline)
                .foregroundStyle(OfficeTheme.secondaryText)
            startButton
        case nil:
            startButton
        }
    }

    @ViewBuilder
    private var startButton: some View {
        if ValuationLiveActivities.isAllowed, ValuationLiveActivities.initialStatus(for: job.status) != nil {
            Button {
                activities.start(job)
            } label: {
                Label("Track on Lock Screen", systemImage: "livephoto")
                    .frame(minHeight: OfficeTheme.minimumTarget)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("work.valuation.track")
        }
    }

    private var stopButton: some View {
        Button {
            activities.stop(conversationID: job.conversationId)
        } label: {
            Label("Stop tracking on Lock Screen", systemImage: "xmark.circle")
                .frame(minHeight: OfficeTheme.minimumTarget)
        }
        .buttonStyle(.borderless)
        .accessibilityIdentifier("work.valuation.stopTracking")
    }
}
