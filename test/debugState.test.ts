import test from "node:test";
import assert from "node:assert/strict";
import {
  DebugSessionStateTracker,
  isNotSuspendedError,
} from "../src/debugState";

test("clears paused state on DAP continue response even without continued event", () => {
  const tracker = new DebugSessionStateTracker();
  tracker.onSessionStarted("s1");

  const stopped = tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 17, allThreadsStopped: true },
  });
  assert.equal(stopped.changed, true);
  assert.equal(stopped.refresh, "immediate");
  assert.equal(stopped.stoppedReason, "breakpoint");
  assert.equal(tracker.getState("s1")?.paused, true);
  assert.equal(tracker.getState("s1")?.threadId, 17);

  // Java Debug Adapter sends a continue response with no separate continued event.
  tracker.onWillReceiveMessage("s1", {
    type: "request",
    seq: 10,
    command: "continue",
    arguments: { threadId: 17 },
  });
  const resumed = tracker.onDidSendMessage("s1", {
    type: "response",
    request_seq: 10,
    command: "continue",
    success: true,
    body: { allThreadsContinued: true },
  });
  assert.equal(resumed.changed, true);
  assert.equal(resumed.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.paused, false);
  assert.equal(tracker.getState("s1")?.threadId, undefined);
  assert.equal(tracker.getState("s1")?.frameId, undefined);
});

test("clears paused state on single-thread continue when no other threads remain stopped", () => {
  const tracker = new DebugSessionStateTracker();
  tracker.onSessionStarted("s1");

  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 21, allThreadsStopped: false },
  });
  tracker.onWillReceiveMessage("s1", {
    type: "request",
    seq: 5,
    command: "continue",
    arguments: { threadId: 21 },
  });
  const resumed = tracker.onDidSendMessage("s1", {
    type: "response",
    request_seq: 5,
    command: "continue",
    success: true,
    body: { allThreadsContinued: false },
  });
  assert.equal(resumed.changed, true);
  assert.equal(resumed.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.paused, false);
  assert.equal(tracker.getState("s1")?.threadId, undefined);
});

test("switches to remaining stopped thread on multi-thread single-thread continue", () => {
  const tracker = new DebugSessionStateTracker();
  tracker.onSessionStarted("s1");

  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 10, allThreadsStopped: false },
  });
  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 20, allThreadsStopped: false },
  });
  assert.equal(tracker.getState("s1")?.threadId, 20);

  tracker.onWillReceiveMessage("s1", {
    type: "request",
    seq: 8,
    command: "continue",
    arguments: { threadId: 20 },
  });
  const first = tracker.onDidSendMessage("s1", {
    type: "response",
    request_seq: 8,
    command: "continue",
    success: true,
    body: { allThreadsContinued: false },
  });
  assert.equal(first.changed, true);
  assert.equal(first.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.paused, true);
  assert.equal(tracker.getState("s1")?.threadId, 10);

  tracker.onWillReceiveMessage("s1", {
    type: "request",
    seq: 9,
    command: "continue",
    arguments: { threadId: 10 },
  });
  const second = tracker.onDidSendMessage("s1", {
    type: "response",
    request_seq: 9,
    command: "continue",
    success: true,
    body: { allThreadsContinued: false },
  });
  assert.equal(second.changed, true);
  assert.equal(second.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.paused, false);
});

