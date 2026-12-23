import type { KeyObject } from "node:crypto";
import { createPrivateKey } from "node:crypto";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem, withTransactionRetry } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { advisoryLock } from "../../locks/advisory-lock.js";
import { EncryptedSecretStore, isPermanentDecryptFailure } from "../../secrets/secrets.js";
import { createWebPushKeyPair } from "./web-push-crypto.js";

const SETTINGS_ID = "default";
const RECORD_ID = "web-push:server-key";

type SavedPair = { publicKey: string; cipher: string };
export type WebPushKeyPair = { publicKey: string; privateKey: KeyObject };

/**
 * The server's key pair for pushes to browsers. The first process that needs it makes it, under a
 * lock, so every process signs with the same one. A private half that no longer decrypts, as after
 * `ENCRYPTION_KEY` changed, is replaced: browsers then subscribe again with the new public half.
 */
export class WebPushKeys {
  private readonly encryption: EncryptedSecretStore;
  private opened?: { cipher: string; pair: WebPushKeyPair };

  constructor(
    private readonly prisma: PrismaClient,
    encryptionKey: string,
  ) {
    this.encryption = new EncryptedSecretStore(encryptionKey);
  }

  /** Read on every use, so a pair another process replaced is never signed with. */
  async current(): Promise<WebPushKeyPair> {
    const saved =
      (await runAsSystem("read the browser push key", () => savedPair(this.prisma))) ??
      (await this.make());
    try {
      return await this.open(saved);
    } catch (error) {
      if (!isPermanentDecryptFailure(error)) throw error;
      getLogger().warn("browser push key cannot be decrypted; making a new one");
      return this.open(await this.make(saved.cipher));
    }
  }

  private async open(saved: SavedPair): Promise<WebPushKeyPair> {
    if (this.opened?.cipher === saved.cipher) return this.opened.pair;
    const privateKey = createPrivateKey(await this.encryption.load(saved.cipher, RECORD_ID));
    const pair = { publicKey: saved.publicKey, privateKey };
    this.opened = { cipher: saved.cipher, pair };
    return pair;
  }

  /** Saves a new pair unless another process already has; `unreadable` is the one to replace. */
  private make(unreadable?: string): Promise<SavedPair> {
    return runAsSystem("make the browser push key", () =>
      withTransactionRetry(() =>
        this.prisma.$transaction(async (tx) => {
          await advisoryLock(tx, "web-push-keys", SETTINGS_ID, "joined");
          const saved = await savedPair(tx);
          if (saved && saved.cipher !== unreadable) return saved;
          const pair = createWebPushKeyPair();
          const sealed = await this.encryption.put(
            pair.privateKey,
            {
              operationId: "web-push.key",
              traceId: "web-push.key",
              spaceId: "",
              userId: "",
              signal: new AbortController().signal,
            },
            { recordId: RECORD_ID },
          );
          const data = {
            webPushPublicKey: pair.publicKey,
            webPushPrivateKeyCipher: sealed.ciphertext,
          };
          await tx.deploymentSettings.upsert({
            where: { id: SETTINGS_ID },
            create: { id: SETTINGS_ID, ...data },
            update: data,
          });
          return { publicKey: pair.publicKey, cipher: sealed.ciphertext };
        }),
      ),
    );
  }
}

async function savedPair(
  db: Pick<Prisma.TransactionClient, "deploymentSettings">,
): Promise<SavedPair | undefined> {
  const row = await db.deploymentSettings.findUnique({
    where: { id: SETTINGS_ID },
    select: { webPushPublicKey: true, webPushPrivateKeyCipher: true },
  });
  return row?.webPushPublicKey && row.webPushPrivateKeyCipher
    ? { publicKey: row.webPushPublicKey, cipher: row.webPushPrivateKeyCipher }
    : undefined;
}
