import SwiftUI

struct AccountSettingsView: View {
  @Bindable var model: AppModel
  @Environment(\.dismiss) private var dismiss
  @State private var devices: [NativeDeviceSession] = []
  @State private var isLoadingDevices = true
  @State private var deviceError: String?
  @State private var revokingDeviceID: String?

  var body: some View {
    NavigationStack {
      Form {
        if model.isDemo, let user = model.profile?.user {
          Section("Demo profile") {
            if let name = user.name { Text(name) }
            Text(user.email).foregroundStyle(OfficeTheme.secondaryText)
            if let agency = model.activeOrganisationName {
              LabeledContent("Agency", value: agency)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Agency")
                .accessibilityValue(agency)
                .accessibilityIdentifier("account.demo.agency")
            }
          }
        } else {
          accountSections
        }

        Section {
          Button("Sign out", role: .destructive) {
            dismiss()
            Task { await model.signOut() }
          }
          .accessibilityIdentifier("account.sign-out")
        }
      }
      .scrollContentBackground(.hidden)
      .background(OfficeTheme.canvas)
      .navigationTitle("Account")
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
      .task { if !model.isDemo { await loadDevices() } }
    }
  }

  @ViewBuilder
  private var accountSections: some View {
    Section("Appearance") {
      Picker("Appearance", selection: appearanceBinding) {
        ForEach(AppearancePreference.allCases, id: \.self) { appearance in
          Text(label(for: appearance)).tag(appearance)
        }
      }
      .disabled(model.isSavingAppearance)

      if model.isSavingAppearance {
        ProgressView("Saving appearance…")
      }
      if let errorMessage = model.errorMessage {
        Text(errorMessage)
          .foregroundStyle(.red)
      }
    }

    Section("Signed-in devices") {
      if isLoadingDevices {
        ProgressView("Loading devices…")
      } else if let deviceError {
        Text(deviceError)
          .foregroundStyle(.red)
        Button("Try again") { Task { await loadDevices() } }
      } else {
        ForEach(devices) { device in
          deviceRow(device)
        }
      }
    }
  }

  private var appearanceBinding: Binding<AppearancePreference> {
    Binding(
      get: { model.appearance },
      set: { appearance in Task { await model.saveAppearance(appearance) } }
    )
  }

  @ViewBuilder
  private func deviceRow(_ device: NativeDeviceSession) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Label(device.current ? "This iPhone" : "iPhone session", systemImage: "iphone")
        Spacer()
        if device.current {
          Text("Current")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
        }
      }
      Text("Last used \(date(device.lastUsedAt).formatted(date: .abbreviated, time: .shortened))")
        .font(.caption)
        .foregroundStyle(.secondary)
      if !device.current {
        Button("Revoke access", role: .destructive) {
          Task { await revoke(device) }
        }
        .disabled(revokingDeviceID != nil)
      }
      if revokingDeviceID == device.id {
        ProgressView("Revoking…")
          .font(.caption)
      }
    }
    .padding(.vertical, 2)
  }

  private func label(for appearance: AppearancePreference) -> String {
    switch appearance {
    case .system: "System"
    case .light: "Light"
    case .dark: "Dark"
    }
  }

  private func date(_ timestamp: Int64) -> Date {
    Date(timeIntervalSince1970: TimeInterval(timestamp))
  }

  private func loadDevices() async {
    isLoadingDevices = true
    deviceError = nil
    do {
      devices = try await model.deviceSessions()
    } catch {
      deviceError = "The device list could not be loaded."
    }
    isLoadingDevices = false
  }

  private func revoke(_ device: NativeDeviceSession) async {
    revokingDeviceID = device.id
    deviceError = nil
    do {
      try await model.revokeDevice(device)
      devices.removeAll(where: { $0.id == device.id })
    } catch {
      deviceError = "That device could not be revoked."
    }
    revokingDeviceID = nil
  }
}
