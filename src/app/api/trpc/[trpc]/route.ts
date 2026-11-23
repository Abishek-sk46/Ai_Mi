import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { createTRPCContext, TRPC_LOGGED_FLAG } from '@/trpc/init';
import { appRouter } from '@/trpc/routers/_app';

const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: '/api/trpc',
    req,
    router: appRouter,
    createContext: createTRPCContext,
    onError: ({ error, path, type }) => {
      // Avoid duplicate logging if the procedure timing middleware already recorded the error
      if (
        error &&
        typeof error === "object" &&
        (error as unknown as Record<string, unknown>)[TRPC_LOGGED_FLAG]
      ) {
        return;
      }

      console.error(
        JSON.stringify({
          level: "error",
          source: "trpc-handler",
          path: path ?? "<unknown>",
          type: type ?? "<unknown>",
          errorCode: error.code,
          message: error.message,
          timestamp: new Date().toISOString(),
        })
      );
    },
  });

export { handler as GET, handler as POST };
