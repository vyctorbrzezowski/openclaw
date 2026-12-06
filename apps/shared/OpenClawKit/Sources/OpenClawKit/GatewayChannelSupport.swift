import CryptoKit
import Foundation
import OpenClawProtocol

func gatewayIntValue(_ value: Any?) -> Int? {
    if let value = value as? Int {
        return value
    }
    if let value = value as? Int64 {
        return Int(exactly: value)
    }
    if let value = value as? Double {
        return Int(exactly: value)
    }
    if let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() {
        return Int(exactly: value.doubleValue)
    }
    if let value = value as? String {
        return Int(value.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    return nil
}

extension GatewayChannelActor {
    struct PendingRequest {
        let continuation: CheckedContinuation<ResponseFrame, Error>
        let reportSocketLoss: Bool
        var r3Interval: (name: StaticString, id: UInt64)?
        var timeoutTask: Task<Void, Never>?
        let transportLifetime = WebSocketRequestLifetime()
    }

    /// Protocol method names from the measured native flows, never runtime strings in telemetry.
    /// Unknown and plugin methods stay in one bucket, even if their names contain private data.
    private static let r3Labels: [String: StaticString] = [
        "agent.identity.get": "04.agent.identity.get",
        "agent.wait": "04.agent.wait",
        "agents.list": "04.agents.list",
        "agents.workspace.get": "04.agents.workspace.get",
        "agents.workspace.list": "04.agents.workspace.list",
        "approval.get": "04.approval.get",
        "approval.resolve": "04.approval.resolve",
        "artifacts.download": "04.artifacts.download",
        "artifacts.list": "04.artifacts.list",
        "chat.abort": "04.chat.abort",
        "chat.history": "04.chat.history",
        "chat.message.get": "04.chat.message.get",
        "chat.metadata": "04.chat.metadata",
        "chat.send": "04.chat.send",
        "commands.list": "04.commands.list",
        "config.get": "04.config.get",
        "controlUi.sessionPullRequests.subscribe": "04.controlUi.sessionPullRequests.subscribe",
        "cron.list": "04.cron.list",
        "cron.status": "04.cron.status",
        "fs.listDir": "04.fs.listDir",
        "health": "04.health",
        "mcp.authStatus": "04.mcp.authStatus",
        "models.list": "04.models.list",
        "node.list": "04.node.list",
        "progressCard.get": "04.progressCard.get",
        "question.get": "04.question.get",
        "question.list": "04.question.list",
        "question.resolve": "04.question.resolve",
        "session.reactions.list": "04.session.reactions.list",
        "session.reactions.set": "04.session.reactions.set",
        "sessions.branches.list": "04.sessions.branches.list",
        "sessions.branches.switch": "04.sessions.branches.switch",
        "sessions.catalog.archive": "04.sessions.catalog.archive",
        "sessions.catalog.list": "04.sessions.catalog.list",
        "sessions.compact": "04.sessions.compact",
        "sessions.create": "04.sessions.create",
        "sessions.delete": "04.sessions.delete",
        "sessions.fork": "04.sessions.fork",
        "sessions.groups.delete": "04.sessions.groups.delete",
        "sessions.groups.list": "04.sessions.groups.list",
        "sessions.groups.put": "04.sessions.groups.put",
        "sessions.groups.rename": "04.sessions.groups.rename",
        "sessions.groups.update": "04.sessions.groups.update",
        "sessions.list": "04.sessions.list",
        "sessions.messages.subscribe": "04.sessions.messages.subscribe",
        "sessions.messages.unsubscribe": "04.sessions.messages.unsubscribe",
        "sessions.observer.visibility": "04.sessions.observer.visibility",
        "sessions.patch": "04.sessions.patch",
        "sessions.patchMany": "04.sessions.patchMany",
        "sessions.preview": "04.sessions.preview",
        "sessions.reset": "04.sessions.reset",
        "sessions.rewind": "04.sessions.rewind",
        "sessions.search": "04.sessions.search",
        "sessions.subscribe": "04.sessions.subscribe",
        "sessions.unsubscribe": "04.sessions.unsubscribe",
        "skills.status": "04.skills.status",
        "system-presence": "04.system-presence",
        "tools.effective": "04.tools.effective",
        "users.prefs.get": "04.users.prefs.get",
        "users.prefs.set": "04.users.prefs.set",
        "users.self": "04.users.self",
        "voicewake.get": "04.voicewake.get",
        "worktrees.branches": "04.worktrees.branches",
    ]

    static func r3Method(_ method: String) -> StaticString {
        self.r3Labels[method] ?? "04.other"
    }

    enum ConnectChallengeError: Error {
        case invalid
    }

    public static let defaultOperatorConnectScopes: [String] = [
        "operator.admin",
        "operator.read",
        "operator.write",
        "operator.approvals",
        "operator.questions",
        "operator.pairing",
    ]

    struct SelectedConnectAuth {
        let authToken: String?
        let authBootstrapToken: String?
        let authDeviceToken: String?
        let authPassword: String?
        let signatureToken: String?
        let storedToken: String?
        let storedScopes: [String]?
        let authSource: GatewayAuthSource
        let suppressedDeviceTokenRetry: Bool
        var observedTokens: [String: String] = [:]
    }
}

extension GatewayChannelActor.SelectedConnectAuth {
    func httpResourceBearer(hello: HelloOk, role: String) -> String? {
        if (hello.auth["role"]?.stringValue ?? role) == role,
           let token = hello.auth["deviceToken"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
           !token.isEmpty
        {
            return token
        }
        return switch self.authSource {
        case .deviceToken: self.authDeviceToken ?? self.authToken
        case .sharedToken: self.authToken
        case .password: self.authPassword
        case .bootstrapToken, .none: nil
        }
    }

    func makeAuthBinding(key: SymmetricKey?, deviceId: String?) -> GatewayAuthBinding {
        let credentialFingerprint = key.map { key in
            var values = [
                self.authSource.rawValue,
                deviceId ?? "",
            ]
            if let authToken = self.authToken {
                values.append(contentsOf: ["token", authToken])
                if let authDeviceToken = self.authDeviceToken {
                    values.append(contentsOf: ["deviceToken", authDeviceToken])
                }
            } else if let authBootstrapToken = self.authBootstrapToken {
                values.append(contentsOf: ["bootstrapToken", authBootstrapToken])
            } else if let authPassword = self.authPassword {
                values.append(contentsOf: ["password", authPassword])
            }
            let framed = values.map { "\($0.utf8.count):\($0)" }.joined(separator: "|")
            let tag = HMAC<SHA256>.authenticationCode(for: Data(framed.utf8), using: key)
            return tag.map { String(format: "%02x", $0) }.joined()
        }
        return GatewayAuthBinding(
            source: self.authSource,
            credentialFingerprint: credentialFingerprint,
            deviceId: deviceId)
    }
}
