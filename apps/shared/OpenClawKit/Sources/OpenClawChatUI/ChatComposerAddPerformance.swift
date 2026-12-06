#if os(iOS)
import OpenClawKit
import SwiftUI

/// One measured opening. Mutating this receipt never invalidates the sheet or the editor.
@MainActor
final class ChatComposerAddTrace {
    private var opening: UInt64
    private var destination: (route: ChatComposerAddSheet.Route, id: UInt64)?
    private var closing: UInt64 = 0

    init(opening: UInt64) {
        self.opening = opening
    }

    func sheetAppeared() {
        R3Perf.presented("09.addOpenToFrame", self.opening)
        self.opening = 0
    }

    func tapped(_ route: ChatComposerAddSheet.Route) {
        if let previous = self.destination {
            R3Perf.event("09.addSuperseded", previous.id)
            R3Perf.end("09.addDestinationToFrame", previous.id)
        }
        // Match locally against the actual pushed route; its value is never emitted.
        self.destination = (route, R3Perf.begin("09.addDestinationToFrame"))
    }

    func destinationAppeared(_ route: ChatComposerAddSheet.Route) {
        guard let destination = self.destination, destination.route == route else { return }
        self.destination = nil
        R3Perf.presented("09.addDestinationToFrame", destination.id)
    }

    func tappedClose() {
        guard self.closing == 0 else { return }
        self.closing = R3Perf.begin("09.addCloseToFocus")
    }

    func requestedFocus(canFocus: Bool) {
        guard self.closing != 0 else { return }
        R3Perf.event("09.addFocusRequested", self.closing)
        if !canFocus { self.cancelFocus() }
    }

    func draftBecameFirstResponder() {
        // UIKit can restore the responder itself before the onDismiss request.
        guard self.closing != 0 else { return }
        R3Perf.event("09.addFirstResponder", self.closing)
        R3Perf.presented("09.addCloseToFocus", self.closing)
        self.closing = 0
    }

    func cancelFocus() {
        guard self.closing != 0 else { return }
        R3Perf.event("09.addNoFocus", self.closing)
        R3Perf.end("09.addCloseToFocus", self.closing)
        self.closing = 0
    }
}

extension View {
    /// NavigationLink owns activation. Observe the same tap without replacing its navigation or style.
    @ViewBuilder
    func r3AddLinkTap(_ route: ChatComposerAddSheet.Route, trace: ChatComposerAddTrace?) -> some View {
        if let trace {
            self.simultaneousGesture(TapGesture().onEnded { trace.tapped(route) })
        } else {
            self
        }
    }
}
#endif
