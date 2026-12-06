import Darwin
import Foundation
import OpenClawChatUI
import OpenClawKit
import SwiftUI

/// Mark synchronous model reads at the SwiftUI construction boundary, including lazy view builders.
/// Main-actor dynamic extent, not a task-local: a later .task must not inherit its creator's body flag.
@MainActor
enum IOSR3BodyRead {
    private(set) static var active = false

    static func evaluate<T>(_ read: () -> T) -> T {
        guard R3Perf.enabled else { return read() }
        let previous = self.active
        self.active = true
        defer { self.active = previous }
        return read()
    }
}

@MainActor
final class IOSR3LaunchProbe {
    private var launchID = R3Perf.begin("launch.firstFrame")
    private var firstBodySeen = false
    private var firstRootBodySeen = false
    private var backgrounded = false
    private var resumeID: UInt64 = 0

    func firstBody() {
        guard R3Perf.enabled, !self.firstBodySeen else { return }
        self.firstBodySeen = true
        R3Perf.event("launch.firstBody", self.launchID)
    }

    func firstRootBody() {
        guard R3Perf.enabled, !self.firstRootBodySeen else { return }
        self.firstRootBodySeen = true
        R3Perf.event("launch.firstRootBody", self.launchID)
    }

    func rootAppeared() {
        guard self.launchID != 0 else { return }
        R3Perf.presented("launch.firstFrame", self.launchID)
        self.launchID = 0
    }

    func willEnterForeground() {
        guard R3Perf.enabled, self.backgrounded, self.resumeID == 0 else { return }
        self.resumeID = R3Perf.begin("resume.firstFrame")
    }

    func phaseChanged(_ phase: ScenePhase) {
        guard R3Perf.enabled else { return }
        switch phase {
        case .background:
            self.backgrounded = true
            if self.resumeID != 0 {
                R3Perf.event("resume.interrupted", self.resumeID)
                R3Perf.end("resume.firstFrame", self.resumeID)
                self.resumeID = 0
            }
            var info = task_vm_info_data_t()
            var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
            let capacity = Int(count)
            let status = withUnsafeMutablePointer(to: &info) { pointer in
                pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) {
                    task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
                }
            }
            if status == KERN_SUCCESS {
                R3Perf.event("background.footprintBytes", value: Int(info.phys_footprint))
            } else {
                R3Perf.event("background.footprintUnavailable")
            }
            Self.inspectExistingDatabaseProtection()
            R3Perf.exportSmokeReceipt()
        case .active:
            self.backgrounded = false
            if self.resumeID != 0 {
                R3Perf.presented("resume.firstFrame", self.resumeID)
                self.resumeID = 0
            }
        default: break
        }
    }

    /// Separate opt-in so file metadata I/O never contaminates timed launch samples. No opens or writes.
    static func inspectExistingDatabaseProtection() {
        guard R3Perf.enabled, ProcessInfo.processInfo.arguments.contains("--openclaw-r3-file-protection"),
              let root = NodeAppModel.chatDatabaseDirectoryURL() else { return }
        func inspect(_ url: URL, _ name: StaticString) {
            let value: Int
            do {
                let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
                let attribute = attributes[.protectionKey]
                let protection = (attribute as? FileProtectionType) ?? (attribute as? String)
                    .map { FileProtectionType(rawValue: $0) }
                switch protection {
                case .some(.complete): value = 1
                case .some(.completeUnlessOpen): value = 2
                case .some(.completeUntilFirstUserAuthentication): value = 3
                case .some(FileProtectionType.none): value = 4
                case .some(.completeWhenUserInactive): value = 5
                default: value = -2
                }
            } catch let error as NSError {
                value = error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError ? 0 : -1
            }
            R3Perf.event(name, value: value)
        }
        inspect(root, "protection.directory")
        let cache = OpenClawClientDatabases.gatewayCacheFilename
        let state = OpenClawClientDatabases.clientStateFilename
        inspect(root.appendingPathComponent(cache), "protection.cache")
        inspect(root.appendingPathComponent(cache + "-wal"), "protection.cacheWAL")
        inspect(root.appendingPathComponent(cache + "-shm"), "protection.cacheSHM")
        inspect(root.appendingPathComponent(state), "protection.state")
        inspect(root.appendingPathComponent(state + "-wal"), "protection.stateWAL")
        inspect(root.appendingPathComponent(state + "-shm"), "protection.stateSHM")
    }
}
