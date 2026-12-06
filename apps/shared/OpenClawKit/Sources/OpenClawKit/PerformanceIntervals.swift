import Foundation
import os
import QuartzCore
import Synchronization
#if os(iOS)
import UIKit
#endif

/// R3 measurement branch only. Static names and numeric values prevent payload collection.
/// The smoke ledger is bounded and is not used for timed series.
public enum R3Perf {
    public struct Entry: Codable, Sendable {
        public let kind: String
        public let name: String
        public let id: UInt64
        public let value: Int
        public let uptimeUs: Int64
    }

    public final class Capture: Sendable {
        private struct State: Sendable {
            var entries: [Entry] = []
            var dropped = 0
        }

        private let state = Mutex(State())
        public init() {}
        public var entries: [Entry] {
            self.state.withLock { $0.entries }
        }

        public var dropped: Int {
            self.state.withLock { $0.dropped }
        }

        public func total(_ name: String) -> Int {
            self.state.withLock { state in
                state.entries.lazy.filter { $0.kind == "count" && $0.name == name }.reduce(0) { $0 + $1.value }
            }
        }

        fileprivate func record(_ kind: String, _ name: StaticString, _ id: UInt64, _ value: Int, at: Double) {
            self.state.withLock { state in
                guard state.entries.count < 32768 else { state.dropped += 1
                    return
                }
                state.entries.append(Entry(
                    kind: kind,
                    name: name.description,
                    id: id,
                    value: value,
                    uptimeUs: Int64((at * 1_000_000).rounded())))
            }
        }

        fileprivate func export(to url: URL) throws {
            struct Receipt: Encodable { let entries: [Entry]
                let dropped: Int
            }
            let snapshot = self.state.withLock { Receipt(entries: $0.entries, dropped: $0.dropped) }
            try JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
        }
    }

    @TaskLocal public static var capture: Capture?
    private static let smoke: Capture? = ProcessInfo.processInfo.arguments
        .contains("--openclaw-r3-smoke") ? Capture() : nil
    private static let launchEnabled = ProcessInfo.processInfo.arguments.contains("--openclaw-r3-perf")
    private static let signposter = OSSignposter(subsystem: "ai.openclawfoundation.app", category: "R3Performance")
    public static var enabled: Bool {
        self.launchEnabled || self.smoke != nil || self.capture != nil
    }

    private static var recorder: Capture? {
        self.capture ?? self.smoke
    }

    private static var now: Double {
        #if os(watchOS)
        ProcessInfo.processInfo.systemUptime
        #else
        CACurrentMediaTime()
        #endif
    }

    public static func count(_ name: StaticString, by amount: Int = 1, when included: Bool = true) {
        guard included, self.enabled else { return }
        self.recorder?.record("count", name, 0, amount, at: self.now)
        self.signposter.emitEvent(name, "count=\(amount, privacy: .public)")
    }

    public static func event(_ name: StaticString, _ id: UInt64 = 0, value: Int = 0) {
        guard self.enabled else { return }
        self.recorder?.record("event", name, id, value, at: self.now)
        self.signposter.emitEvent(name, id: id == 0 ? .exclusive : OSSignpostID(id), "value=\(value, privacy: .public)")
    }

    public static func begin(_ name: StaticString) -> UInt64 {
        guard self.enabled else { return 0 }
        let id = self.signposter.makeSignpostID()
        _ = self.signposter.beginInterval(name, id: id)
        self.recorder?.record("begin", name, id.rawValue, 0, at: self.now)
        self.recordDeviceThermal(for: name, edge: "sample.thermalStart", id: id.rawValue, capture: self.recorder)
        return id.rawValue
    }

    public static func end(_ name: StaticString, _ id: UInt64) {
        guard id != 0 else { return }
        self.recorder?.record("end", name, id, 0, at: self.now)
        self.recordDeviceThermal(for: name, edge: "sample.thermalEnd", id: id, capture: self.recorder)
        self.signposter.endInterval(name, .beginState(id: OSSignpostID(id)))
    }

    /// Endpoint controls only, not per row or Markdown block. The display callback carries the
    /// originating recorder because UIKit invokes it outside the initiating task.
    private static func recordDeviceThermal(for name: StaticString, edge: StaticString, id: UInt64, capture: Capture?) {
        #if os(iOS) && !targetEnvironment(simulator)
        switch name.description {
        case "launch.firstFrame", "resume.firstFrame", "01c.commitToFrame", "03.selectToFrame", "drawer.firstRow",
             "05.eventToFrame", "08.sendToFrame", "09.addOpenToFrame", "09.addDestinationToFrame", "09.addCloseToFocus":
            let code = ProcessInfo.processInfo.thermalState.rawValue
            capture?.record("event", edge, id, code, at: self.now)
            self.signposter.emitEvent(edge, id: OSSignpostID(id), "state=\(code, privacy: .public)")
        default: break
        }
        #endif
    }

    /// The end callback is *not* pixel time. Record the first link's estimated next presentation
    /// on the same CA clock as the commit so the collector can use targetTimestamp, not callback time.
    @MainActor public static func presented(_ name: StaticString, _ id: UInt64) {
        guard id != 0 else { return }
        #if os(iOS)
        let target = NextFrame(name: name, id: id, capture: self.recorder)
        self.recorder?.record("commit", name, id, 0, at: self.now)
        self.signposter.emitEvent("R3Commit", id: OSSignpostID(id))
        let link = CADisplayLink(target: target, selector: #selector(NextFrame.tick(_:)))
        link.add(to: .main, forMode: .common)
        #else
        // No substitute clock or forged frame on a host without the iOS display.
        self.event("R3FrameUnavailable", id)
        self.end(name, id)
        #endif
    }

    /// Export only on a smoke launch, at a scenario boundary outside the measured interactions.
    @discardableResult public static func exportSmokeReceipt() -> Bool {
        guard let smoke = self.smoke,
              let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        else { return false }
        do { try smoke.export(to: root.appendingPathComponent("r3-smoke.json"))
            return true
        } catch { return false }
    }

    #if os(iOS)
    @MainActor private final class NextFrame: NSObject {
        let name: StaticString
        let id: UInt64
        let capture: Capture?

        init(name: StaticString, id: UInt64, capture: Capture?) {
            self.name = name
            self.id = id
            self.capture = capture
        }

        @objc func tick(_ link: CADisplayLink) {
            let target = link.targetTimestamp
            let period = target - link.timestamp
            link.invalidate()
            let targetUs = Int64((target * 1_000_000).rounded())
            let periodUs = Int((period * 1_000_000).rounded())
            self.capture?.record("frame", self.name, self.id, periodUs, at: target)
            R3Perf.recordDeviceThermal(for: self.name, edge: "sample.thermalEnd", id: self.id, capture: self.capture)
            R3Perf.signposter.endInterval(
                self.name,
                .beginState(id: OSSignpostID(self.id)),
                "targetUs=\(targetUs, privacy: .public) periodUs=\(periodUs, privacy: .public)")
        }
    }
    #endif
}
