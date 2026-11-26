import SwiftUI

struct TodoCreateBar: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @AccessibilityFocusState(for: .voiceOver) private var recoveryFocused: Bool
    @Bindable var model: TodoModel

    var body: some View {
        VStack(spacing: 8) {
            if let pending = model.pendingCreate {
                pendingCreateView(pending)
            } else if !model.archived {
                newTodoEditor
            }
            if let error = createError, model.pendingCreate != nil || !model.archived {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let error = model.createRecoveryError, model.pendingCreate == nil, !model.archived {
                Text(error).font(.footnote).foregroundStyle(.red)
                Button("Check create recovery") { Task { await model.refreshCreateRecovery() } }
                    .frame(minHeight: OfficeTheme.minimumTarget)
            }
        }
        .padding(.horizontal, OfficeTheme.pageMargin)
        .padding(.vertical, 8)
        .onChange(of: model.pendingCreate?.requestID, initial: true) { _, requestID in
            recoveryFocused = requestID != nil
        }
        .onChange(of: createError) { _, error in
            if let error { AccessibilityNotification.Announcement(error).post() }
        }
    }

    @ViewBuilder
    private func pendingCreateView(_ pending: PendingTodoCreate) -> some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 10) {
                pendingCreateDescription(pending)
                HStack(spacing: 12) {
                    if pending.retryable { retryCreateButton }
                    Spacer(minLength: 0)
                    reviewedCreateMenu
                }
            }
            .padding(10)
            .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
        } else {
            HStack {
                pendingCreateDescription(pending)
                Spacer()
                if pending.retryable { retryCreateButton }
                reviewedCreateMenu
            }
            .padding(10)
            .background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    private func pendingCreateDescription(_ pending: PendingTodoCreate) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(pending.retryable ? "Create not confirmed" : "Create needs review")
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($recoveryFocused)
            Text(pending.title)
                .font(.caption)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var retryCreateButton: some View {
        Button {
            Task { await model.retryCreate() }
        } label: {
            Text("Retry same")
                .frame(minHeight: OfficeTheme.minimumTarget)
                .contentShape(Rectangle())
        }
        .disabled(model.creating)
    }

    private var reviewedCreateMenu: some View {
        Menu {
            Button("I reviewed the list") { Task { await model.discardPendingCreate() } }
        } label: {
            Label("More create options", systemImage: "ellipsis.circle")
                .labelStyle(.iconOnly)
                .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
        }
    }

    @ViewBuilder
    private var newTodoEditor: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 10) {
                newTodoTitleField
                addTodoButton
                    .officeProminentAction()
            }
        } else {
            HStack {
                newTodoTitleField
                addTodoButton
            }
        }
    }

    private var newTodoTitleField: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                TextField("Add a to-do…", text: $model.newTitle, axis: .vertical)
                    .textFieldStyle(.plain)
                    .lineLimit(1...4)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(10)
                    .background(OfficeTheme.surface, in: RoundedRectangle(cornerRadius: OfficeTheme.controlRadius))
                    .overlay {
                        RoundedRectangle(cornerRadius: OfficeTheme.controlRadius)
                            .strokeBorder(OfficeTheme.divider)
                            .allowsHitTesting(false)
                    }
            } else {
                TextField("Add a to-do…", text: $model.newTitle)
                    .textFieldStyle(.roundedBorder)
            }
        }
        .submitLabel(.done)
        .onSubmit { Task { await model.create() } }
        .accessibilityLabel("To-do title")
        .accessibilityIdentifier("todo.create.title")
    }

    private var addTodoButton: some View {
        Button { Task { await model.create() } } label: {
            Label(dynamicTypeSize.isAccessibilitySize ? "Add to-do" : "Add", systemImage: "plus")
                .frame(
                    maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : nil,
                    minHeight: OfficeTheme.minimumTarget
                )
                .contentShape(Rectangle())
        }
        .disabled(!model.canCreate(title: model.newTitle))
        .accessibilityIdentifier("todo.create.add")
    }

    private var createError: String? {
        if model.pendingCreate == nil, TodoModel.isCreateTitleTooLong(model.newTitle) {
            return TodoModel.createTitleLengthMessage
        }
        return model.createError
    }
}
