import {
  MeetingCalendarConnectRejected,
  MeetingCalendarConnectUnavailable,
} from "@rakazo/adapter-kit";
import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const SCOPES = `${GOOGLE_EVENTS_SCOPE} https://www.googleapis.com/auth/userinfo.email`;
const MAX_TOKEN_BYTES = 64 * 1024;

export interface GoogleOAuthClient {
  clientId: string;
  clientSecret: string;
  fetch?: typeof globalThis.fetch;
}

export function googleAuthorizationUrl(input: {
  clientId: string;
  state: string;
  challenge: string;
  redirectUri: string;
}) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: SCOPES,
    access_type: "offline",
    prompt: "consent",
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

/** Posts a form to Google's token endpoint. Its reply holds credentials: never log or wrap it. */
export function requestGoogleToken(
  client: GoogleOAuthClient,
  form: Record<string, string>,
  signal: AbortSignal,
) {
  return (client.fetch ?? fetch)(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...form,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }),
    redirect: "error",
    signal,
  });
}

export async function readGoogleTokenReply<T extends z.ZodType>(
  response: Response,
  schema: T,
  signal: AbortSignal,
): Promise<z.output<T>> {
  try {
    return schema.parse(await readBoundedJsonResponse<unknown>(response, MAX_TOKEN_BYTES, signal));
  } catch {
    // A parse error can quote the body, so it is not kept as a cause.
    throw new Error("Calendar OAuth token reply could not be read.");
  }
}

/** Exchanges a sign-in code. No calendar has changed if this fails. */
export async function redeemGoogleCode(
  client: GoogleOAuthClient,
  input: { code: string; verifier: string; redirectUri: string },
  signal: AbortSignal,
) {
  try {
    const response = await requestGoogleToken(
      client,
      {
        code: input.code,
        code_verifier: input.verifier,
        redirect_uri: input.redirectUri,
        grant_type: "authorization_code",
      },
      signal,
    );
    if (response.status === 400) {
      const refused = await readGoogleTokenReply(response, z.object({ error: z.string() }), signal);
      if (refused.error === "invalid_grant" || refused.error === "access_denied") {
        throw new MeetingCalendarConnectRejected(
          "Could not authorize the calendar. Start sign-in again.",
        );
      }
      throw new Error("Calendar OAuth token exchange was rejected by the authorization server.");
    }
    if (!response.ok) {
      cancelResponseBody(response);
      throw new Error(`Calendar OAuth token exchange returned HTTP ${response.status}.`);
    }
    const reply = await readGoogleTokenReply(
      response,
      z.object({ refresh_token: z.string().min(1), scope: z.string().optional() }),
      signal,
    );
    return { refreshToken: reply.refresh_token, scopes: reply.scope?.split(" ") };
  } catch (error) {
    if (error instanceof MeetingCalendarConnectRejected) throw error;
    throw new MeetingCalendarConnectUnavailable("Calendar OAuth token exchange failed.", {
      cause: error,
    });
  }
}
