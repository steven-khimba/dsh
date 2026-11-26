import SwiftUI

struct OrganisationPickerView: View {
  @Bindable var model: AppModel

  var body: some View {
    NavigationStack {
      List(model.profile?.organisations ?? []) { organisation in
        Button {
          Task { await model.selectOrganisation(organisation.id) }
        } label: {
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(organisation.name)
                .foregroundStyle(OfficeTheme.primaryText)
              Text(organisation.role.rawValue.capitalized)
                .font(.caption)
                .foregroundStyle(OfficeTheme.secondaryText)
            }
            Spacer()
            Image(systemName: "chevron.right")
              .foregroundStyle(OfficeTheme.secondaryText)
          }
          .frame(minHeight: OfficeTheme.minimumTarget)
        }
        .accessibilityIdentifier("account.organisation.\(organisation.id)")
      }
      .officeList()
      .navigationTitle("Choose agency")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button("Sign out") { Task { await model.signOut() } }
        }
      }
    }
    .accessibilityIdentifier("account.organisation-picker")
  }
}
