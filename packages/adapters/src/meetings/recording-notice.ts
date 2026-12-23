/** Posted to the meeting chat when the bot joins, whichever provider runs it. */
export function meetingRecordingNotice(liveVoice: boolean) {
  const recordingNotice = "Bounce Bot is capturing audio to create a meeting transcript.";
  const liveNotice =
    " If enabled, it also processes speech in real time with AI services and may reply aloud when addressed by name.";
  return liveVoice ? recordingNotice + liveNotice : recordingNotice;
}
