import SwiftUI
import UIKit

struct ApprovalsView: View {
    @Bindable var store: BotArkStore

    private var useDecisions: Bool { store.supportsDecisionInbox }
    private var standaloneApprovals: [PendingApprovalItem] {
        useDecisions ? store.standalonePendingApprovals : []
    }
    private var visibleCount: Int {
        useDecisions ? store.inboxBadgeCount : store.pendingApprovals.count
    }
    private var hasContent: Bool {
        if useDecisions {
            return !store.pendingDecisions.isEmpty || !standaloneApprovals.isEmpty || !store.decisionFeedback.isEmpty
        }
        return !store.pendingApprovals.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(useDecisions ? String(localized: "Decision Inbox") : String(localized: "Approvals"))
                    .font(ArkFont.bold(19))
                    .tracking(-0.4)
                if visibleCount > 0 {
                    Text("\(visibleCount)")
                        .font(ArkFont.mono(11))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(ArkTheme.amber, in: Capsule())
                }
                Spacer()
            }
            .padding(.horizontal, 18)
            .padding(.top, 10)
            .padding(.bottom, 12)

            if !hasContent {
                VStack(spacing: 10) {
                    Image(systemName: "checkmark.shield")
                        .font(.system(size: 34, weight: .light))
                        .foregroundStyle(.tertiary)
                    Text(useDecisions ? String(localized: "No Pending Decisions") : String(localized: "No Pending Approvals"))
                        .font(ArkFont.medium(14))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.bottom, 70)
            } else {
                ScrollView {
                    LazyVStack(spacing: 11) {
                        if useDecisions {
                            ForEach(store.pendingDecisions) { decision in
                                decisionCard(decision)
                            }
                            ForEach(feedbackOnlyEntries, id: \.0) { entry in
                                feedbackCard(id: entry.0, feedback: entry.1)
                            }
                            ForEach(standaloneApprovals) { item in
                                approvalCard(item)
                            }
                        } else {
                            ForEach(store.pendingApprovals) { item in
                                approvalCard(item)
                            }
                        }
                    }
                    .padding(.horizontal, 18)
                    .padding(.bottom, 86)
                }
            }
        }
        .background(ArkTheme.canvas.ignoresSafeArea())
    }

    private var feedbackOnlyEntries: [(String, DecisionCardFeedback)] {
        let pendingIds = Set(store.pendingDecisions.map(\.id))
        return store.decisionFeedback
            .filter { !pendingIds.contains($0.key) }
            .sorted { $0.key < $1.key }
    }

    @ViewBuilder
    private func decisionCard(_ decision: SyncedDecision) -> some View {
        let isBusy = store.decidingDecisionIds.contains(decision.id)
        let feedback = store.decisionFeedback[decision.id]
        let platform = decision.platform ?? (decision.source == "hermes" ? .hermes : .metaMuse)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                PlatformIconView(platform: platform, size: 17)
                Text(store.botName(for: decision))
                    .font(ArkFont.semibold(13))
                Text(decision.sourceBadge)
                    .font(ArkFont.medium(10))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(ArkTheme.subtleFill, in: Capsule())
                Spacer()
                Text(elapsedLabel(sinceMs: decision.createdAt))
                    .font(ArkFont.mono(10.5))
                    .foregroundStyle(.tertiary)
            }

            Text(decision.title)
                .font(ArkFont.semibold(14))

            if let detail = decision.detail, !detail.isEmpty {
                Text(detail)
                    .font(ArkFont.mono(11))
                    .foregroundStyle(.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if let feedback {
                feedbackBanner(feedback)
            }

            if !decision.options.isEmpty {
                HStack(spacing: 7) {
                    ForEach(decision.options) { option in
                        decisionOptionButton(decision: decision, option: option, isBusy: isBusy)
                    }
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
    }

    private func decisionOptionButton(decision: SyncedDecision, option: SyncedDecisionOption, isBusy: Bool) -> some View {
        let style = option.style ?? "default"
        let fill: Color = style == "primary" ? ArkTheme.ink : style == "danger" ? ArkTheme.rose.opacity(0.10) : ArkTheme.subtleFill
        let fg: Color = style == "primary" ? ArkTheme.onInk : style == "danger" ? ArkTheme.rose : .primary

        return Button {
            guard !isBusy else { return }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            Task { await store.decideDecision(decision, option: option) }
        } label: {
            HStack(spacing: 5) {
                if isBusy && style == "primary" {
                    ProgressView()
                        .controlSize(.mini)
                }
                Text(option.displayLabel)
                    .font(ArkFont.semibold(11.5))
                    .lineLimit(1)
            }
            .foregroundStyle(fg)
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(fill, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .opacity(isBusy ? 0.55 : 1)
    }

    @ViewBuilder
    private func feedbackBanner(_ feedback: DecisionCardFeedback) -> some View {
        switch feedback {
        case .resolved(let optionLabel):
            Label(
                String.localizedStringWithFormat(String(localized: "Resolved · %@"), optionLabel),
                systemImage: "checkmark.circle.fill"
            )
            .font(ArkFont.medium(11.5))
            .foregroundStyle(.green)
        case .alreadyResolved:
            Label(String(localized: "Already resolved"), systemImage: "checkmark.circle")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.secondary)
        case .expired:
            Label(String(localized: "Expired"), systemImage: "clock")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(.secondary)
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(ArkFont.medium(11.5))
                .foregroundStyle(ArkTheme.rose)
        }
    }

    private func feedbackCard(id: String, feedback: DecisionCardFeedback) -> some View {
        HStack(spacing: 8) {
            feedbackBanner(feedback)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .id(id)
    }

    private func elapsedLabel(sinceMs: Double) -> String {
        guard sinceMs > 0 else { return "" }
        let seconds = max(0, Date().timeIntervalSince1970 - sinceMs / 1000)
        if seconds < 45 { return String(localized: "just now") }
        if seconds < 3600 { return String.localizedStringWithFormat(String(localized: "%lldm ago"), Int(seconds / 60)) }
        if seconds < 86_400 { return String.localizedStringWithFormat(String(localized: "%lldh ago"), Int(seconds / 3600)) }
        return String.localizedStringWithFormat(String(localized: "%lldd ago"), Int(seconds / 86_400))
    }

    private func approvalCard(_ item: PendingApprovalItem) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                PlatformIconView(platform: item.platformId, size: 17)
                Text(item.botName)
                    .font(ArkFont.semibold(13))
                PlatformBadgePill(platform: item.platformId)
                Spacer()
                if let host = item.approval.host, !host.isEmpty {
                    Text(host)
                        .font(ArkFont.mono(10.5))
                        .foregroundStyle(.tertiary)
                }
            }

            Text(item.approval.title)
                .font(ArkFont.semibold(14))

            if let detail = item.approval.detail, !detail.isEmpty {
                Text(detail)
                    .font(ArkFont.mono(11))
                    .foregroundStyle(.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            HStack(spacing: 7) {
                pillButton(String(localized: "Allow"), fill: ArkTheme.ink, fg: ArkTheme.onInk) { decide(item, decision: "allow_once") }
                pillButton(String(localized: "This Session"), fill: ArkTheme.subtleFill, fg: .primary) { decide(item, decision: "allow_session") }
                pillButton(String(localized: "Always"), fill: ArkTheme.subtleFill, fg: .primary) { decide(item, decision: "allow_always") }
                Spacer()
                pillButton(String(localized: "Deny"), fill: ArkTheme.rose.opacity(0.10), fg: ArkTheme.rose) { decide(item, decision: "deny") }
            }
        }
        .padding(14)
        .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
        )
        .shadow(color: ArkTheme.cardShadow, radius: 10, y: 4)
    }

    private func pillButton(_ label: String, fill: Color, fg: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(ArkFont.semibold(11.5))
                .foregroundStyle(fg)
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(fill, in: Capsule())
        }
        .buttonStyle(.plain)
    }

    private func decide(_ item: PendingApprovalItem, decision: String) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await store.decideApproval(item: item, decision: decision) }
    }
}
