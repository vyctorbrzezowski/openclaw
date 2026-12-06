import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing
import UIKit
@testable import OpenClaw

@MainActor
struct PerfCountersTests {
    /// Same ordered content, different request count. The independent offsets are the wire-side oracle.
    @Test(arguments: [1, 2])
    func rosterPages(pageSize: Int) async throws {
        let rows = [OpenClawChatSessionEntry(key: "one", displayName: "Alpha"),
                    OpenClawChatSessionEntry(key: "two", displayName: "Beta")]
        func collect(offsets: inout [Int]) async throws -> ChatSessionRosterSnapshot {
            try await ChatSessionRosterSnapshot.collect { offset in
                offsets.append(offset)
                let page = Array(rows.dropFirst(offset).prefix(pageSize))
                let next = offset + page.count
                return .init(ts: nil, path: nil, count: page.count, totalCount: rows.count,
                             offset: offset, nextOffset: next < rows.count ? next : nil,
                             hasMore: next < rows.count, defaults: nil, sessions: page)
            }
        }
        var plainOffsets: [Int] = []
        let plain = try await collect(offsets: &plainOffsets)
        let sink = R3Perf.Capture()
        var observedOffsets: [Int] = []
        let result = try await R3Perf.$capture.withValue(sink) { try await collect(offsets: &observedOffsets) }
        #expect(result.isComplete && plain.isComplete)
        #expect(result.sessions == rows)
        #expect(plain.sessions == result.sessions)
        #expect(observedOffsets == (pageSize == 1 ? [0, 1] : [0]))
        #expect(plainOffsets == observedOffsets)
        #expect(sink.total("drawer.rosterPage.calls") == observedOffsets.count)
        let pages = sink.entries.filter { $0.name == "drawer.rosterPage" }
        let starts = pages.filter { $0.kind == "begin" }.map(\.id)
        #expect(starts.count == observedOffsets.count && Set(starts).count == starts.count)
        #expect(pages.filter { $0.kind == "end" }.map(\.id) == starts)
        #expect(sink.dropped == 0)
    }

    @Test func agentThumbnailCountsResizeNotTheUnrelatedImageConsumer() throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let bounds = CGRect(x: 0, y: 0, width: 200, height: 100)
        let bytes = UIGraphicsImageRenderer(size: bounds.size, format: format).pngData { context in
            UIColor.magenta.setFill()
            context.fill(bounds)
        }
        let sink = R3Perf.Capture()
        try R3Perf.$capture.withValue(sink) {
            let agent = try #require(AgentIdentityPresentation.image(data: bytes))
            let other = try #require(AgentIdentityPresentation.image(data: bytes, isAgentPortrait: false))
            #expect(agent.size == CGSize(width: 144, height: 72))
            #expect(other.size == agent.size)
            let encoded = try #require(AgentIdentityPresentation.pngData(agent))
            #expect(encoded == other.pngData())
        }
        #expect(sink.total("avatar.resize.main") == 1)
        #expect(sink.total("avatar.encode.main") == 1)
        #expect(sink.total("avatar.write.main") == 0)
    }

    @Test func factoryAttributesOnlySynchronousViewReads() {
        let model = NodeAppModel()
        model.enterScreenshotFixtureMode() // No Gateway route or installation database.
        defer { model.disconnectGateway() }
        let sink = R3Perf.Capture()
        R3Perf.$capture.withValue(sink) {
            #expect(IOSR3BodyRead.evaluate { model.makeChatOfflineStore() } == nil)
            #expect(model.makeChatOfflineStore() == nil)
        }
        #expect(sink.total("db.factory.calls") == 2)
        #expect(sink.total("db.factory.bodyCalls") == 1)
        #expect(sink.entries.filter { $0.name == "db.factory.inBody" }.map(\.value) == [1, 0])
        #expect(sink.entries.filter { $0.name == "db.factory.isMain" }.map(\.value) == [1, 1])
        #expect(sink.entries.allSatisfy { $0.name != "db.openAndMigrate" })
        #expect(sink.dropped == 0)
    }
}
