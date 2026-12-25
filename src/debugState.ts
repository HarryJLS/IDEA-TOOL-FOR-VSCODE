export type RefreshMode = "none" | "immediate" | "debounced";

export interface StateTransition {
  changed: boolean;
  refresh: RefreshMode;
  stoppedReason?: string;
  exitCode?: number;
}

interface PendingResumeRequest {
  command: string;
  threadId?: number;
  stoppedSince: boolean;
}

export interface DebugSessionState {
  paused: boolean;
  ended: boolean;
  stepping: boolean;
  stopReason: string;
  threadId?: number;
  frameId?: number;
  allThreadsStopped: boolean;
  stoppedThreads: Set<number>;
  pendingResume: Map<number, PendingResumeRequest>;
}

const IMMEDIATE_RESUME_COMMANDS = new Set([
  "continue",
  "reverseContinue",
  "restart",
]);

const STEP_RESUME_COMMANDS = new Set([
  "next",
  "stepIn",
  "stepOut",
  "stepBack",
  "goto",
]);

const MAX_ENDED_SESSIONS = 32;

const NOOP: StateTransition = { changed: false, refresh: "none" };

function createInitialState(): DebugSessionState {
  return {
    paused: false,
    ended: false,
    stepping: false,
    stopReason: "",
    allThreadsStopped: false,
    stoppedThreads: new Set<number>(),
    pendingResume: new Map<number, PendingResumeRequest>(),
  };
}

export class DebugSessionStateTracker {
  private states = new Map<string, DebugSessionState>();
  private endedOrder: string[] = [];

  getState(sessionId: string | undefined): DebugSessionState | undefined {
    return sessionId ? this.states.get(sessionId) : undefined;
  }

