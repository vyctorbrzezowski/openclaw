import Foundation
import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import UIKit

private enum R3AvatarMark {
    static let inlineIdentity: StaticString = "11.bytes.inlineIdentity"
    static let inlineRoster: StaticString = "11.bytes.inlineRoster"
    static let invalidImage: StaticString = "11.invalidImage"
    static let noBytes: StaticString = "11.noBytes"
}

struct IOSAgentAvatarRequest: Hashable {
    struct Entry: Hashable {
        let agentID: String
        let source: String?
        /// A roster rename can change the resolved identity, so it invalidates the cached one.
        let rosterName: String?
    }

    let ownerID: String
    let isConnected: Bool
    let authority: GatewayConnectConfig.ControlUIInputs?
    let entries: [Entry]
}

/// One `agent.identity.get` answer, kept until its roster entry changes or the agent leaves.
struct IOSResolvedAgentIdentity: Equatable {
    let entry: IOSAgentAvatarRequest.Entry
    let name: String?
    let avatarSource: String?
}

/// The last known agents of one Gateway owner, so a cold start draws the agent's name and avatar
/// from its first frame instead of a placeholder that the network answer then replaces.
struct IOSCachedAgentIdentities {
    let ownerID: String
    let agents: [OpenClawChatCachedAgentIdentity]
    let images: [String: UIImage]

    var defaultAgentID: String? {
        self.agents.first(where: \.isDefault)?.agentID
    }

    func agent(_ agentID: String) -> OpenClawChatCachedAgentIdentity? {
        self.agents.first { $0.agentID == agentID }
    }
}

extension IOSCachedAgentIdentities {
    init(ownerID: String, agents: [OpenClawChatCachedAgentIdentity]) {
        self.ownerID = ownerID
        self.agents = agents
        self.images = agents.reduce(into: [:]) { images, agent in
            if let data = agent.avatar, let image = AgentIdentityPresentation.image(data: data) {
                images[agent.agentID] = image
            }
        }
    }
}

extension NodeAppModel {
    var agentAvatarRequest: IOSAgentAvatarRequest {
        IOSAgentAvatarRequest(
            ownerID: self.chatViewModelOwnerID,
            isConnected: self.isOperatorGatewayConnected,
            authority: self.activeGatewayConnectConfig?.controlUIInputs,
            entries: self.gatewayAgents.filter(\.isSelectableAgent).map { agent in
                .init(
                    agentID: agent.id,
                    source: AgentIdentityPresentation.imageSource(identity: agent.identity),
                    rosterName: agent.name)
            })
    }

    /// Read on first use per Gateway owner: views ask for it while drawing the first frame.
    var cachedAgentIdentities: IOSCachedAgentIdentities {
        let ownerID = self.chatViewModelOwnerID
        if let memo = self.cachedAgentIdentitiesMemo, memo.ownerID == ownerID { return memo }
        let store = self.makeChatOfflineStore(site: 7)
        let agents: [OpenClawChatCachedAgentIdentity]
        if let store {
            let span = R3Perf.begin("db.readAgentIdentities")
            if span != 0 {
                R3Perf.event("db.identity.inBody", span, value: IOSR3BodyRead.active ? 1 : 0)
                R3Perf.event("db.identity.isMain", span, value: Thread.isMainThread ? 1 : 0)
            }
            agents = store.loadAgentIdentities()
            R3Perf.end("db.readAgentIdentities", span)
        } else {
            agents = []
        }
        let memo = IOSCachedAgentIdentities(ownerID: ownerID, agents: agents)
        self.cachedAgentIdentitiesMemo = memo
        return memo
    }

    /// Selectable agents to draw: the live roster, or the last known one until `agents.list` answers.
    var displayAgents: [AgentSummary] {
        guard self.gatewayAgents.isEmpty else { return self.gatewayAgents.filter(\.isSelectableAgent) }
        return self.cachedAgentIdentities.agents.map { agent in
            AgentSummary(
                id: agent.agentID,
                name: agent.rosterName,
                identity: agent.emoji.map { ["emoji": AnyCodable($0)] })
        }
    }

    /// The live portrait once this connection resolved it; until then the last known one.
    func agentAvatarImage(for agentID: String) -> UIImage? {
        let live = self.loadedAgentAvatarRequest == self.agentAvatarRequest ? self.agentAvatarImages[agentID] : nil
        if live != nil || self.hasResolvedAgentAvatar(for: agentID) { return live }
        return self.cachedAgentIdentities.images[agentID]
    }

