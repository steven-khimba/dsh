import SwiftUI

struct LiveVoiceValuationAnswer: Codable, Equatable {
    let id: String
    let selected: [String]
    let custom: String?
}

struct LiveVoiceValuationQuestionBatch: Decodable, Hashable {
    struct Question: Decodable, Identifiable, Hashable {
        struct Option: Decodable, Hashable {
            let label: String
        }

        let id: String
        let question: String
        let options: [Option]?
        let multiSelect: Bool?

        var labels: [String] { options?.map(\.label) ?? [] }

        func accepts(_ answer: LiveVoiceValuationAnswer) -> Bool {
            guard answer.id == id, Set(answer.selected).count == answer.selected.count,
                  answer.selected.allSatisfy(labels.contains) else { return false }
            if let custom = answer.custom {
                guard !custom.isEmpty, custom.utf16.count <= 500,
                      custom.rangeOfCharacter(from: .controlCharacters) == nil else { return false }
            }
            let answerCount = answer.selected.count + (answer.custom == nil ? 0 : 1)
            return answerCount > 0 && (multiSelect == true || answerCount == 1)
        }
    }

    let batchId: String
    let items: [Question]

    enum CodingKeys: CodingKey { case batchId, items }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        batchId = try values.decode(String.self, forKey: .batchId)
        items = try values.decode([Question].self, forKey: .items)
        guard Self.displayable(batchId, limit: 256), (1...3).contains(items.count),
              Set(items.map(\.id)).count == items.count, items.allSatisfy({ item in
                  Self.displayable(item.id, limit: 100) && Self.displayable(item.question, limit: 400)
                      && item.labels.count <= 8 && Set(item.labels).count == item.labels.count
                      && item.labels.allSatisfy { Self.displayable($0, limit: 120) }
              }) else {
            throw DecodingError.dataCorruptedError(
                forKey: .items, in: values, debugDescription: "Invalid valuation questions"
            )
        }
    }

    func accepts(_ answers: [LiveVoiceValuationAnswer]) -> Bool {
        answers.count == items.count && items.allSatisfy { question in
            let matching = answers.filter { $0.id == question.id }
            return matching.count == 1 && question.accepts(matching[0])
        }
    }

    private static func displayable(_ value: String, limit: Int) -> Bool {
        !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && value.utf16.count <= limit && value.rangeOfCharacter(from: .controlCharacters) == nil
    }
}

struct LiveVoiceValuationProgress: Decodable, Hashable {
    enum Research: String, Decodable {
        case running, completed, unavailable
    }

    let stepsCompleted: Int
    let stepsRunning: Int
    let research: Research?

    enum CodingKeys: CodingKey { case stepsCompleted, stepsRunning, research }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        stepsCompleted = try values.decode(Int.self, forKey: .stepsCompleted)
        stepsRunning = try values.decode(Int.self, forKey: .stepsRunning)
        research = try values.decodeIfPresent(Research.self, forKey: .research)
        guard stepsCompleted >= 0, stepsRunning >= 0 else {
            throw DecodingError.dataCorruptedError(
                forKey: .stepsCompleted, in: values, debugDescription: "Invalid valuation progress count"
            )
        }
    }
}

struct LiveVoiceValuationAnswerState {
    enum Submission: Equatable { case sending, accepted, failed(String) }

    private var conversationID: String?
    private var batchID: String?
    var submission: Submission?

    var isSubmitted: Bool { submission == .sending || submission == .accepted }

    mutating func update(job: LiveVoiceValuationJob?) {
        if conversationID != job?.conversationId { self = Self() }
        conversationID = job?.conversationId
        if let batch = job?.questions, batchID != batch.batchId {
            batchID = batch.batchId
            submission = nil
        }
    }

    mutating func accept(_ event: LiveVoiceServerEvent) {
        guard event.conversationId == conversationID, event.batchId == batchID,
              submission == .sending, let accepted = event.accepted else { return }
        submission = accepted ? .accepted : .failed("Couldn’t send the answers. Try again or open the chat.")
    }
}

