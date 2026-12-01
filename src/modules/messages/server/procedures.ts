import { protectedProcedure, createTRPCRouter } from "@/trpc/init";
import { z } from "zod";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import { inngest } from "@/inngest/client";
import { TRPCError } from "@trpc/server";
import { consumeCredits, refundCreditForUserMessage } from "@/lib/usage";
import { classifyInngestDispatchError } from "@/lib/inngest-errors";
import { logger } from "@/lib/logger";


export interface LatestMessageStatus {
  id: string;
  role: "USER" | "ASSISTANT";
  type: "RESULT" | "ERROR";
  createdAt: Date;
}

export interface MessageStatusDbClient {
  message: {
    findFirst: (args: {
      where: {
        projectId: string;
        project: {
          userId: string;
        };
      };
      orderBy: Array<{ updatedAt: "desc" } | { createdAt: "desc" }>;
      select: {
        id: true;
        role: true;
        type: true;
        createdAt: true;
      };
    }) => Promise<LatestMessageStatus | null>;
  };
}

/**
 * Fetches only the minimal scalar fields of the latest message for a project
 * owned by `userId`, avoiding any Fragment/files JSON retrieval.
 */
export async function getLatestMessageStatus(
  db: MessageStatusDbClient,
  { projectId, userId }: { projectId: string; userId: string }
): Promise<LatestMessageStatus | null> {
  return await db.message.findFirst({
    where: {
      projectId,
      project: {
        userId,
      },
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      role: true,
      type: true,
      createdAt: true,
    },
  });
}

export const messagesRouter = createTRPCRouter({
  getStatus: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1, { message: "Project ID is required" }),
      })
    )
    .query(async ({ input, ctx }) => {
      return await getLatestMessageStatus(prisma, {
        projectId: input.projectId,
        userId: ctx.auth.userId,
      });
    }),

  getMany: protectedProcedure
     .input(
      z.object({
        projectId: z.string().min(1, {message: "Project ID is required"}),
      }),

    )


    .query(async ( { input,ctx } ) => {
      const messages = await prisma.message.findMany({
        where : {
          projectId: input.projectId,

          project: {
            userId: ctx.auth.userId, 
          },
          },


        include: {
          fragments: true,
        },


        orderBy: [
          { updatedAt: "asc" },
          { createdAt: "asc" },
        ],
      });
      return messages;
    }),




  create: protectedProcedure
    .input(
      z.object({
        value: z.string()
         .min(1, {message: "Value is required"})
        .max(1000, { message: "Value is too long "}),
      
        projectId: z.string().min(1, {message: "Project ID is required"}),
      }),

    )
    .mutation(async ({ input, ctx }) => {

      const existingProject = await prisma.project.findUnique({
        where: {
          id: input.projectId,
          userId: ctx.auth.userId,
        },
          
      });

      if( !existingProject) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
      }


      const userMessageId = randomUUID();
      let consumption;

      try {
        consumption = await consumeCredits();
      } catch (error) {
        if (error instanceof Error) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Something went wrong",
          });
        } else {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: "You have exceeded your free credits",
          });
        }
      }

      const originalWindowExpire = consumption.expire?.toISOString() ?? null;

      let createdMessage;
      try {
        createdMessage = await prisma.message.create({
          data: {
            id: userMessageId,
            projectId: input.projectId,
            content: input.value,
            role: "USER",
            type: "RESULT",
          },
        });
      } catch (dbErr) {
        logger.error("messages.create", "Failed to create message", {
          userId: ctx.auth.userId,
          projectId: input.projectId,
          userMessageId,
          error: dbErr,
        });
        // Compensate credit synchronously:
        await refundCreditForUserMessage({
          userId: ctx.auth.userId,
          userMessageId,
          originalWindowExpire,
        }).catch((refundErr) => {
          logger.error("messages.create", "Compensation refund failed after DB error", {
            userMessageId,
            userId: ctx.auth.userId,
            error: refundErr,
          });
        });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to create message. Please try again.",
        });
      }

      try {
        await inngest.send({
          id: userMessageId,
          name: "code-agent/run",
          data: {
            value: input.value,
            projectId: input.projectId,
            userMessageId,
            userId: ctx.auth.userId,
            originalWindowExpire,
          },
        });
      } catch (dispatchErr) {
        const errorType = classifyInngestDispatchError(dispatchErr);
        if (errorType === "DEFINITE_REJECTION") {
          logger.error("messages.create", "Inngest definitely rejected event, compensating credit", {
            userMessageId,
            projectId: input.projectId,
            userId: ctx.auth.userId,
            error: dispatchErr,
          });
          await refundCreditForUserMessage({
            userId: ctx.auth.userId,
            userMessageId,
            originalWindowExpire,
          }).catch((refundErr) => {
            logger.error("messages.create", "Compensation refund failed on dispatch rejection", {
              userMessageId,
              userId: ctx.auth.userId,
              error: refundErr,
            });
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Generation dispatch failed. Credit has been refunded.",
          });
        }

        // Ambiguous network error (timeout, 504, connection reset):
        // DO NOT refund at the API layer. The event may have been accepted.
        logger.error("messages.create", "Ambiguous Inngest dispatch error, retaining credit", {
          userMessageId,
          projectId: input.projectId,
          userId: ctx.auth.userId,
          error: dispatchErr,
        });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Generation request timed out or dispatch delayed. Please check project status shortly.",
        });
      }

      return createdMessage;
    }),
});