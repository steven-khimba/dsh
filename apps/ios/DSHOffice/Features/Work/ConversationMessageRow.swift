import SwiftUI

struct ConversationWorkingStatus: View {
    let isStopping: Bool
    let turn: ConversationActiveTurn?

    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(ChatAppearance.divider).frame(height: 1).accessibilityHidden(true)
            HStack(spacing: 8) {
                Image(systemName: "waveform.path")
                    .foregroundStyle(OfficeTheme.accent)
                    .accessibilityHidden(true)
                Text(isStopping ? "Stopping response…" : "Reagent is working")
                if let turn, turn.isValid, turn.startedAt > 0 {
                    let start = Date(timeIntervalSince1970: turn.startedAt / 1000)
                    if start <= .now {
                        Text(start, style: .timer).monospacedDigit()
                            .layoutPriority(1)
                            .accessibilityLabel("Elapsed time")
                            .accessibilityValue(Text(start, style: .timer))
                    }
                }
                Spacer(minLength: 0)
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(OfficeTheme.secondaryText)
            .padding(.vertical, 7)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("work.conversation.working")
        }
        .frame(maxWidth: ChatAppearance.readingWidth)
        .padding(.horizontal, ChatAppearance.pageMargin)
        .frame(maxWidth: .infinity)
        .background(ChatAppearance.canvas)
    }
}

struct ConversationMessageRow: View {
    let role: TimelineRole
    let text: String
    let time: Double?
    let attachments: [TimelineAttachment]
    let textTruncated: Bool
    let voiceTranscriptIncomplete: Bool
    let captureMessage: (() -> Void)?
    let webURL: URL?

    private var isUser: Bool { role == .user }

    var body: some View {
        let brief = isUser && !textTruncated ? ConversationValuationBrief(message: text) : nil
        let isBubble = isUser && brief == nil
        VStack(alignment: isBubble ? .trailing : .leading, spacing: 1) {
            message(brief: brief)
                .padding(.horizontal, isUser ? 14 : 0)
                .padding(.vertical, isUser ? 10 : 0)
                .background(isBubble ? ChatAppearance.bubble : (isUser ? ChatAppearance.surface : .clear),
                            in: RoundedRectangle(cornerRadius: isBubble ? 18 : OfficeTheme.controlRadius))
            messageActions
        }
        .padding(.leading, isBubble ? 42 : 0)
        .frame(maxWidth: .infinity, alignment: isBubble ? .trailing : .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(isUser ? "You" : "Reagent")
        .accessibilityHint(isUser ? timestamp.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? "" : "")
    }

    private var timestamp: Date? {
        time.flatMap { $0.isFinite && $0 > 0 ? Date(timeIntervalSince1970: $0 / 1000) : nil }
    }

    @ViewBuilder private var messageActions: some View {
        HStack(spacing: 0) {
            if !isUser, !text.isEmpty {
                Button {
                    UIPasteboard.general.string = text
                } label: {
                    messageActionIcon("document.on.document")
                }
                .buttonStyle(.plain)
                .accessibilityLabel(textTruncated || voiceTranscriptIncomplete ? "Copy reply excerpt" : "Copy reply")
                .accessibilityIdentifier("work.conversation.copyReply")
            }
            if let captureMessage {
                Button(action: captureMessage) {
                    messageActionIcon("checkmark.circle")
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Add to To-Do")
                .accessibilityHint("Creates a to-do linked to this exact message")
            }
            if !isUser, let timestamp {
                Text(timestamp.formatted(date: .omitted, time: .shortened))
                    .font(.caption)
                    .foregroundStyle(OfficeTheme.secondaryText)
                    .padding(.leading, 6)
                    .accessibilityLabel(timestamp.formatted(date: .abbreviated, time: .shortened))
            }
        }
    }

    private func messageActionIcon(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.subheadline)
            .foregroundStyle(OfficeTheme.secondaryText)
            .frame(width: OfficeTheme.minimumTarget, height: OfficeTheme.minimumTarget)
            .contentShape(Rectangle())
    }

    private func message(brief: ConversationValuationBrief?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if !text.isEmpty {
                if role == .assistant {
                    ConversationAssistantMessage(text: text)
                } else if let brief {
                    ConversationValuationBriefView(brief: brief, originalRequest: text)
                } else {
                    Text(text).textSelection(.enabled)
                }
            }
            if voiceTranscriptIncomplete {
                Text("Incomplete voice segment").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
            }
            ForEach(attachments) { attachment in
                Label {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(attachment.name ?? (attachment.kind == "image" ? "Image" : "File"))
                        Text(attachmentDetail(attachment))
                            .font(.caption)
                            .foregroundStyle(OfficeTheme.secondaryText)
                    }
                } icon: {
                    Image(systemName: attachment.kind == "image" ? "photo" : "doc")
                }
                .accessibilityHint("Reference \(attachment.id)")
            }
            if let webURL, textTruncated || !attachments.isEmpty {
                ConversationWebLink(url: webURL)
            } else if textTruncated {
                Text("Message excerpt").font(.caption).foregroundStyle(OfficeTheme.secondaryText)
            }
        }
        .foregroundStyle(OfficeTheme.primaryText)
    }

    private func attachmentDetail(_ attachment: TimelineAttachment) -> String {
        let size = attachment.bytes.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) }
        return [attachment.mediaType, size].compactMap(\.self).joined(separator: " · ")
    }
}
