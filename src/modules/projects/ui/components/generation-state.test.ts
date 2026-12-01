import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeGenerationRefetchInterval,
  computeStatusPollingInterval,
  DEFAULT_GENERATION_TIMEOUT_MS,
  deriveGenerationState,
  GENERATION_POLL_INTERVAL_MS,
  shouldInvalidateMessagesForStatus,
  type MessageLike,
} from "./generation-state";

describe("TASK 07: Frontend Generation-State & Polling Reliability", () => {
  describe("deriveGenerationState", () => {
    it("returns not generating and not timed out when messages list is empty, null, or undefined", () => {
      assert.deepEqual(deriveGenerationState({ messages: [] }), {
        isGenerating: false,
        isTimedOut: false,
        lastMessage: null,
        elapsedMs: 0,
      });

      assert.deepEqual(deriveGenerationState({ messages: null }), {
        isGenerating: false,
        isTimedOut: false,
        lastMessage: null,
        elapsedMs: 0,
      });

      assert.deepEqual(deriveGenerationState({ messages: undefined }), {
        isGenerating: false,
        isTimedOut: false,
        lastMessage: null,
        elapsedMs: 0,
      });
    });

    it("returns not generating and not timed out when latest message is an ASSISTANT RESULT", () => {
      const messages: MessageLike[] = [
        { role: "USER", content: "Build a landing page", createdAt: new Date(1000) },
        { role: "ASSISTANT", content: "Built the page", createdAt: new Date(5000), type: "RESULT" },
      ];

      const state = deriveGenerationState({ messages, now: 10000 });
      assert.equal(state.isGenerating, false);
      assert.equal(state.isTimedOut, false);
      assert.equal(state.lastMessage?.role, "ASSISTANT");
      assert.equal(state.elapsedMs, 0);
    });

    it("returns not generating and not timed out when latest message is an ASSISTANT ERROR", () => {
      const messages: MessageLike[] = [
        { role: "USER", content: "Build a landing page", createdAt: new Date(1000) },
        { role: "ASSISTANT", content: "Something went wrong", createdAt: new Date(5000), type: "ERROR" },
      ];

      const state = deriveGenerationState({ messages, now: 10000 });
      assert.equal(state.isGenerating, false);
      assert.equal(state.isTimedOut, false);
      assert.equal(state.lastMessage?.role, "ASSISTANT");
      assert.equal(state.elapsedMs, 0);
    });

    it("returns isGenerating: true and isTimedOut: false when latest message is USER and within timeout", () => {
      const now = 1700000030000;
      const messages: MessageLike[] = [
        { role: "USER", content: "Add a navbar", createdAt: new Date(now - 30000) }, // 30s ago
      ];

      const state = deriveGenerationState({ messages, now });
      assert.equal(state.isGenerating, true);
      assert.equal(state.isTimedOut, false);
      assert.equal(state.lastMessage?.role, "USER");
      assert.equal(state.elapsedMs, 30000);
    });

    it("returns isGenerating: false and isTimedOut: true when latest message is USER and exceeds timeout", () => {
      const now = 1700000400000;
      const createdAt = new Date(now - (DEFAULT_GENERATION_TIMEOUT_MS + 1000)); // 5m 1s ago
      const messages: MessageLike[] = [
        { role: "USER", content: "Add a navbar", createdAt },
      ];

      const state = deriveGenerationState({ messages, now });
      assert.equal(state.isGenerating, false);
      assert.equal(state.isTimedOut, true);
      assert.equal(state.lastMessage?.role, "USER");
      assert.equal(state.elapsedMs, DEFAULT_GENERATION_TIMEOUT_MS + 1000);
    });

    it("handles createdAt as Date, number epoch, or ISO string", () => {
      const now = 1700000100000;
      const elapsed = 45000;
      const targetTime = now - elapsed;

      // Date instance
      const stateDate = deriveGenerationState({
        messages: [{ role: "USER", createdAt: new Date(targetTime) }],
        now,
      });
      assert.equal(stateDate.elapsedMs, elapsed);
      assert.equal(stateDate.isGenerating, true);

      // number timestamp
      const stateNum = deriveGenerationState({
        messages: [{ role: "USER", createdAt: targetTime }],
        now,
      });
      assert.equal(stateNum.elapsedMs, elapsed);
      assert.equal(stateNum.isGenerating, true);

      // ISO string
      const stateStr = deriveGenerationState({
        messages: [{ role: "USER", createdAt: new Date(targetTime).toISOString() }],
        now,
      });
      assert.equal(stateStr.elapsedMs, elapsed);
      assert.equal(stateStr.isGenerating, true);
    });

    it("handles future createdAt safely without negative elapsedMs", () => {
      const now = 1700000000000;
      const futureTime = now + 10000; // 10s in future due to client clock drift

      const state = deriveGenerationState({
        messages: [{ role: "USER", createdAt: new Date(futureTime) }],
        now,
      });
      assert.equal(state.elapsedMs, 0);
      assert.equal(state.isGenerating, true);
      assert.equal(state.isTimedOut, false);
    });
  });

  describe("computeGenerationRefetchInterval", () => {
    it("returns false when messages list is empty", () => {
      assert.equal(computeGenerationRefetchInterval({ messages: [] }), false);
      assert.equal(computeGenerationRefetchInterval({ messages: null }), false);
    });

    it("returns false when latest message is ASSISTANT (RESULT or ERROR)", () => {
      assert.equal(
        computeGenerationRefetchInterval({
          messages: [{ role: "ASSISTANT", type: "RESULT", createdAt: new Date() }],
        }),
        false
      );

      assert.equal(
        computeGenerationRefetchInterval({
          messages: [{ role: "ASSISTANT", type: "ERROR", createdAt: new Date() }],
        }),
        false
      );
    });

    it("returns GENERATION_POLL_INTERVAL_MS (2000) when latest message is USER and within timeout", () => {
      const now = 1700000020000;
      const interval = computeGenerationRefetchInterval({
        messages: [{ role: "USER", createdAt: new Date(now - 15000) }],
        now,
      });

      assert.equal(interval, GENERATION_POLL_INTERVAL_MS);
      assert.equal(interval, 2000);
    });

    it("returns false when latest message is USER and exceeds timeout (stops polling)", () => {
      const now = 1700000400000;
      const interval = computeGenerationRefetchInterval({
        messages: [
          {
            role: "USER",
            createdAt: new Date(now - (DEFAULT_GENERATION_TIMEOUT_MS + 5000)),
          },
        ],
        now,
      });

      assert.equal(interval, false);
    });

    it("accepts custom pollIntervalMs and timeoutMs", () => {
      const now = 1700000050000;
      // Within custom 60s timeout
      const activeInterval = computeGenerationRefetchInterval({
        messages: [{ role: "USER", createdAt: new Date(now - 30000) }],
        now,
        timeoutMs: 60000,
        pollIntervalMs: 1500,
      });
      assert.equal(activeInterval, 1500);

      // Exceeds custom 60s timeout
      const stoppedInterval = computeGenerationRefetchInterval({
        messages: [{ role: "USER", createdAt: new Date(now - 65000) }],
        now,
        timeoutMs: 60000,
        pollIntervalMs: 1500,
      });
      assert.equal(stoppedInterval, false);
    });
  });

  describe("TASK 11D: Lightweight Status Polling & Transition Detection", () => {
    it("triggers invalidation once when an unseen ASSISTANT RESULT or ERROR arrives", () => {
      const userMsg = {
        id: "msg-u1",
        role: "USER",
        createdAt: new Date("2026-11-25T10:00:00.000Z"),
      };

      // Still generating (USER) -> do not invalidate
      assert.equal(
        shouldInvalidateMessagesForStatus({
          latestStatus: {
            id: "msg-u1",
            role: "USER",
            type: "RESULT",
            createdAt: userMsg.createdAt,
          },
          messages: [userMsg],
          lastInvalidatedStatusId: null,
        }),
        false
      );

      // Completed with RESULT -> invalidate once
      assert.equal(
        shouldInvalidateMessagesForStatus({
          latestStatus: {
            id: "msg-a1",
            role: "ASSISTANT",
            type: "RESULT",
            createdAt: new Date("2026-11-25T10:00:30.000Z"),
          },
          messages: [userMsg],
          lastInvalidatedStatusId: null,
        }),
        true
      );

      // Duplicate check with same lastInvalidatedStatusId -> do not re-invalidate
      assert.equal(
        shouldInvalidateMessagesForStatus({
          latestStatus: {
            id: "msg-a1",
            role: "ASSISTANT",
            type: "RESULT",
            createdAt: new Date("2026-11-25T10:00:30.000Z"),
          },
          messages: [userMsg],
          lastInvalidatedStatusId: "msg-a1",
        }),
        false
      );

      // Completed with ERROR -> invalidate once
      assert.equal(
        shouldInvalidateMessagesForStatus({
          latestStatus: {
            id: "msg-err-1",
            role: "ASSISTANT",
            type: "ERROR",
            createdAt: new Date("2026-11-25T10:00:30.000Z"),
          },
          messages: [userMsg],
          lastInvalidatedStatusId: null,
        }),
        true
      );
    });

    it("ignores stale cached ASSISTANT status from a previous turn when a new prompt is submitted", () => {
      const messagesAfterNewPrompt = [
        { id: "msg-u1", role: "USER", createdAt: new Date("2026-11-25T10:00:00.000Z") },
        { id: "msg-a1", role: "ASSISTANT", createdAt: new Date("2026-11-25T10:00:20.000Z") },
        { id: "msg-u2", role: "USER", createdAt: new Date("2026-11-25T10:01:00.000Z") },
      ];

      // msg-a1 is already in messages, so it must NOT trigger invalidation
      assert.equal(
        shouldInvalidateMessagesForStatus({
          latestStatus: {
            id: "msg-a1",
            role: "ASSISTANT",
            type: "RESULT",
            createdAt: new Date("2026-11-25T10:00:20.000Z"),
          },
          messages: messagesAfterNewPrompt,
          lastInvalidatedStatusId: null,
        }),
        false
      );

      // Polling must continue at 2000ms for msg-u2 despite stale msg-a1 in status cache
      assert.equal(
        computeStatusPollingInterval({
          isGenerating: true,
          latestStatus: {
            id: "msg-a1",
            role: "ASSISTANT",
            type: "RESULT",
            createdAt: new Date("2026-11-25T10:00:20.000Z"),
          },
          messages: messagesAfterNewPrompt,
          now: new Date("2026-11-25T10:01:05.000Z").getTime(),
        }),
        GENERATION_POLL_INTERVAL_MS
      );
    });

    it("polls at 2000ms while active and stops on completion, non-generating, or 5m timeout", () => {
      const t0 = new Date("2026-11-25T10:00:00.000Z").getTime();
      const userMsg = {
        id: "msg-u1",
        role: "USER",
        createdAt: new Date(t0),
      };

      // Active USER status within timeout -> 2000ms
      assert.equal(
        computeStatusPollingInterval({
          isGenerating: true,
          latestStatus: {
            id: "msg-u1",
            role: "USER",
            type: "RESULT",
            createdAt: new Date(t0),
          },
          messages: [userMsg],
          now: t0 + 10_000,
        }),
        GENERATION_POLL_INTERVAL_MS
      );

      // Unseen ASSISTANT completion -> stops polling (false)
      assert.equal(
        computeStatusPollingInterval({
          isGenerating: true,
          latestStatus: {
            id: "msg-a1",
            role: "ASSISTANT",
            type: "RESULT",
            createdAt: new Date(t0 + 15_000),
          },
          messages: [userMsg],
          now: t0 + 16_000,
        }),
        false
      );

      // 5-minute timeout exceeded -> stops polling (false)
      assert.equal(
        computeStatusPollingInterval({
          isGenerating: true,
          latestStatus: {
            id: "msg-u1",
            role: "USER",
            type: "RESULT",
            createdAt: new Date(t0),
          },
          messages: [userMsg],
          now: t0 + DEFAULT_GENERATION_TIMEOUT_MS + 1,
        }),
        false
      );

      // Not generating -> stops polling (false)
      assert.equal(
        computeStatusPollingInterval({
          isGenerating: false,
          latestStatus: undefined,
          messages: [],
          now: t0,
        }),
        false
      );
    });
  });
});
