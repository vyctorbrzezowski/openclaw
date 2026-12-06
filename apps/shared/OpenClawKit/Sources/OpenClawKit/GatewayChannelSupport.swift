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

    // Protocol method names from the measured native flows, never runtime strings in telemetry.
    // Unknown and plugin methods stay in one bucket, even if their names contain private data.
    static func r3Method(_ method: String) -> StaticString {
        switch method {
        case "agent.identity.get": "04.agent.identity.get"
        case "agent.wait": "04.agent.wait"
        case "agents.list": "04.agents.list"
        case "agents.workspace.get": "04.agents.workspace.get"
        case "agents.workspace.list": "04.agents.workspace.list"
        case "approval.get": "04.approval.get"
        case "approval.resolve": "04.approval.resolve"
        case "artifacts.download": "04.artifacts.download"
        case "artifacts.list": "04.artifacts.list"
        case "chat.abort": "04.chat.abort"
        case "chat.history": "04.chat.history"
        case "chat.message.get": "04.chat.message.get"
        case "chat.metadata": "04.chat.metadata"
        case "chat.send": "04.chat.send"
        case "commands.list": "04.commands.list"
        case "config.get": "04.config.get"
        case "controlUi.sessionPullRequests.subscribe": "04.controlUi.sessionPullRequests.subscribe"
        case "cron.list": "04.cron.list"
        case "cron.status": "04.cron.status"
        case "fs.listDir": "04.fs.listDir"
        case "health": "04.health"
        case "mcp.authStatus": "04.mcp.authStatus"
        case "models.list": "04.models.list"
        case "node.list": "04.node.list"
        case "progressCard.get": "04.progressCard.get"
        case "question.get": "04.question.get"
        case "question.list": "04.question.list"
        case "question.resolve": "04.question.resolve"
        case "session.reactions.list": "04.session.reactions.list"
        case "session.reactions.set": "04.session.reactions.set"
        case "sessions.branches.list": "04.sessions.branches.list"
        case "sessions.branches.switch": "04.sessions.branches.switch"
        case "sessions.catalog.archive": "04.sessions.catalog.archive"
        case "sessions.catalog.list": "04.sessions.catalog.list"
        case "sessions.compact": "04.sessions.compact"
        case "sessions.create": "04.sessions.create"
        case "sessions.delete": "04.sessions.delete"
        case "sessions.fork": "04.sessions.fork"
        case "sessions.groups.delete": "04.sessions.groups.delete"
        case "sessions.groups.list": "04.sessions.groups.list"
        case "sessions.groups.put": "04.sessions.groups.put"
        case "sessions.groups.rename": "04.sessions.groups.rename"
        case "sessions.groups.update": "04.sessions.groups.update"
        case "sessions.list": "04.sessions.list"
        case "sessions.messages.subscribe": "04.sessions.messages.subscribe"
        case "sessions.messages.unsubscribe": "04.sessions.messages.unsubscribe"
        case "sessions.observer.visibility": "04.sessions.observer.visibility"
        case "sessions.patch": "04.sessions.patch"
        case "sessions.patchMany": "04.sessions.patchMany"
        case "sessions.preview": "04.sessions.preview"
        case "sessions.reset": "04.sessions.reset"
        case "sessions.rewind": "04.sessions.rewind"
        case "sessions.search": "04.sessions.search"
        case "sessions.subscribe": "04.sessions.subscribe"
        case "sessions.unsubscribe": "04.sessions.unsubscribe"
        case "skills.status": "04.skills.status"
        case "system-presence": "04.system-presence"
        case "tools.effective": "04.tools.effective"
        case "users.prefs.get": "04.users.prefs.get"
        case "users.prefs.set": "04.users.prefs.set"
        case "users.self": "04.users.self"
        case "voicewake.get": "04.voicewake.get"
        case "worktrees.branches": "04.worktrees.branches"
        default: "04.other"
        }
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
