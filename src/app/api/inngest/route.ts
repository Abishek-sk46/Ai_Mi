import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { codeAgentFunctions } from "@/inngest/functions";

// Allow Inngest steps up to the maximum allowable duration on Vercel Serverless Functions
export const maxDuration = 300;

// Create an API that serves zero functions
export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    /* your functions will be passed here later! */
    codeAgentFunctions,
  ],
});
