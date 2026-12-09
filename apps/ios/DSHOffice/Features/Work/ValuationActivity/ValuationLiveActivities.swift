import ActivityKit
import Foundation
import Observation
import UIKit

@MainActor
@Observable
final class ValuationLiveActivities {
    enum TrackingState {
        case connecting, tracking, failed
    }

    private typealias LiveActivity = Activity<ValuationActivityAttributes>
    typealias Scope = ValuationActivityAttributes.Scope

    /// Value snapshot of a live activity for pure planning decisions.
    struct ActivitySnapshot: Equatable, Sendable {
        let id: UUID
        let conversationID: String
        let scope: Scope
        let staleDate: Date?
        let isLive: Bool
    }

    private nonisolated static func snapshots(of activities: [LiveActivity]) -> [ActivitySnapshot] {
        activities.map {
            ActivitySnapshot(
                id: $0.attributes.id, conversationID: $0.attributes.conversationID,
                scope: $0.attributes.scope, staleDate: $0.content.staleDate, isLive: isLive($0)
            )
        }
    }

    /// Recovery order: in-scope, live, not-already-dismissing activities,
    /// freshest (latest stale date) first.
    nonisolated static func recoveryPlan(
        from snapshots: [ActivitySnapshot], scope: Scope, dismissing: Set<UUID>
    ) -> [ActivitySnapshot] {
        snapshots
            .filter { $0.scope == scope && $0.isLive && !dismissing.contains($0.id) }
            .sorted { ($0.staleDate ?? .distantPast) > ($1.staleDate ?? .distantPast) }
    }

    nonisolated static func outOfScopeSnapshots(
        from snapshots: [ActivitySnapshot], keeping scope: Scope?
    ) -> [ActivitySnapshot] {
        snapshots.filter { $0.scope != scope }
    }

    @MainActor
    private struct Monitor {
        let activity: LiveActivity
        let tokenUpdates: Task<Void, Never>
        let stateUpdates: Task<Void, Never>
        let registrationTimeout: Task<Void, Never>
        var backgroundTask: UIBackgroundTaskIdentifier

        mutating func cancel() {
            tokenUpdates.cancel()
            stateUpdates.cancel()
            finishRegistration()
        }

        mutating func finishRegistration() {
            registrationTimeout.cancel()
            guard backgroundTask != .invalid else { return }
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }
    }

    let scope: ValuationActivityAttributes.Scope
    private let repository: ValuationActivityRepository
    private(set) var tracking: [String: TrackingState] = [:]
    @ObservationIgnored private var monitors: [String: Monitor] = [:]
    @ObservationIgnored private var registeredTokens: [String: Data] = [:]
    @ObservationIgnored private var dismissing: Set<UUID> = []

    init(scope: ValuationActivityAttributes.Scope, repository: ValuationActivityRepository) {
        self.scope = scope
        self.repository = repository
    }

    static var isAllowed: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    static func reconcile(keeping scope: Scope?) async {
        let outOfScope = outOfScopeSnapshots(from: snapshots(of: LiveActivity.activities), keeping: scope)
        for snapshot in outOfScope where !Task.isCancelled { await dismissActivity(id: snapshot.id) }
    }

    /// Dismisses and server-unregisters every activity outside this instance's
    /// scope, mirroring the finish path. Call on the outgoing instance before
    /// its scope is torn down so the removal uses its own organisation's token.
    func unregisterOutOfScope() async {
        let outOfScope = Self.outOfScopeSnapshots(
            from: Self.snapshots(of: LiveActivity.activities), keeping: scope)
        for snapshot in outOfScope where !Task.isCancelled {
            await Self.dismissActivity(id: snapshot.id)
            let attributes = ValuationActivityAttributes(
                id: snapshot.id, scope: snapshot.scope, conversationID: snapshot.conversationID)
            try? await repository.remove(attributes)
        }
    }

    func restore() {
        let activities = LiveActivity.activities
        let planned = Self.recoveryPlan(from: Self.snapshots(of: activities), scope: scope, dismissing: dismissing)
        let byID = Dictionary(activities.map { ($0.attributes.id, $0) }, uniquingKeysWith: { first, _ in first })
        for snapshot in planned {
            guard let activity = byID[snapshot.id] else { continue }
            let conversationID = activity.attributes.conversationID
            if let current = monitors[conversationID]?.activity, !Self.isLive(current) {
                finish(current, dismiss: false)
            }
            if let current = monitors[conversationID]?.activity, current.id != activity.id {
                dismissAndUnregister(activity.attributes, dismiss: true)
            } else {
                monitor(activity)
            }
        }
    }

