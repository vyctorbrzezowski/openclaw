#if os(macOS) || os(iOS)
import Foundation
import XCTest
@testable import OpenClawKit

final class R3WireParityTests: XCTestCase {
    @MainActor func testObservedRPCsAndBytesMatchFixtureAfterDrain() async throws {
        struct List: Decodable { let rows: [Int] }
        let server = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [])
        defer { server.stop() }
        server.requestHandler = { _, method, _ in method == "sessions.list" ? ["rows": [8, 3, 5]] : nil }
        let capture = R3Perf.Capture()
        for sink in [nil, capture] {
            let start = server.wireReceipts.count
            let channel = GatewayChannelActor(url: server.url(), token: nil, password: nil,
                connectOptions: .init(role: "operator", scopes: [], caps: [], commands: [], permissions: [:],
                                      clientId: "test", clientMode: "test", clientDisplayName: nil,
                                      includeDeviceIdentity: false, allowStoredDeviceAuth: false), networkPathUpdates: nil)
            do {
                try await R3Perf.$capture.withValue(sink) {
                    let data = try await channel.request(method: "sessions.list", params: nil, timeoutMs: 5000)
                    XCTAssertEqual(try JSONDecoder().decode(List.self, from: data).rows, [8, 3, 5])
                    XCTAssertEqual(server.wireReceipts.count - start, 1)
                    // The first right result does not hide redundant work after commit.
                    let afterCommit = Task { try await channel.request(method: "sessions.list", params: nil, timeoutMs: 5000) }
                    let duplicate = try await afterCommit.value
                    XCTAssertEqual(try JSONDecoder().decode(List.self, from: duplicate).rows, [8, 3, 5])
                    XCTAssertEqual(server.wireReceipts.count - start, 2)
                }
            } catch {
                await channel.shutdown()
                throw error
            }
            await channel.shutdown()
            if let sink {
                let intervals = sink.entries.filter { $0.kind == "begin" && $0.name == "04.sessions.list" }
                XCTAssertEqual(intervals.count, 2)
                for (interval, observed) in zip(intervals, server.wireReceipts.dropFirst(start)) {
                    XCTAssertEqual(observed.method, "sessions.list")
                    XCTAssertTrue(observed.ok)
                    let events = sink.entries.filter { $0.id == interval.id }
                    XCTAssertEqual(events.filter { $0.name == "04.request.bytes" }.map(\.value), [observed.requestBytes])
                    XCTAssertEqual(events.filter { $0.name == "04.response.bytes" }.map(\.value), [try XCTUnwrap(observed.responseBytes)])
                    XCTAssertEqual(events.filter { $0.kind == "end" && $0.name == interval.name }.count, 1)
                }
                XCTAssertEqual(sink.dropped, 0)
            }
        }
    }
}
#endif
