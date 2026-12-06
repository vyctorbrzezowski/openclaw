import Foundation
import Observation
@testable import OpenClawKit
import SwiftUI
import Synchronization
import Testing
@testable import OpenClawChatUI

@Suite(.timeLimit(.minutes(1)))
struct PerfCountersTests {
    @Test @MainActor func selectedHistoryCommitsAndProjectsOnlyAdmittedRows() async throws {
        for (record, control) in [(false, false), (true, false), (true, true)] {
            let sink = R3Perf.Capture()
            let calls = Mutex(0)
            try await R3Perf.$capture.withValue(record ? sink : nil) {
                let transport = TestChatTransport(historyResponses: [], historyCursorHook: { key, _ in
                    let attempt = calls.withLock { $0 += 1; return $0 }
                    let reset = control && attempt == 1
                    return OpenClawChatHistoryPayload(
                        sessionKey: key, sessionId: "fixture-session", messages: reset ? [] : [
                            .init(["role": "user", "timestamp": 10, "content": [["type": "text", "text": "one"]],
                                   "__openclaw": ["id": "fixture-1"]] as [String: Any]),
                            .init(["role": "assistant", "timestamp": 20, "content": [["type": "text", "text": "two"]],
                                   "__openclaw": ["id": "fixture-2"]] as [String: Any]),
                        ], thinkingLevel: nil, kind: reset ? "reset" : nil)
                })
                let model = OpenClawChatViewModel(sessionKey: "unselected", transport: transport)
                defer { model.detachTransport() }
                model.syncSession(to: "selected") // same admission used by the iOS drawer
                let task = try #require(model.bootstrapTask)
                await task.value
                #expect(model.sessionKey == "selected")
                #expect(model.messages.map(\.rawText) == ["one", "two"])
                #expect(model.messages.map(\.transcriptMessageID) == ["fixture-1", "fixture-2"])
                #expect(sink.total("history.network.commit") == (record ? 1 : 0))
                let firstIDs = model.messages.map(\.id)
                if control { _ = await model.refreshHistoryAfterRun() }
                #expect(model.messages.map(\.id) == firstIDs)
                #expect(calls.withLock { $0 } == (control ? 3 : 1))
                let inputs = ChatTranscriptPresentation.Inputs(
                    model.transcriptMessages, model: model, displayOptions: .assistantTrace,
                    searchActive: false, collapsesWork: false, streamingTextRunID: nil)
                let history = ChatTranscriptPresentation.History()
                let first = history.project(inputs)
                let next = (control ? ChatTranscriptPresentation.History() : history).project(inputs)
                #expect(first.rows.map(\.id) == next.rows.map(\.id))
                #expect(next.rows.compactMap { row in
                    if case let .message(message) = row { return message.id }; return nil
                } == model.messages.map(\.id))
                #expect(sink.total("history.network.commit") == (record ? (control ? 2 : 1) : 0))
                #expect(sink.total("history.row.decode") == (record ? (control ? 4 : 2) : 0))
                #expect(sink.total("history.retry.canonical") == (control ? 1 : 0))
                #expect(sink.total("transcript.prepare") == (record ? (control ? 2 : 1) : 0))
                #expect(sink.total("transcript.project.rows") == (record ? (control ? 4 : 2) : 0))
                if record {
                    let start = try #require(sink.entries.first { $0.kind == "begin" && $0.name == "03.selectToFrame" })
                    #expect(sink.entries.filter { $0.name == "03.commit.network" }.map(\.id) == [start.id])
                }
                #expect(sink.dropped == 0)
            }
        }
    }

    @Test @MainActor func repeatedRosterDecodeAndMarkdownRemountPreserveContent() throws {
        for control in [false, true] {
            let sink = R3Perf.Capture()
            let data = Data(#"{"sessions":[{"key":"global"},{"key":"agent:fixture:global"}]}"#.utf8)
            try R3Perf.$capture.withValue(sink) {
                let roster = try OpenClawChatGatewayPayloadCodec.decodeSessionsList(data, agentID: "main")
                let repeated = control ? try OpenClawChatGatewayPayloadCodec.decodeSessionsList(data, agentID: "main") : roster
                #expect(repeated.sessions.map(\.key) == ["global", "agent:fixture:global"])
                #expect(repeated.sessions.map(\.agentId) == ["main", "fixture"])
                let retained = ChatMarkdownPreparation()
                for owner in [retained, control ? ChatMarkdownPreparation() : retained] {
                    let snapshot = owner.snapshot(text: "~~~text\nfixture\n~~~", isComplete: true, defaultDisclosureSummary: "Details")
                    guard case let .code(block) = snapshot.blocks.first else { Issue.record("Missing code block"); return }
                    #expect(block.code == "fixture")
                }
                #expect(sink.total("sessions.list.decode") == (control ? 2 : 1))
                #expect(sink.total("markdown.prepare") == (control ? 2 : 1))
                #expect(sink.dropped == 0)
            }
        }
    }

    private struct Cache: OpenClawChatTranscriptCache {
        let rows: [OpenClawChatMessage]
        func loadSessions() async -> [OpenClawChatSessionEntry] { [] }
        func loadTranscript(sessionKey _: String) async -> [OpenClawChatMessage] { self.rows }
        func storeSessions(_: [OpenClawChatSessionEntry]) async {}
        func storeCanonicalTranscript(sessionKey _: String, agentID _: String?, messages _: [OpenClawChatMessage],
                                      canonicalMessageIdempotencyKeys _: Set<String>) async {}
    }

    @Test @MainActor func firstOpeningCommitIdentifiesCacheOrNetworkAfterDraining() async throws {
        for cached in [false, true] {
            let sink = R3Perf.Capture()
            try await R3Perf.$capture.withValue(sink) {
                let held = AsyncStream<Void>.makeStream()
                let painted = AsyncStream<Void>.makeStream()
                defer { held.continuation.finish(); painted.continuation.finish() }
                let message = OpenClawChatMessage(role: "user", content: [.init(type: "text", text: "cached")], timestamp: 1)
                let transport = TestChatTransport(historyResponses: [.init(
                    sessionKey: "main", sessionId: "fixture", messages: [.init([
                        "role": "user", "timestamp": 2, "content": [["type": "text", "text": "canonical"]],
                        "__openclaw": ["id": "live-1"],
                    ] as [String: Any])], thinkingLevel: nil)], requestHistoryHook: { _ in
                    for await _ in held.stream {}
                })
                let model = OpenClawChatViewModel(sessionKey: "main", transport: transport,
                                                  transcriptCache: cached ? Cache(rows: [message]) : nil)
                defer { model.detachTransport() }
                withObservationTracking { _ = model.messages.count } onChange: { painted.continuation.finish() }
                model.load()
                if cached {
                    for await _ in painted.stream {}
                    #expect(model.messages.map(\.id) == [message.id])
                    #expect(model.messages.map(\.rawText) == ["cached"])
                    #expect(sink.total("history.cache.commit") == 1)
                    #expect(sink.total("history.network.commit") == 0)
                }
                held.continuation.finish()
                await model.bootstrapTask?.value
                await model.pendingCacheWriteTask?.value
                #expect(model.messages.map(\.rawText) == ["canonical"])
                #expect(model.messages.map(\.transcriptMessageID) == ["live-1"])
                #expect(sink.total("history.cache.commit") == (cached ? 1 : 0))
                #expect(sink.total("history.network.commit") == 1)
                #expect(sink.total("transcript.replace") == (cached ? 2 : 1))
                let start = try #require(sink.entries.first { $0.kind == "begin" && $0.name == "01c.commitToFrame" })
                #expect(sink.entries.filter { $0.name == (cached ? "01b.commit.cache" : "01c.commit.network") }.map(\.id) == [start.id])
                #expect(sink.entries.filter { $0.kind == "begin" && $0.name == "01c.commitToFrame" }.count == 1)
                #expect(sink.dropped == 0)
            }
        }
    }

    @Test @MainActor func optimisticSendKeepsItsBubbleAfterTerminalAcknowledgement() async throws {
        for (record, attempts) in [(false, 1), (true, 1), (true, 2)] {
            let sink = R3Perf.Capture()
            try await R3Perf.$capture.withValue(record ? sink : nil) {
                for index in 1...attempts {
                    let transport = TestChatTransport(historyResponses: [], healthResponses: [true])
                    let model = OpenClawChatViewModel(sessionKey: "main", transport: transport)
                    defer { model.detachTransport() }
                    model.input = "fixture send"
                    let send = try #require(model.send())
                    let id = try #require(model.messages.last?.id)
                    #expect(model.messages.map(\.rawText) == ["fixture send"])
                    #expect(sink.total("send.bubble.commit") == (record ? index : 0))
                    await send.value
                    #expect(await transport.sentMessages() == ["fixture send"])
                    #expect(model.messages.map(\.id) == [id])
                    #expect(model.messages.map(\.rawText) == ["fixture send"])
                }
                #expect(sink.total("transcript.append") == (record ? attempts : 0))
                #expect(sink.total("send.bubble.commit") == (record ? attempts : 0))
                #expect(sink.dropped == 0)
            }
        }
    }

    @Test @MainActor func pacedEventsKeepFirstEventAndDrainToIdenticalText() throws {
        for (record, control) in [(false, false), (true, false), (true, true)] {
            let sink = R3Perf.Capture()
            try R3Perf.$capture.withValue(record ? sink : nil) {
                let model = OpenClawChatViewModel(sessionKey: "main", transport: TestChatTransport(historyResponses: []))
                defer { model.detachTransport() }
                model.pendingRuns.insert("fixture-run")
                let priorTimeline = (model.timelineRevision, sink.total("timeline.publish"))
                @MainActor func words(_ text: String, seq: Int) {
                    model.handleTransportEvent(.agent(.init(runId: "fixture-run", seq: seq, stream: "assistant", ts: seq,
                                                           data: ["text": .init(text)])))
                }
                let preparation = ChatStreamingAssistantTextBody.MarkdownPreparation()
                @MainActor func render() throws {
                    let source = try #require(model.displayedStreamingAssistantText)
                    let text = ChatStreamingAssistantText(sourceText: source, includesThinking: false,
                                                          batchID: model.r3DisplayedBatchID)
                    #expect(text.segments.map(\.text) == [source])
                    _ = ChatStreamingAssistantTextBody(text: text, markdownVariant: .standard, textColor: .primary,
                                                       preparation: preparation)
                }
                words("first", seq: 1)
                try render()
                words("first second", seq: 2)
                let scheduled = try #require(model.streamPacing.scheduledID)
                if control { model.flushStreamingAssistantDisplay(scheduledID: scheduled); try render() }
                words("first second third", seq: 3)
                if !control { #expect(model.displayedStreamingAssistantText == "first") }
                let final = try #require(model.streamPacing.scheduledID)
                model.flushStreamingAssistantDisplay(scheduledID: final)
                try render()
                // Drain retired callbacks as the real scheduler would, without waiting for a timer.
                model.flushStreamingAssistantDisplay(scheduledID: scheduled)
                model.flushStreamingAssistantDisplay(scheduledID: final)
                #expect(model.streamPacing.pending == nil && model.streamPacing.scheduledID == nil)
                #expect(model.displayedStreamingAssistantText == "first second third")
                let expected = record ? (control ? 3 : 2) : 0
                #expect(sink.total("timeline.publish") - priorTimeline.1 ==
                    (record ? Int(model.timelineRevision - priorTimeline.0) : 0))
                #expect(sink.total("stream.source.publish") == (record ? 3 : 0))
                #expect(sink.total("stream.batch.publish") == expected)
                #expect(sink.total("stream.text.prepare") == expected)
                #expect(sink.total("stream.markdown.prepare") == expected)
                let ids = sink.entries.filter { $0.name == "05.published" }.map(\.id)
                #expect(ids.count == expected)
                #expect(ids == sink.entries.filter { $0.kind == "begin" && $0.name == "05.eventToFrame" }.map(\.id))
                #expect(sink.entries.filter { $0.name == "06.batch" }.map(\.value) ==
                    ids.flatMap { Array(repeating: Int(truncatingIfNeeded: $0), count: 2) })
                #expect(sink.dropped == 0)
            }
        }
    }

    #if os(iOS) || os(macOS)
    @Test func actualSocketFramesKeepMethodCountsByteSizesAndResponses() async throws {
        for (record, attempts) in [(false, 1), (true, 1), (true, 2)] {
            let sink = R3Perf.Capture()
            let calls = Mutex(0)
            let rows = ["one", "two"]
            let fixture = try await NativeGatewayWebSocketFixture.start(issuedDeviceTokens: [nil])
            defer { fixture.stop() }
            fixture.requestHandler = { _, method, _ in
                guard method == "chat.history" else { return nil }
                calls.withLock { $0 += 1 }
                return ["rows": rows]
            }
            let channel = GatewayChannelActor(
                url: fixture.url(), token: nil,
                connectOptions: GatewayConnectOptions(
                    role: "node", scopes: [], caps: [], commands: [], permissions: [:], clientId: "native-perf-test",
                    clientMode: "node", clientDisplayName: "Fixture", includeDeviceIdentity: false),
                networkPathUpdates: nil)
            do {
                try await R3Perf.$capture.withValue(record ? sink : nil) {
                    try await channel.connect()
                    let afterHandshake = (sink.total("ws.tx.bytes"), sink.total("ws.rx.bytes"))
                    for _ in 0..<attempts {
                        let data = try await channel.request(method: "chat.history", params: [:])
                        #expect(try JSONDecoder().decode([String: [String]].self, from: data)["rows"] == rows)
                    }
                    await channel.shutdown()
                    #expect(calls.withLock { $0 } == attempts)
                    let ids = sink.entries.filter { $0.kind == "begin" && $0.name == "04.chat.history" }.map(\.id)
                    #expect(ids.count == (record ? attempts : 0))
                    #expect(ids == sink.entries.filter { $0.kind == "end" && $0.name == "04.chat.history" }.map(\.id))
                    // Independent peer observes the already-decoded inbound and encoded outbound envelopes.
                    let peer = fixture.wireReceipts
                    #expect(peer.count == attempts && peer.allSatisfy { $0.method == "chat.history" && $0.ok })
                    #expect(sink.total("ws.tx.bytes") - afterHandshake.0 == (record ? peer.reduce(0) { $0 + $1.requestBytes } : 0))
                    #expect(sink.total("ws.rx.bytes") - afterHandshake.1 == (record ? peer.compactMap(\.responseBytes).reduce(0, +) : 0))
                    #expect(sink.total("ws.frame.decode") == (record ? 2 + attempts : 0)) // challenge, hello, replies
                    #expect(sink.total("rpc.attempt") == (record ? 1 + attempts : 0))
                    for (id, receipt) in zip(ids, peer) {
                        let rx = try #require(receipt.responseBytes)
                        #expect(sink.entries.filter { $0.id == id && $0.name == "04.request.bytes" }.map(\.value) == [receipt.requestBytes])
                        #expect(sink.entries.filter { $0.id == id && $0.name == "04.response.bytes" }.map(\.value) == [rx])
                    }
                    #expect(sink.dropped == 0)
                }
            } catch {
                await channel.shutdown()
                throw error
            }
        }
    }
    #endif
}