    func hasResolvedAgentAvatar(for agentID: String) -> Bool {
        let request = self.agentAvatarRequest
        return request.isConnected && self.loadedAgentAvatarRequest == request && self.resolvedAgentAvatarIDs
            .contains(agentID)
    }

    /// Whether the avatar slot can draw this agent now: resolved live, or known from the last launch.
    func knowsAgentAvatar(for agentID: String) -> Bool {
        self.hasResolvedAgentAvatar(for: agentID) || self.cachedAgentIdentities.agent(agentID) != nil
    }

    /// The resolved identity name, kept across refreshes so chat never flickers back to the
    /// roster name; another Gateway owner never sees it. Until it resolves, the last known one.
    func agentIdentityName(for agentID: String) -> String? {
        let agentID = agentID.trimmingCharacters(in: .whitespacesAndNewlines)
        if self.agentIdentitiesOwnerID == self.chatViewModelOwnerID,
           let resolved = self.agentIdentities[agentID]
        {
            return resolved.name
        }
        return self.cachedAgentIdentities.agent(agentID)?.identityName
    }

    /// web `normalizeAssistantIdentity` name, except the Gateway's placeholder ("Assistant"):
    /// it is not an identity, and the roster name or id says more.
    nonisolated static func identityChatName(_ identity: AgentIdentityResult) -> String? {
        identity.namesource == "default" ? nil : identity.name?.trimmedNonEmpty
    }

    private nonisolated static func loadAvatarEntry(
        _ entry: IOSAgentAvatarRequest.Entry,
        cached: IOSResolvedAgentIdentity?,
        route: GatewayNodeSessionRoute?,
        gateway: GatewayNodeSession,
        loader: IOSSourceResourceLoader) async -> (String, IOSResolvedAgentIdentity?, Data?, UInt64)
    {
        // Chat names the agent by its resolved identity, and the roster may omit
        // workspace identity images; resolve it as desktop and web do, once per entry.
        var resolved = cached
        var receipt: UInt64 = 0
        if resolved == nil, let route,
           let data = try? await gateway.request(
               OpenClawChatGatewayRequests.agentIdentity(agentID: entry.agentID), ifCurrentRoute: route)
        {
            // Start at delivery to the app, not after decoding a potentially large inline portrait.
            receipt = R3Perf.begin("11.identityToPublication")
            if let identity = try? JSONDecoder().decode(AgentIdentityResult.self, from: data),
               identity.agentid == entry.agentID
            {
                resolved = IOSResolvedAgentIdentity(
                    entry: entry,
                    name: NodeAppModel.identityChatName(identity),
                    avatarSource: OpenClawChatAgentChoice(id: entry.agentID, avatar: identity.avatar)
                        .avatar)
            } else if receipt != 0 {
                R3Perf.event("11.invalidIdentity", receipt)
                R3Perf.end("11.identityToPublication", receipt)
                receipt = 0
            }
        } else if cached != nil {
            R3Perf.count("avatar.identity.cached")
        }
        let fresh = cached == nil ? resolved : nil
        guard let source = entry.source ?? resolved?.avatarSource, !Task.isCancelled else {
            return (entry.agentID, fresh, nil, receipt)
        }
        if let data = OpenClawSidebarAgentAvatarSource.inlineData(source) {
            // The wire bytes were already in the identity response (or the earlier roster).
            // This mark is decoded image bytes available, not another network arrival.
            if receipt != 0 {
                R3Perf.event(
                    entry.source == nil ? R3AvatarMark.inlineIdentity : R3AvatarMark.inlineRoster,
                    receipt,
                    value: data.count)
            }
            return (entry.agentID, fresh, data, receipt)
        }
        guard let route else { return (entry.agentID, fresh, nil, receipt) }
        let data = await loader.loadAgentAvatar(source, ifCurrentRoute: route, receipt: receipt)
        return (entry.agentID, fresh, data, receipt)
    }

