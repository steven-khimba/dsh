import SwiftUI

struct AccountRootView: View {
  enum ValuationActivityReconciliation: Equatable {
    case preserve
    case keep(ValuationActivityAttributes.Scope?)
  }

  private struct ValuationActivityContext: Equatable {
    let phase: AppPhase
    let scope: WorkspaceScope?
    let isForeground: Bool
    let isSwitchingOrganisation: Bool
  }

  @Environment(\.scenePhase) private var scenePhase
  @Bindable var model: AppModel
  @State private var showingSettings = false

  var body: some View {
    Group {
      switch model.phase {
      case .launching:
        ProgressView("Opening Reagent…")
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .accessibilityIdentifier("account.loading")
      case .signedOut:
        SignInView(model: model)
      case .selectingOrganisation:
        OrganisationPickerView(model: model)
      case .ready:
        signedInContent.id(model.workspaceScope?.generation)
      case .unavailable:
        UnavailableAccountView(model: model)
      }
    }
    .background(OfficeTheme.canvas.ignoresSafeArea())
    .tint(OfficeTheme.accent)
    .preferredColorScheme(model.appearance.colorScheme)
    .task { await model.bootstrap() }
    .task(id: valuationActivityContext) { await updateValuationActivities() }
    .task(id: foregroundWorkspace) {
      guard foregroundWorkspace != nil,
            let workspace = model.featureModels?.work.repository as? any ConversationWorkspacePrewarming else { return }
      await workspace.prewarmWorkspace()
    }
    .sheet(isPresented: $showingSettings) {
      AccountSettingsView(model: model)
    }
  }

  private var foregroundWorkspace: String? {
    guard scenePhase == .active, model.phase == .ready else { return nil }
    return model.profile?.workspaceId
  }

  private var valuationActivityContext: ValuationActivityContext {
    .init(
      phase: model.phase, scope: model.workspaceScope, isForeground: scenePhase == .active,
      isSwitchingOrganisation: model.isSwitchingOrganisation
    )
  }

  private func updateValuationActivities() async {
    let activities = model.featureModels?.valuationActivities
    switch Self.valuationActivityReconciliation(
      phase: model.phase, scope: activities?.scope,
      explicitOrganisationSwitch: model.isSwitchingOrganisation
    ) {
    case .preserve:
      return
    case let .keep(scope):
      if let activities {
        await activities.unregisterOutOfScope()
      } else {
        await ValuationLiveActivities.reconcile(keeping: scope)
      }
      if scope != nil, !Task.isCancelled, scenePhase == .active { activities?.restore() }
    }
  }

  nonisolated static func valuationActivityReconciliation(
    phase: AppPhase, scope: ValuationActivityAttributes.Scope?,
    explicitOrganisationSwitch: Bool = false
  ) -> ValuationActivityReconciliation {
    switch phase {
    case .ready: .keep(scope)
    case .signedOut, .selectingOrganisation, .unavailable: .keep(nil)
    case .launching:
      // Preserve activities during cold launch so the restored account can reclaim them.
      explicitOrganisationSwitch ? .keep(nil) : .preserve
    }
  }

  @ViewBuilder
  private var signedInContent: some View {
    let features = model.featureModels
    AppShellView(
      model: model,
      todayModel: features?.today,
      workModel: features?.work,
      propertiesModel: features?.properties,
      peopleModel: features?.people,
      filesModel: features?.files,
      calendarModel: features?.calendar,
      todoModel: features?.todo,
      emailModel: features?.email,
      openSettings: { showingSettings = true }
    )
    .environment(\.liveVoiceAccess, features?.liveVoice)
    .task(id: foregroundWorkspace) {
      if foregroundWorkspace != nil { await features?.liveVoice?.refresh() }
    }
    .sheet(item: Binding(
      get: { features?.liveVoice?.presentation },
      set: { if $0 == nil { features?.liveVoice?.close() } }
    )) { presentation in
      if let features, let voice = features.liveVoice {
        switch presentation.content {
        case .call(let session):
          LiveVoiceView(
            access: voice, session: session, workModel: features.work, valuationActivities: features.valuationActivities
          )
        case .handoffs(let handoffs, let notice):
          LiveVoiceHandoffReviewView(
            handoffs: handoffs, notice: notice, features: features, capabilities: model.capabilities
          )
        }
      }
    }
    .onChange(of: scenePhase) { _, phase in
      if phase == .background { features?.liveVoice?.close() }
    }
    .onDisappear {
      features?.liveVoice?.close()
      features?.valuationActivities?.stopMonitoring()
    }
  }
}

struct AccountToolbarButton: View {
  let model: AppModel
  let openSettings: () -> Void

  var body: some View {
    if let profile = model.profile, profile.organisations.count > 1 {
      let name = model.activeOrganisationName ?? "Choose agency"
      Menu {
        Button("Account settings", systemImage: "gearshape", action: openSettings)
        Section("Agency") {
          ForEach(profile.organisations) { organisation in
            Button {
              Task { await model.selectOrganisation(organisation.id) }
            } label: {
              if organisation.id == profile.organisationId {
                Label(organisation.name, systemImage: "checkmark")
              } else {
                Text(organisation.name)
              }
            }
          }
        }
      } label: {
        HStack(spacing: 5) {
          Image(systemName: "person.crop.circle")
          Text(name)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .frame(maxWidth: 65)
        }
      }
      .accessibilityLabel("Account and agency")
      .accessibilityValue(name)
      .accessibilityIdentifier("account.organisation-menu")
    } else {
      Button("Account settings", systemImage: "person.crop.circle", action: openSettings)
        .accessibilityIdentifier("account.settings")
    }
  }
}

private struct UnavailableAccountView: View {
  @Bindable var model: AppModel

  var body: some View {
    ContentUnavailableView {
      Label("Reagent is unavailable", systemImage: "wifi.exclamationmark")
    } description: {
      Text(model.errorMessage ?? "The account could not be opened.")
    } actions: {
      Button("Try again") { Task { await model.retry() } }
        .officeProminentAction()
      if model.canAttemptAccountActions {
        Button("Sign out") { Task { await model.signOut() } }
          .buttonStyle(.bordered)
      }
    }
    .accessibilityIdentifier("account.unavailable")
  }
}
