import { Trans } from "@lingui/react/macro";
import type { ImportSource } from "@rakazo/core";
import { recordedTime, transcriptTime } from "@rakazo/i18n/meeting";
import { Button } from "@rakazo/ui-web";
import { useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import type { ImportProblem } from "./import-file";

/** Choosing a file only reads its details. Nothing is decoded or sent before Transcribe. */
export function ImportPicker({
  onBack,
  onStart,
}: {
  onBack?: () => void;
  onStart: (file: ImportSource) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  const [chosen, setChosen] = useState<ImportSource | ImportProblem | "checking">();

  async function choose(file: File) {
    const request = ++latest.current;
    setChosen("checking");
    let result: ImportSource | ImportProblem;
    try {
      const { readRecordingFile } = await import("./import-file");
      result = await readRecordingFile(file);
    } catch {
      result = "unreadable";
    }
    if (request === latest.current) setChosen(result);
  }

  const source = typeof chosen === "object" ? chosen : undefined;
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept="audio/*,video/*,.m4a,.mp3,.wav,.mp4,.mov,.webm"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void choose(file);
        }}
      />
      {source ? (
        <p dir="auto" className="wrap-anywhere">
          {source.name}
          <span className="flex gap-3 text-body-sm text-muted-foreground">
            <span>{recordedTime(source.date)}</span>
            <span className="tabular-nums">{transcriptTime(source.seconds * 1000)}</span>
          </span>
        </p>
      ) : chosen === "noSound" ? (
        <Notice tone="error">
          <Trans>This file has no sound.</Trans>
        </Notice>
      ) : chosen === "unreadable" ? (
        <Notice tone="error">
          <Trans>Could not read this file.</Trans>
        </Notice>
      ) : chosen === "unsupported" ? (
        <Notice tone="error">
          <Trans>This browser cannot read the sound in this file.</Trans>
        </Notice>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onClick={onBack}>
          <Trans>Back to meetings</Trans>
        </Button>
        <Button
          variant={source ? "outline" : "default"}
          disabled={chosen === "checking"}
          onClick={() => input.current?.click()}
        >
          <Trans>Choose file</Trans>
        </Button>
        {source ? (
          <Button onClick={() => onStart(source)}>
            <Trans>Transcribe</Trans>
          </Button>
        ) : null}
      </div>
    </>
  );
}
