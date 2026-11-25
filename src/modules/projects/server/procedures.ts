import { protectedProcedure, createTRPCRouter } from "@/trpc/init";
import { z } from "zod";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import { inngest } from "@/inngest/client";
import { generateSlug } from "random-word-slugs";
import { TRPCError } from "@trpc/server";
import { consumeCredits, refundCreditForUserMessage } from "@/lib/usage";
import { classifyInngestDispatchError } from "@/lib/inngest-errors";
import { logger } from "@/lib/logger";


export const projectsRouter = createTRPCRouter({
  getOne: protectedProcedure
    .input(z.object({
      id: z.string().min(1, { message: "Project ID is required" }),
    }))
    .query(async ({ input, ctx }) => {
      const eproject = await prisma.project.findUnique({
        where: {
          id: input.id,
          userId: ctx.auth.userId,
        },
      });

      if (!eproject) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Project not found",
        });
      }
      return eproject;
    }),

  getMany: protectedProcedure
    .query(async ({ ctx }) => {
      const projects = await prisma.project.findMany({

        where: {
          userId: ctx.auth.userId,
        },

        orderBy: {
          updatedAt: "desc",
        },
      });

      return projects;
    }),


  delete: protectedProcedure
    .input(z.object({
      ids: z.array(z.string().min(1)),
    }))
    .mutation(async ({ input, ctx }) => {
      const { ids } = input;
      const result = await prisma.project.deleteMany({
        where: {
          id: { in: ids },
          userId: ctx.auth.userId,
        },
      });
      return { count: result.count };
    }),


  // if (!project) {
  //   throw new TRPCError({
  //     code: "NOT_FOUND",
  //     message: "Project not found",
  //   });
  // }



  create: protectedProcedure
    .input(
      z.object({
        value: z.string()
          .min(1, { message: "Value is required" })
          .max(1000, { message: "Value is too long " }),
      }),
    )
    .mutation(async ({ input, ctx }) => {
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

      let createdProject;
      try {
        createdProject = await prisma.project.create({
          data: {
            userId: ctx.auth.userId,
            name: generateSlug(2, {
              format: "kebab",
            }),
            messages: {
              create: {
                id: userMessageId,
                content: input.value,
                role: "USER",
                type: "RESULT",
              },
            },
          },
          include: {
            messages: true,
          },
        });
      } catch (dbErr) {
        logger.error("projects.create", "Failed to create project", {
          userId: ctx.auth.userId,
          userMessageId,
          error: dbErr,
        });
        // Compensate credit synchronously:
        await refundCreditForUserMessage({
          userId: ctx.auth.userId,
          userMessageId,
          originalWindowExpire,
        }).catch((refundErr) => {
          logger.error("projects.create", "Compensation refund failed after DB error", {
            userId: ctx.auth.userId,
            userMessageId,
            error: refundErr,
          });
        });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to create project. Please try again.",
        });
      }

      try {
        await inngest.send({
          id: userMessageId,
          name: "code-agent/run",
          data: {
            value: input.value,
            projectId: createdProject.id,
            userMessageId,
            userId: ctx.auth.userId,
            originalWindowExpire,
          },
        });
      } catch (dispatchErr) {
        const errorType = classifyInngestDispatchError(dispatchErr);
        if (errorType === "DEFINITE_REJECTION") {
          logger.error("projects.create", "Inngest definitely rejected event, compensating credit", {
            userId: ctx.auth.userId,
            projectId: createdProject.id,
            userMessageId,
            error: dispatchErr,
          });
          await refundCreditForUserMessage({
            userId: ctx.auth.userId,
            userMessageId,
            originalWindowExpire,
          }).catch((refundErr) => {
            logger.error("projects.create", "Compensation refund failed on dispatch rejection", {
              userId: ctx.auth.userId,
              projectId: createdProject.id,
              userMessageId,
              error: refundErr,
            });
          });
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Generation dispatch failed. Credit has been refunded.",
          });
        }

        logger.error("projects.create", "Ambiguous Inngest dispatch error, retaining credit", {
          userId: ctx.auth.userId,
          projectId: createdProject.id,
          userMessageId,
          error: dispatchErr,
        });
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "Generation request timed out or dispatch delayed. Please check project status shortly.",
        });
      }

      return createdProject;
    }),
});