test("debounces UI clear on step over/out so finished calls clear cleanly without flicker", () => {
  const tracker = new DebugSessionStateTracker();
  tracker.onSessionStarted("s1");

  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 17 },
  });

  tracker.onWillReceiveMessage("s1", {
    type: "request",
    seq: 11,
    command: "next",
    arguments: { threadId: 17 },
  });
  const stepped = tracker.onDidSendMessage("s1", {
    type: "response",
    request_seq: 11,
    command: "next",
    success: true,
  });
  assert.equal(stepped.changed, true);
  assert.equal(stepped.refresh, "debounced");
  assert.equal(tracker.getState("s1")?.paused, false);
  assert.equal(tracker.getState("s1")?.stepping, true);

  // Active stack item cleared during step window should defer to the debounce timer.
  const stackCleared = tracker.onActiveStackItemCleared("s1");
  assert.equal(stackCleared.changed, false);
  assert.equal(stackCleared.refresh, "none");

  // If adapter explicitly emits continued event during step, flush immediately.
  const continued = tracker.onDidSendMessage("s1", {
    type: "event",
    event: "continued",
    body: { threadId: 17, allThreadsContinued: true },
  });
  assert.equal(continued.changed, true);
  assert.equal(continued.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.stepping, false);
});

test("late step/continue response does not clobber a newer stopped event", () => {
  const tracker = new DebugSessionStateTracker();
  tracker.onSessionStarted("s1");

  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 17 },
  });
  tracker.onWillReceiveMessage("s1", {
    type: "request",
    seq: 12,
    command: "next",
    arguments: { threadId: 17 },
  });

  // Adapter emits stopped before sending the response ack.
  const nextStop = tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "step", threadId: 17 },
  });
  assert.equal(nextStop.changed, true);
  assert.equal(tracker.getState("s1")?.paused, true);

  // Late response must be ignored.
  const lateResponse = tracker.onDidSendMessage("s1", {
    type: "response",
    request_seq: 12,
    command: "next",
    success: true,
  });
  assert.equal(lateResponse.changed, false);
  assert.equal(lateResponse.refresh, "none");
  assert.equal(tracker.getState("s1")?.paused, true);
  assert.equal(tracker.getState("s1")?.threadId, 17);
});

test("clears paused state on active stack item cleared, thread exit, exited, and terminated", () => {
  const tracker = new DebugSessionStateTracker();
  tracker.onSessionStarted("s1");

  tracker.setActiveStackFrame("s1", 3, 100);
  assert.equal(tracker.getState("s1")?.paused, true);
  assert.equal(tracker.getState("s1")?.frameId, 100);

  const cleared = tracker.onActiveStackItemCleared("s1");
  assert.equal(cleared.changed, true);
  assert.equal(cleared.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.paused, false);

  // Thread exited while stopped clears paused state.
  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 9, allThreadsStopped: false },
  });
  const threadExit = tracker.onDidSendMessage("s1", {
    type: "event",
    event: "thread",
    body: { reason: "exited", threadId: 9 },
  });
  assert.equal(threadExit.changed, true);
  assert.equal(tracker.getState("s1")?.paused, false);

  // Exited + terminated mark session ended and return exit code.
  tracker.onDidSendMessage("s1", {
    type: "event",
    event: "stopped",
    body: { reason: "breakpoint", threadId: 12 },
  });
  const exited = tracker.onDidSendMessage("s1", {
    type: "event",
    event: "exited",
    body: { exitCode: 0 },
  });
  assert.equal(exited.exitCode, 0);
  assert.equal(exited.refresh, "immediate");
  assert.equal(tracker.getState("s1")?.paused, false);

  const terminated = tracker.onDidSendMessage("s1", {
    type: "event",
    event: "terminated",
  });
  assert.equal(terminated.changed, true);
  assert.equal(tracker.getState("s1")?.ended, true);
  assert.equal(tracker.getState("s1")?.paused, false);

  // Subsequent onSessionEnded is a no-op.
  const duplicateEnd = tracker.onSessionEnded("s1");
  assert.equal(duplicateEnd.changed, false);
  assert.equal(duplicateEnd.refresh, "none");
});

test("isNotSuspendedError identifies common adapter running/ended errors", () => {
  assert.equal(isNotSuspendedError(new Error("Thread is not suspended")), true);
  assert.equal(isNotSuspendedError(new Error("Unable to get stack: not paused")), true);
  assert.equal(isNotSuspendedError(new Error("Debug session terminated")), true);
  assert.equal(isNotSuspendedError(new Error("Syntax error in expression")), false);
});
