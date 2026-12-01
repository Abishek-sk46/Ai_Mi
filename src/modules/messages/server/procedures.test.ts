import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCallerFactory } from "@/trpc/init";
import {
  getLatestMessageStatus,
  messagesRouter,
  type MessageStatusDbClient,
} from "./procedures";

describe("TASK 11D: messages.getStatus & Authorization", () => {
  it("rejects unauthenticated callers with UNAUTHORIZED", async () => {
    const createCaller = createCallerFactory(messagesRouter);
    const caller = createCaller({
      auth: { userId: null } as never,
    });

    await assert.rejects(
      async () => {
        await caller.getStatus({ projectId: "proj-1" });
      },
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "UNAUTHORIZED");
        return true;
      }
    );
  });

  it("queries only scalar fields with project ownership filter and descending latest-message order", async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const createdAt = new Date("2026-11-25T10:00:00.000Z");

    const mockDb: MessageStatusDbClient = {
      message: {
        findFirst: async (args) => {
          capturedArgs = args as unknown as Record<string, unknown>;
          return {
            id: "msg-latest",
            role: "ASSISTANT",
            type: "RESULT",
            createdAt,
          };
        },
      },
    };

    const result = await getLatestMessageStatus(mockDb, {
      projectId: "proj-owned",
      userId: "user-owner",
    });

    assert.deepEqual(result, {
      id: "msg-latest",
      role: "ASSISTANT",
      type: "RESULT",
      createdAt,
    });

    assert.ok(capturedArgs);
    assert.deepEqual((capturedArgs as { where: unknown }).where, {
      projectId: "proj-owned",
      project: { userId: "user-owner" },
    });
    assert.deepEqual((capturedArgs as { orderBy: unknown }).orderBy, [
      { updatedAt: "desc" },
      { createdAt: "desc" },
    ]);
    assert.deepEqual((capturedArgs as { select: unknown }).select, {
      id: true,
      role: true,
      type: true,
      createdAt: true,
    });
    assert.equal((capturedArgs as { include?: unknown }).include, undefined);
  });

  it("returns null when project has no messages or is not owned by user", async () => {
    const mockDb: MessageStatusDbClient = {
      message: {
        findFirst: async () => null,
      },
    };

    const result = await getLatestMessageStatus(mockDb, {
      projectId: "proj-other-user",
      userId: "user-1",
    });
    assert.equal(result, null);
  });
});