    func refreshAgentAvatars(_ request: IOSAgentAvatarRequest) async {
        guard request == self.agentAvatarRequest, !Task.isCancelled else { return }
        self.agentAvatarImages = [:]
        self.resolvedAgentAvatarIDs = []
        self.loadedAgentAvatarRequest = request
        // Names stay until replacements arrive; only agents that left the roster lose theirs.
        if self.agentIdentitiesOwnerID != request.ownerID {
            self.agentIdentities = [:]
            self.agentIdentitiesOwnerID = request.ownerID
        }
        let rosterIDs = Set(request.entries.map(\.agentID))
        self.agentIdentities = self.agentIdentities.filter { rosterIDs.contains($0.key) }
        let known = self.agentIdentities
        let loader = IOSSourceResourceLoader(gateway: self.operatorSession) { [weak self] in
            guard let config = self?.activeGatewayConnectConfig else { return nil }
            return IOSMediaArtifactLoader.Connection(
                config: config,
                gatewayID: config.nodeOptions.deviceAuthGatewayID ?? config.effectiveStableID,
                customHeaders: GatewaySettingsStore.loadGatewayCustomHeaders(
                    gatewayStableID: config.effectiveStableID))
        }
        let gatewayID = self.chatTranscriptCacheGatewayID
        let route = if let gatewayID {
            await self.operatorSession.currentRoute(ifGatewayID: gatewayID)
        } else {
            nil as GatewayNodeSessionRoute?
        }
        let gateway = self.operatorSession
        await withTaskGroup(of: (String, IOSResolvedAgentIdentity?, Data?, UInt64).self) { group in
            for entry in request.entries {
                let cached = known[entry.agentID].flatMap { $0.entry == entry ? $0 : nil }
                group.addTask {
                    await Self.loadAvatarEntry(entry, cached: cached, route: route, gateway: gateway, loader: loader)
                }
            }
            var discarding = false
            for await (agentID, identity, data, receipt) in group {
                if receipt != 0 { R3Perf.event("11.main.begin", receipt) }
                // A stale group still drains; close each outstanding receipt without claiming a publication.
                if !discarding, Task.isCancelled || request != self.agentAvatarRequest {
                    discarding = true
                    group.cancelAll()
                    if !R3Perf.enabled { return }
                }
                if discarding {
                    if receipt != 0 {
                        R3Perf.event("11.main.end", receipt)
                        R3Perf.event("11.discarded", receipt)
                        R3Perf.end("11.identityToPublication", receipt)
                    }
                    continue
                }
                if let identity {
                    self.agentIdentities[agentID] = identity
                }
                let image = data.flatMap { AgentIdentityPresentation.image(data: $0) }
                if let image { self.agentAvatarImages[agentID] = image }
                self.resolvedAgentAvatarIDs.insert(agentID)
                if receipt != 0 {
                    R3Perf.event("11.main.end", receipt)
                    if image != nil {
                        R3Perf.event("11.published", receipt)
                    } else {
                        R3Perf.event(data == nil ? R3AvatarMark.noBytes : R3AvatarMark.invalidImage, receipt)
                    }
                    R3Perf.end("11.identityToPublication", receipt)
                }
            }
        }
        guard !Task.isCancelled, request == self.agentAvatarRequest else { return }
        self.refreshShareRecentAgentLook()
        if request.isConnected, route != nil, !request.entries.isEmpty, let store = self.makeChatOfflineStore(site: 8),
           GatewayStableIdentifier.matches(store.gatewayID, gatewayID)
        {
            let previous = self.cachedAgentIdentities
            var images: [String: UIImage] = [:]
            let identities = request.entries.map { entry in
                let emoji = self.gatewayAgents.first { $0.id == entry.agentID }?.identity?["emoji"]?.value as? String
                // A portrait that failed to load this time keeps its last known image.
                let source = entry.source ?? self.agentIdentities[entry.agentID]?.avatarSource
                let avatar: Data?
                if let live = self.agentAvatarImages[entry.agentID],
                   let encoded = AgentIdentityPresentation.pngData(live)
                {
                    avatar = encoded
                    images[entry.agentID] = live
                } else if source != nil {
                    avatar = previous.agent(entry.agentID)?.avatar
                    images[entry.agentID] = previous.images[entry.agentID]
                } else {
                    avatar = nil
                }
                return OpenClawChatCachedAgentIdentity(
                    agentID: entry.agentID,
                    rosterName: entry.rosterName,
                    identityName: self.agentIdentities[entry.agentID]?.name,
                    emoji: emoji,
                    isDefault: entry.agentID == self.gatewayDefaultAgentId,
                    avatar: avatar)
            }
            self.cachedAgentIdentitiesMemo = IOSCachedAgentIdentities(
                ownerID: request.ownerID, agents: identities, images: images)
            await store.storeAgentIdentities(identities)
        }
        self.updateShareRelayRouteIfConfigured()
        self.chatPresentation.sync(appModel: self)
    }
}
