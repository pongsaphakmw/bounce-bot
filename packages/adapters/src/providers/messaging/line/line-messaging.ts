import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { uploadSizeFromEnv } from "@rakazo/core";
import { z } from "zod";
import type { MessagingPlatform } from "../../../messaging/chat-sdk-surface.js";
import type { DeploymentMessagingProviderCodec } from "../../../messaging/deployment-messaging-settings.js";
import { defineMessagingPlatform } from "../../../messaging/messaging-platform-descriptor.js";
import type { LineAdapterConfig } from "./line-adapter.js";
import { LineAdapter } from "./line-adapter.js";
import { isLineQuotaError, isPermanentLineError } from "./line-api.js";
import { lineOutbound } from "./line-text.js";

/** The channel secret is a mount gate: without it a forged webhook could not be told apart. */
export const lineMessaging = defineMessagingPlatform({
  env: {
    lineChannelAccessToken: { name: "LINE_CHANNEL_ACCESS_TOKEN", required: true },
    lineChannelSecret: { name: "LINE_CHANNEL_SECRET", required: true },
    /** Inbound files download up to the deployment's upload limit (MAX_UPLOAD_SIZE_MB). */
    lineMediaMaxBytes: { read: uploadSizeFromEnv },
  },
  mount(env) {
    return createLinePlatform({
      accessToken: env.lineChannelAccessToken,
      channelSecret: env.lineChannelSecret,
      mediaMaxBytes: env.lineMediaMaxBytes ?? ATTACHMENT_MAX_BYTES,
    });
  },
});

export function createLinePlatform(config: LineAdapterConfig): MessagingPlatform {
  const adapter = new LineAdapter(config);
  return {
    provider: "line",
    outbound: lineOutbound,
    // Outgoing files would need a public address for a private file, so they stay in the app.
    capabilities: { direct: true, groups: false, receipt: "typing", files: false },
    adapter,
    get address() {
      return adapter.address;
    },
    resolveAddress: (signal) => adapter.resolveAddress(signal),
    postOnce: (threadId, message, idempotencyKey) =>
      adapter.postOnce(
        threadId,
        typeof message === "string" ? message : { markdown: message.markdown },
        idempotencyKey,
      ),
    isPermanentSendError: isPermanentLineError,
    sendErrorCode: (error) => (isLineQuotaError(error) ? "quota_exceeded" : undefined),
  };
}

const LineDeploymentSchema = z.object({
  provider: z.literal("line"),
  enabled: z.boolean().default(true),
  channelAccessToken: z.string().trim().min(1).max(16_384),
  channelSecret: z.string().trim().min(1).max(16_384),
});

/** A LINE channel entered in the server's messaging settings. */
export const lineDeploymentCodec: DeploymentMessagingProviderCodec<
  z.infer<typeof LineDeploymentSchema>
> = {
  provider: "line",
  parse: (raw) => LineDeploymentSchema.parse(raw),
  summarize: (config) => ({ provider: config.provider, enabled: config.enabled }),
  mount: (config) =>
    createLinePlatform({
      accessToken: config.channelAccessToken,
      channelSecret: config.channelSecret,
      mediaMaxBytes: ATTACHMENT_MAX_BYTES,
    }),
};
