import SwiftUI

struct SignInView: View {
  @Bindable var model: AppModel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ScaledMetric(relativeTo: .largeTitle) private var titleSize = 49.0
  @State private var appeared = false

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 28) {
        introduction
          .offset(y: appeared || reduceMotion ? 0 : 8)
        signInActions
      }
      .padding(OfficeTheme.pageMargin)
      .padding(.top, 12)
      .frame(maxWidth: 520)
      .frame(maxWidth: .infinity)
    }
    .onAppear {
      guard !appeared else { return }
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.28)) { appeared = true }
    }
  }

  private var introduction: some View {
    OfficeMasthead {
      Text("Reagent")
        .font(OfficeTheme.editorialTitle(size: titleSize))
        .foregroundStyle(.white)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityAddTraits(.isHeader)
      Text(model.isDemo ? "Your demo workspace" : "Your agency workspace")
        .font(.body)
        .foregroundStyle(OfficeTheme.onInk)
    }
  }

  private var signInActions: some View {
    VStack(alignment: .leading, spacing: 14) {
      if model.pendingInvitation != nil {
        Label("Agency invitation ready", systemImage: "envelope.open")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(OfficeTheme.accent)
          .accessibilityIdentifier("account.invitation-ready")
      }
      Button {
        Task { await model.signIn() }
      } label: {
        Text(model.isDemo ? "Continue as Steven Kearney" : "Continue with Google")
          .font(.body.weight(.semibold))
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
          .frame(maxWidth: .infinity, minHeight: 52)
      }
      .buttonStyle(SignInButtonStyle())
      .accessibilityIdentifier(model.isDemo ? "account.sign-in-demo" : "account.sign-in-google")
      if let error = model.errorMessage {
        Label(error, systemImage: "exclamationmark.circle")
          .font(.footnote)
          .foregroundStyle(OfficeTheme.primaryText)
          .accessibilityIdentifier("account.sign-in-error")
      }
      Text(model.isDemo ? "Coonan Property · Sample data" : "Use the Google account on your agency invitation.")
        .font(.footnote)
        .foregroundStyle(OfficeTheme.secondaryText)
    }
  }
}

private struct SignInButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .foregroundStyle(.white)
      .background(
        configuration.isPressed ? OfficeTheme.ink : OfficeTheme.actionFill,
        in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
      )
  }
}
