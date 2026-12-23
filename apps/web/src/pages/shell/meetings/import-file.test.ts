import { wavHeader } from "@rakazo/core";
import {
  BufferTarget,
  EncodedPacket,
  EncodedVideoPacketSource,
  Output,
  WebMOutputFormat,
} from "mediabunny";
import { describe, expect, it } from "vitest";
import { readRecordingFile } from "./import-file";

const rate = 8000;

function wav(seconds: number, keep = 1) {
  const bytes = seconds * rate * 2;
  const file = new Uint8Array(44 + bytes).fill(8);
  file.set(wavHeader(bytes, { sampleRate: rate, channels: 1 }));
  return new File([file.subarray(0, 44 + bytes * keep)], "memo.wav", { lastModified: 1_700_000 });
}

async function decodedSeconds(file: File) {
  const source = await readRecordingFile(file);
  if (typeof source !== "object") throw new Error(source);
  let frames = 0;
  for await (const piece of source.pieces()) frames += piece.channels[0]!.length;
  return { source, seconds: frames / rate };
}

describe("reading a chosen file", () => {
  it("states the length and date, then yields the sound in pieces", async () => {
    const { source, seconds } = await decodedSeconds(wav(3));
    expect(source).toMatchObject({ name: "memo.wav", date: 1_700_000, seconds: 3 });
    expect(seconds).toBe(3);
  });

  it("yields what a cut-off file still holds", async () => {
    const { seconds } = await decodedSeconds(wav(4, 0.5));
    expect(seconds).toBe(2);
  });

  it("says a file cannot be read", async () => {
    expect(await readRecordingFile(new File(["not audio"], "notes.mp3"))).toBe("unreadable");
  });

  it("says a video without a sound track has no sound", async () => {
    const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
    const video = new EncodedVideoPacketSource("vp8");
    output.addVideoTrack(video);
    await output.start();
    await video.add(new EncodedPacket(new Uint8Array(16), "key", 0, 1), {
      decoderConfig: { codec: "vp8", codedWidth: 16, codedHeight: 16 },
    });
    await output.finalize();
    const file = new File([output.target.buffer!], "screen.webm");
    expect(await readRecordingFile(file)).toBe("noSound");
  });
});