  private getOrCreate(sessionId: string): DebugSessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = createInitialState();
      this.states.set(sessionId, state);
    }
    return state;
  }

  onSessionStarted(sessionId: string): StateTransition {
    const state = createInitialState();
    this.states.set(sessionId, state);
    this.endedOrder = this.endedOrder.filter((id) => id !== sessionId);
    return { changed: true, refresh: "immediate" };
  }

  onWillReceiveMessage(sessionId: string, message: any): void {
    if (!message || message.type !== "request") return;
    const command = String(message.command || "");
    if (
      !IMMEDIATE_RESUME_COMMANDS.has(command) &&
      !STEP_RESUME_COMMANDS.has(command)
    ) {
      return;
    }
    const seq = typeof message.seq === "number" ? message.seq : undefined;
    if (seq === undefined) return;
    const state = this.getOrCreate(sessionId);
    const threadId =
      typeof message.arguments?.threadId === "number"
        ? message.arguments.threadId
        : undefined;
    state.pendingResume.set(seq, {
      command,
      threadId,
      stoppedSince: false,
    });
  }

  onDidSendMessage(sessionId: string, message: any): StateTransition {
    if (!message || typeof message !== "object") return NOOP;

    if (message.type === "event") {
      return this.handleEvent(sessionId, message);
    }

    if (message.type === "response") {
      return this.handleResponse(sessionId, message);
    }

    return NOOP;
  }

  private handleEvent(sessionId: string, message: any): StateTransition {
    const event = message.event;
    if (event === "stopped") {
      const state = this.getOrCreate(sessionId);
      for (const req of state.pendingResume.values()) {
        req.stoppedSince = true;
      }
      state.ended = false;
      state.paused = true;
      state.stepping = false;
      state.stopReason = String(message.body?.reason || "");
      state.allThreadsStopped = Boolean(message.body?.allThreadsStopped);
      const threadId =
        typeof message.body?.threadId === "number"
          ? message.body.threadId
          : undefined;
      if (threadId !== undefined) {
        state.stoppedThreads.add(threadId);
        state.threadId = threadId;
      }
      state.frameId = undefined;
      return {
        changed: true,
        refresh: "immediate",
        stoppedReason: state.stopReason,
      };
    }

    if (event === "continued") {
      const threadId =
        typeof message.body?.threadId === "number"
          ? message.body.threadId
          : undefined;
      const allThreadsContinued = message.body?.allThreadsContinued !== false;
      return this.onContinueCompleted(sessionId, threadId, allThreadsContinued);
    }

    if (event === "thread" && message.body?.reason === "exited") {
      const threadId =
        typeof message.body?.threadId === "number"
          ? message.body.threadId
          : undefined;
      if (threadId === undefined) return NOOP;
      const state = this.states.get(sessionId);
      if (!state) return NOOP;
      const hadThread =
        state.stoppedThreads.delete(threadId) || state.threadId === threadId;
      if (!hadThread) return NOOP;
      if (state.stoppedThreads.size === 0 && !state.allThreadsStopped) {
        const wasActive = state.paused || state.stepping;
        state.paused = false;
        state.stepping = false;
        state.stopReason = "";
        state.threadId = undefined;
        state.frameId = undefined;
        return wasActive ? { changed: true, refresh: "immediate" } : NOOP;
      }
      if (state.threadId === threadId) {
        state.threadId = state.stoppedThreads.values().next().value;
        state.frameId = undefined;
        return { changed: true, refresh: "immediate" };
      }
      return NOOP;
    }

    if (event === "exited") {
      const state = this.getOrCreate(sessionId);
      const exitCode =
        typeof message.body?.exitCode === "number" ? message.body.exitCode : 0;
      this.clearPausedFields(state);
      state.pendingResume.clear();
      return {
        changed: true,
        refresh: "immediate",
        exitCode,
      };
    }

    if (event === "terminated") {
      return this.onSessionEnded(sessionId);
    }

    return NOOP;
  }

  private handleResponse(sessionId: string, message: any): StateTransition {
    const command = String(message.command || "");
    const isImmediate = IMMEDIATE_RESUME_COMMANDS.has(command);
    const isStep = STEP_RESUME_COMMANDS.has(command);
    if (!isImmediate && !isStep) return NOOP;

    const state = this.states.get(sessionId);
    const requestSeq =
      typeof message.request_seq === "number" ? message.request_seq : undefined;
    const req =
      state && requestSeq !== undefined
        ? state.pendingResume.get(requestSeq)
        : undefined;
    if (state && requestSeq !== undefined) {
      state.pendingResume.delete(requestSeq);
    }

    if (!message.success) return NOOP;
    if (req?.stoppedSince) return NOOP;

    if (isImmediate) {
      const allContinued =
        command === "restart" || message.body?.allThreadsContinued !== false;
      return this.onContinueCompleted(sessionId, req?.threadId, allContinued);
    }

    return this.onStepCompleted(sessionId, req?.threadId);
  }

  onContinueCompleted(
    sessionId: string,
    threadId?: number,
    allThreadsContinued = true,
  ): StateTransition {
    const state = this.states.get(sessionId);
    if (!state) return NOOP;
    const wasPaused = state.paused;
    const wasStepping = state.stepping;
    const prevThreadId = state.threadId;
    state.stepping = false;

    if (allThreadsContinued) {
      this.clearPausedFields(state);
      return wasPaused || wasStepping
        ? { changed: true, refresh: "immediate" }
        : NOOP;
    }

    state.allThreadsStopped = false;
    const targetThread = threadId ?? state.threadId;
    if (targetThread !== undefined) {
      state.stoppedThreads.delete(targetThread);
    }

    if (state.stoppedThreads.size > 0) {
      if (state.threadId === targetThread || state.threadId === undefined) {
        state.threadId = state.stoppedThreads.values().next().value;
        state.frameId = undefined;
      }
      state.paused = true;
      const changed = !wasPaused || wasStepping || state.threadId !== prevThreadId;
      return changed ? { changed: true, refresh: "immediate" } : NOOP;
    }

    this.clearPausedFields(state);
    return wasPaused || wasStepping
      ? { changed: true, refresh: "immediate" }
      : NOOP;
  }

  onStepCompleted(sessionId: string, threadId?: number): StateTransition {
    const state = this.states.get(sessionId);
    if (!state) return NOOP;
    const wasPaused = state.paused;
    const prevThreadId = state.threadId;

    state.allThreadsStopped = false;
    const targetThread = threadId ?? state.threadId;
    if (targetThread !== undefined) {
      state.stoppedThreads.delete(targetThread);
    }

    if (state.stoppedThreads.size > 0) {
      state.stepping = true;
      if (state.threadId === targetThread || state.threadId === undefined) {
        state.threadId = state.stoppedThreads.values().next().value;
        state.frameId = undefined;
      }
      return wasPaused || state.threadId !== prevThreadId
        ? { changed: true, refresh: "debounced" }
        : NOOP;
    }

    this.clearPausedFields(state);
    state.stepping = true;
    return wasPaused ? { changed: true, refresh: "debounced" } : NOOP;
  }

  onSessionEnded(sessionId: string): StateTransition {
    const state = this.getOrCreate(sessionId);
    const changed = !state.ended || state.paused || state.stepping;
    this.clearPausedFields(state);
    state.pendingResume.clear();
    state.ended = true;
    if (!this.endedOrder.includes(sessionId)) {
      this.endedOrder.push(sessionId);
      while (this.endedOrder.length > MAX_ENDED_SESSIONS) {
        const oldest = this.endedOrder.shift();
        if (oldest && this.states.get(oldest)?.ended) {
          this.states.delete(oldest);
        }
      }
    }
    return changed ? { changed: true, refresh: "immediate" } : NOOP;
  }

  setActiveStackFrame(
    sessionId: string,
    threadId: number,
    frameId: number,
  ): StateTransition {
    const state = this.getOrCreate(sessionId);
    const changed =
      !state.paused ||
      state.ended ||
      state.stepping ||
      state.threadId !== threadId ||
      state.frameId !== frameId;
    state.ended = false;
    state.paused = true;
    state.stepping = false;
    state.threadId = threadId;
    state.frameId = frameId;
    state.stoppedThreads.add(threadId);
    return changed ? { changed: true, refresh: "immediate" } : NOOP;
  }

  onActiveStackItemCleared(sessionId: string | undefined): StateTransition {
    if (!sessionId) return NOOP;
    const state = this.states.get(sessionId);
    if (!state) return NOOP;
    // If a step debounce is already in flight, let it finish to avoid step flicker.
    if (state.stepping) return NOOP;
    if (!state.paused) return NOOP;
    this.clearPausedFields(state);
    return { changed: true, refresh: "immediate" };
  }

  selectThread(sessionId: string, threadId: number): void {
    const state = this.getOrCreate(sessionId);
    state.threadId = threadId;
    state.frameId = undefined;
  }

  selectFrame(sessionId: string, frameId: number): void {
    const state = this.getOrCreate(sessionId);
    state.frameId = frameId;
  }

  syncResolvedSelection(
    sessionId: string,
    threadId: number | undefined,
    frameId: number | undefined,
  ): void {
    const state = this.states.get(sessionId);
    if (!state || !state.paused) return;
    state.threadId = threadId;
    state.frameId = frameId;
  }

  markRunning(sessionId: string): StateTransition {
    const state = this.states.get(sessionId);
    if (!state || (!state.paused && !state.stepping)) return NOOP;
    this.clearPausedFields(state);
    return { changed: true, refresh: "immediate" };
  }

  clearStepping(sessionId: string | undefined): void {
    if (!sessionId) return;
    const state = this.states.get(sessionId);
    if (state) state.stepping = false;
  }

  private clearPausedFields(state: DebugSessionState): void {
    state.paused = false;
    state.stepping = false;
    state.stopReason = "";
    state.allThreadsStopped = false;
    state.stoppedThreads.clear();
    state.threadId = undefined;
    state.frameId = undefined;
  }
}

export function isNotSuspendedError(error: unknown): boolean {
  const msg = String(
    (error as { message?: unknown } | undefined)?.message ?? error ?? "",
  ).toLowerCase();
  return (
    msg.includes("not suspended") ||
    msg.includes("not paused") ||
    msg.includes("not stopped") ||
    msg.includes("thread is running") ||
    msg.includes("terminated") ||
    msg.includes("session ended") ||
    msg.includes("invalid thread")
  );
}