struct LiveVoiceValuationQuestionCard: View {
    let batch: LiveVoiceValuationQuestionBatch
    let session: LiveVoiceSession
    @State private var selection: [String: Set<String>] = [:]
    @State private var written: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if session.isActive && session.state != .ending {
                if session.valuationAnswer.submission == .accepted {
                    Label("Answers sent", systemImage: "checkmark.circle")
                        .foregroundStyle(OfficeTheme.secondaryText)
                } else {
                    ForEach(batch.items) { item in question(item) }
                    if case let .failed(message) = session.valuationAnswer.submission {
                        Text(message).font(.subheadline).foregroundStyle(OfficeTheme.secondaryText)
                    }
                    Button {
                        session.answerValuation(batch, answers: answers)
                    } label: {
                        Label(
                            session.valuationAnswer.submission == .sending ? "Sending answers…" : "Send answers",
                            systemImage: "arrow.up.circle"
                        )
                        .frame(minHeight: OfficeTheme.minimumTarget)
                    }
                    .officeProminentAction()
                    .disabled(!session.canAnswerValuation || !batch.accepts(answers))
                    .accessibilityIdentifier("work.liveVoice.valuationAnswer")
                }
            }
        }
    }

    private func question(_ item: LiveVoiceValuationQuestionBatch.Question) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(item.question)
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            ForEach(item.labels, id: \.self) { label in
                let selected = selection[item.id]?.contains(label) == true
                Button {
                    toggle(label, in: item)
                } label: {
                    Label(label, systemImage: selected ? "checkmark.circle.fill" : "circle")
                        .frame(maxWidth: .infinity, minHeight: OfficeTheme.minimumTarget, alignment: .leading)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.bordered)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
            TextField(item.labels.isEmpty ? "Type an answer" : "Other answer", text: text(for: item))
                .textFieldStyle(.roundedBorder)
                .frame(minHeight: OfficeTheme.minimumTarget)
                .accessibilityLabel("Written answer for \(item.question)")
            if (written[item.id]?.utf16.count ?? 0) > 500 {
                Text("Use 500 characters or fewer.")
                    .font(.footnote).foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .disabled(session.valuationAnswer.isSubmitted)
    }

    private var answers: [LiveVoiceValuationAnswer] {
        batch.items.map { item in
            let text = written[item.id]?.trimmingCharacters(in: .whitespacesAndNewlines)
            return LiveVoiceValuationAnswer(
                id: item.id, selected: item.labels.filter { selection[item.id]?.contains($0) == true },
                custom: text?.isEmpty == false ? text : nil
            )
        }
    }

    private func text(for item: LiveVoiceValuationQuestionBatch.Question) -> Binding<String> {
        Binding(
            get: { written[item.id, default: ""] },
            set: { value in
                written[item.id] = value
                if item.multiSelect != true && !value.isEmpty { selection[item.id] = [] }
            }
        )
    }

    private func toggle(_ label: String, in item: LiveVoiceValuationQuestionBatch.Question) {
        var selected = selection[item.id, default: []]
        if selected.remove(label) == nil {
            if item.multiSelect != true {
                selected.removeAll()
                written[item.id] = nil
            }
            selected.insert(label)
        }
        selection[item.id] = selected
    }
}

struct LiveVoiceValuationProgressView: View {
    let progress: LiveVoiceValuationProgress

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if progress.stepsCompleted > 0 {
                LabeledContent("Steps finished", value: progress.stepsCompleted.formatted())
            }
            if progress.stepsRunning > 0 {
                LabeledContent("Steps in progress", value: progress.stepsRunning.formatted())
            }
            if let research = progress.research {
                LabeledContent("Comparable research", value: researchLabel(research))
            }
        }
        .font(.subheadline)
        .foregroundStyle(OfficeTheme.secondaryText)
    }

    private func researchLabel(_ research: LiveVoiceValuationProgress.Research) -> String {
        switch research {
        case .running: "Running"
        case .completed: "Completed"
        case .unavailable: "Unavailable"
        }
    }
}
