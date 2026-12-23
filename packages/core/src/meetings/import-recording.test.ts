import { describe, expect, it, vi } from "vitest";
import { flush } from "../primitives/async.test-support.js";
import type { AudioPiece } from "./import-recording.js";
import { importAudio } from "./import-recording.js";
import type { RecordingStore } from "./local-recording.js";
import { LocalRecording, newRecording } from "./local-recording.js";

const second = 48_000;

function fixture() {
  const blocks: Uint8Array[] = [];
  const captions = new Map<number, string>();
  const store: RecordingStore = {
    list: async () => [],
    create: async () => {},
    append: async (_, index, data) => {
      // Slower than the decoder, as a real disk is.
      await flush();
      blocks[index] = data;
    },
    sizes: async () => blocks.map((data) => data.length),
    read: async (_, index) => blocks[index]!,
    text: async (_, index) => captions.get(index),
    saveText: async (_, index, text) => {
      captions.set(index, text);
    },
    remove: async () => {},
  };
  const record = {
    ...newRecording({ id: "bot", name: "Bot", spaceId: "space", threadId: "thread" }),
    firstCaptionSeconds: undefined,
    imported: { name: "memo.m4a", seconds: 25 },
  };
  return { blocks, store, record };
}

const piece = (sampleRate: number, frames: number): AudioPiece => ({
  channels: [new Float32Array(frames).fill(0.5), new Float32Array(frames).fill(0.25)],
  sampleRate,
});

describe("importing a file", () => {
  it("stores each piece before decoding the next", async () => {
    const { blocks, store, record } = fixture();
    const recording = new LocalRecording(record, store, vi.fn(), () => {});
    let furthestAhead = 0;
    async function* pieces() {
      for (let decoded = 0; decoded < 120; decoded++) {
        furthestAhead = Math.max(furthestAhead, decoded - blocks.length);
        yield piece(48_000, 48_000);
      }
    }
    await importAudio(pieces(), recording, new AbortController().signal);
    expect(blocks).toHaveLength(120);
    expect(furthestAhead).toBe(0);
  });

  it("mixes to mono and resamples without drifting across pieces", async () => {
    const { blocks, store, record } = fixture();
    const recording = new LocalRecording(record, store, vi.fn(), () => {});
    async function* pieces() {
      for (let i = 0; i < 441; i++) yield piece(44_100, 1000);
    }
    await importAudio(pieces(), recording, new AbortController().signal);
    await recording.close();
    const bytes = blocks.reduce((sum, block) => sum + block.length, 0);
    expect(Math.abs(bytes - 10 * second)).toBeLessThanOrEqual(2);
    expect(new Int16Array(blocks[0]!.buffer)[100]).toBe(Math.round(0.375 * 0x7fff));
  });

  it("does not transcribe a part twice after a reload", async () => {
    const { store, record } = fixture();
    const transcribe = vi
      .fn<(wav: Uint8Array) => Promise<string>>()
      .mockResolvedValueOnce("one")
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce("two")
      .mockResolvedValueOnce("three");
    let state: { text: string; complete: boolean; paused: boolean; transcribedMs: number };
    const first = new LocalRecording(record, store, transcribe, (next) => {
      state = next;
    });
    async function* pieces() {
      for (let i = 0; i < 25; i++) yield piece(24_000, 24_000);
    }
    await importAudio(pieces(), first, new AbortController().signal);
    expect(transcribe).not.toHaveBeenCalled();
    await first.finish();
    await vi.waitFor(() => expect(state.paused).toBe(true));
    await first.close();

    const second = new LocalRecording(record, store, transcribe, (next) => {
      state = next;
    });
    await second.recover();
    expect(state!).toMatchObject({ text: "one", transcribedMs: 10_000, complete: false });
    await second.retry();
    expect(state!).toMatchObject({ text: "one two three", transcribedMs: 25_000, complete: true });
    expect(transcribe).toHaveBeenCalledTimes(4);
  });
});
