// A file made elsewhere needs the same storage as a recording, but no microphone.
export function canImportRecording() {
  return Boolean(
    window.isSecureContext &&
      typeof BroadcastChannel !== "undefined" &&
      typeof indexedDB !== "undefined" &&
      typeof navigator.locks?.request === "function",
  );
}

export function canRecordMeeting() {
  return canImportRecording() && typeof navigator.mediaDevices?.getUserMedia === "function";
}
