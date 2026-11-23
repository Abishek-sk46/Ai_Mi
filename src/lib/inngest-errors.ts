export type InngestDispatchOutcome = "DEFINITE_REJECTION" | "AMBIGUOUS";

/**
 * Classifies errors thrown by inngest.send() into definite rejections vs ambiguous errors.
 * Strictly adheres to Inngest SDK 3.54.2 error formatting.
 */
export function classifyInngestDispatchError(error: unknown): InngestDispatchOutcome {
  if (!(error instanceof Error)) {
    return "AMBIGUOUS";
  }

  // 1. Client-side pre-send validation: no network request was ever made
  if (
    error.message.includes("We couldn't find an event key") ||
    error.message.includes("Failed to send event") ||
    error.message.includes("`inngest.send()` called with no events")
  ) {
    return "DEFINITE_REJECTION";
  }

  // 2. Parse Inngest API status code formatted by getResponseError()
  const statusMatch = error.message.match(/^Inngest API Error:\s*(\d{3})\b/i);
  if (statusMatch) {
    const statusCode = parseInt(statusMatch[1], 10);

    // Definite non-retriable client/auth rejections
    switch (statusCode) {
      case 400: // Cannot process event payload
      case 401: // Event key not found
      case 403: // Forbidden
      case 404: // Endpoint / key not found
      case 413: // Event payload too large
        return "DEFINITE_REJECTION";

      // 408, 429, 5xx, and other codes are ambiguous
      default:
        return "AMBIGUOUS";
    }
  }

  // 3. All other exceptions (fetch network errors, unknown errors) default to ambiguous
  return "AMBIGUOUS";
}