    func start(_ job: LiveVoiceValuationJob) {
        guard let status = Self.initialStatus(for: job.status) else { return }
        guard Self.isAllowed else {
            tracking[job.conversationId] = .failed
            return
        }
        restore()
        guard monitors[job.conversationId] == nil else { return }
        do {
            let activity = try LiveActivity.request(
                attributes: .init(id: UUID(), scope: scope, conversationID: job.conversationId),
                content: .init(state: .init(status: status), staleDate: Date().addingTimeInterval(6 * 60)),
                pushType: .token
            )
            monitor(activity)
        } catch {
            tracking[job.conversationId] = .failed
        }
    }

    func stop(conversationID: String) {
        guard let activity = monitors[conversationID]?.activity else { return }
        finish(activity, dismiss: true)
    }

    func stopMonitoring() {
        for conversationID in Array(monitors.keys) { monitors[conversationID]?.cancel() }
        monitors.removeAll()
        registeredTokens.removeAll()
        tracking.removeAll()
    }

    nonisolated static func initialStatus(
        for status: LiveVoiceValuationJob.Status
    ) -> ValuationActivityAttributes.ContentState.Status? {
        switch status {
        case .queued, .running: .working
        case .needsInput: .needsInput
        case .completed, .failed: nil
        }
    }

    private nonisolated static func isLive(_ activity: LiveActivity) -> Bool {
        activity.activityState != .ended && activity.activityState != .dismissed
    }

    private func monitor(_ activity: LiveActivity) {
        let conversationID = activity.attributes.conversationID
        guard monitors[conversationID] == nil, !dismissing.contains(activity.attributes.id) else { return }
        tracking[conversationID] = .connecting
        let activityID = activity.id
        // Finish the opt-in registration if the agent locks the phone straight away.
        let backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Register valuation Live Activity") {
            [weak self] in
            self?.expireRegistration(conversationID: conversationID, activityID: activityID)
        }
        let tokenUpdates = Task { [weak self] in
            if let token = activity.pushToken { await self?.register(activity, token: token) }
            for await token in activity.pushTokenUpdates {
                guard !Task.isCancelled else { return }
                await self?.register(activity, token: token)
            }
        }
        let stateUpdates = Task { [weak self] in
            for await state in activity.activityStateUpdates {
                guard !Task.isCancelled else { return }
                if state == .ended || state == .dismissed {
                    self?.finish(activity, dismiss: false)
                    return
                }
            }
        }
        let registrationTimeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30))
            guard !Task.isCancelled else { return }
            self?.expireRegistration(conversationID: conversationID, activityID: activityID)
        }
        monitors[conversationID] = Monitor(
            activity: activity, tokenUpdates: tokenUpdates, stateUpdates: stateUpdates,
            registrationTimeout: registrationTimeout, backgroundTask: backgroundTask
        )
    }

    private func register(_ activity: LiveActivity, token: Data) async {
        let conversationID = activity.attributes.conversationID
        guard (1...256).contains(token.count),
              registeredTokens[conversationID] != token, Self.isLive(activity) else { return }
        for attempt in 0..<3 {
            guard !Task.isCancelled else { return }
            do {
                try await repository.register(activity.attributes, pushToken: token)
                guard Self.isLive(activity) else {
                    Task { try? await repository.remove(activity.attributes) }
                    return
                }
                guard !Task.isCancelled else { return }
                registeredTokens[conversationID] = token
                tracking[conversationID] = .tracking
                monitors[conversationID]?.finishRegistration()
                return
            } catch {
                guard !Task.isCancelled else { return }
                if attempt < 2 { try? await Task.sleep(for: .seconds(attempt + 1)) }
            }
        }
        guard !Task.isCancelled else { return }
        finish(activity, dismiss: true, failed: true)
    }

    private func expireRegistration(conversationID: String, activityID: String) {
        guard tracking[conversationID] == .connecting,
              let activity = monitors[conversationID]?.activity,
              activity.id == activityID else { return }
        finish(activity, dismiss: true, failed: true)
    }

    private func finish(_ activity: LiveActivity, dismiss: Bool, failed: Bool = false) {
        let attributes = activity.attributes
        let conversationID = attributes.conversationID
        guard monitors[conversationID]?.activity.id == activity.id,
              var monitor = monitors.removeValue(forKey: conversationID) else { return }
        monitor.cancel()
        registeredTokens.removeValue(forKey: conversationID)
        tracking[conversationID] = failed ? .failed : nil
        dismissAndUnregister(attributes, dismiss: dismiss)
    }

    private func dismissAndUnregister(_ attributes: ValuationActivityAttributes, dismiss: Bool) {
        if dismiss { dismissing.insert(attributes.id) }
        Task {
            if dismiss {
                await Self.dismissActivity(id: attributes.id)
                dismissing.remove(attributes.id)
            }
            try? await repository.remove(attributes)
        }
    }

    private nonisolated static func dismissActivity(id: UUID) async {
        guard let activity = LiveActivity.activities.first(where: { $0.attributes.id == id }) else { return }
        await activity.end(nil, dismissalPolicy: .immediate)
    }
}
