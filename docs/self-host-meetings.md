# Meeting bots

A meeting bot can join Zoom, Google Meet, or Microsoft Teams work meetings and bring back a speaker-labeled transcript. Open **Meetings** in the bot chat and enter the attendee link. Use a meeting where you're allowed to capture audio and create a transcript. Admit the bot from the waiting room when prompted and grant the meeting platform's capture permission.

For new joins from updated clients, the speaker-labeled transcript is shared with the Space and appears in **Artifacts** for that bot. Ask the bot about the call in its regular chat. It can see that the meeting ended while the transcript is still processing and can read the transcript once ready. The member who started the meeting can open or delete the original in **Meetings**. Deleting the original also removes its artifact. To add an older transcript, open it and select **Share transcript with Space**. Meetings are available in web, desktop and mobile.

## Configure a deployment

If **Meetings** only shows **Record in-person meeting**, check the meeting provider and Space access below. Local recording uses the microphone. Its captions use [Voice settings](./self-host-models.md#voice). Joining a Google Meet, Zoom or Teams link requires a separate meeting provider: [Recall.ai](#recallai), a hosted service, or [Attendee](#attendee-on-your-own-server), which you run. Calendar access is optional.

### Recall.ai

1. Create a Recall.ai workspace and find its region and API key. The workspace pays for capture and transcription by the minute.
2. Add a status webhook at `https://api.example.com/api/meetings/events`, replacing the example origin with your [public API origin](./self-host-webhooks.md). Subscribe to bot lifecycle events, `recording.done`, `recording.failed`, `transcript.done` and `transcript.failed`. Copy the signing secret.
3. Set the following variables on both the API and worker. For Compose, edit the deployment’s `.env` file. Keep the key and signing secret out of chat.

| Setting                     | Value                                                                            |
| --------------------------- | -------------------------------------------------------------------------------- |
| `MEETING_PROVIDER`          | Use `recall` for Recall.ai. Leave empty to disable new joins.                    |
| `MEETING_API_KEY`           | API credential from the provider workspace.                                      |
| `MEETING_REGION`            | Workspace's region.                                                              |
| `MEETING_WEBHOOK_SECRET`    | Signing secret for the workspace's status webhooks.                              |
| `MEETING_WEBHOOK_SIGNATURE` | `webhook` by default. Set `svix` for older workspaces that use endpoint secrets. |
| `MEETING_SPACE_IDS`         | Use `*` for every Space or list Space IDs. Leave empty for no access.            |

Separate Space IDs with commas. App-wide access includes Spaces created after deployment.

Recreate the API and worker with the updated environment (for Compose, run `docker compose up -d api worker` with your usual Compose file options). Reopen **Meetings** in a bot chat in an allowed Space. **Meeting link** should now appear. If the provider is connected but the Space is disabled, check `MEETING_SPACE_IDS` on both services.

Each Space can use or reserve up to 20 meetings per UTC day. A meeting can record for up to two hours.

With Recall.ai the server configures audio-only capture and 24-hour provider retention. Once Rakazo imports the transcript it requests removal of the provider copy of the recording. Rakazo stores the transcript under the Space's content-encryption policy.

### Attendee on your own server

[Attendee](https://github.com/attendee-labs/attendee) is a meeting bot server you host. It is a separate project under its own license (Elastic License 2.0).

1. Run Attendee following its instructions, create a project, and create an API key.
2. In the project's webhook settings, add `https://api.example.com/api/meetings/events` with the `bot.state_change` trigger, replacing the example origin with your [public API origin](./self-host-webhooks.md). Copy the webhook secret. If that origin is private, Attendee must be configured to allow it.
3. Set these on both the API and worker, then recreate them.

| Setting                  | Value                                                                         |
| ------------------------ | ----------------------------------------------------------------------------- |
| `MEETING_PROVIDER`       | `attendee`                                                                    |
| `MEETING_API_URL`        | Attendee's origin, such as `https://attendee.example.com`.                    |
| `MEETING_API_KEY`        | The Attendee API key.                                                         |
| `MEETING_WEBHOOK_SECRET` | The webhook secret, as Attendee shows it.                                     |
| `MEETING_SPACE_IDS`      | Use `*` for every Space or list Space IDs. Leave empty for no access.         |
| `MEETING_TRANSCRIPTION`  | Optional JSON object sent as Attendee's `transcription_settings` on each bot. |

The API key travels to `MEETING_API_URL`, so it must use HTTPS. For a server on a network you trust, set `MEETING_API_ALLOW_INSECURE_HTTP=true`; loopback addresses need no setting. `MEETING_REGION` and `MEETING_WEBHOOK_SIGNATURE` are not used.

Without `MEETING_TRANSCRIPTION`, Attendee chooses: the platform's captions for Google Meet and Teams, in the language the platform picks, and Deepgram for Zoom, which needs a Deepgram key in the Attendee project. With the branded camera on, Zoom uses captions too.

For the [branded camera and live voice](#add-the-branded-camera-and-live-voice), enable voice agents in Attendee (`ENABLE_VOICE_AGENTS=true`) and run its webpage streamer service. If Attendee limits voice agent addresses, allow your `MEETING_PUBLIC_ORIGIN`.

Zoom needs your own Zoom app configured in Attendee. Joining meetings hosted by other Zoom accounts also needs Zoom's approval of that app.

Calendar scheduling works with [Google Calendar](#google-calendar-with-attendee) or [CalDAV](#use-a-caldav-calendar-instead).

The bot waits three minutes to be admitted and stays at most two hours. It leaves soon after everyone else has left. If nobody ever joins, it leaves after about 13 minutes of silence, which also applies to a meeting that stays silent that long.

Only the transcript is imported, so the bot asks Attendee for no audio or video file. The exception is Zoom with the camera on: Attendee asks that host for recording permission only when it records a file, so it records one, which needs Attendee's file storage. With a speech-to-text service instead of captions, Attendee holds short audio clips while it transcribes them. It can also save screenshots of join errors to its file storage.

Attendee keeps meeting data until it is deleted. Rakazo asks it to delete a bot's transcript, participants and any recording after importing the transcript, or when nothing could be transcribed. If only part was transcribed, or the bot crashed during the meeting, Rakazo imports what there is and notes on the meeting that parts are missing. When a bot is deleted in Rakazo during a meeting, Rakazo deletes the data once the Attendee bot has finished, and stops trying after about two days. Data stays until you remove it in Attendee if the Attendee bot never finishes, or if its transcript is not ready within 15 minutes. Attendee also keeps each bot's record, including the meeting link.

## Test without joining an external meeting

Set `MEETING_PROVIDER=emulator` in a development process. The emulator immediately admits the bot and returns a synthetic transcript after you select **Leave meeting**.

Run the web flow through the local emulator with:

```sh
pnpm test:e2e -- --spec=meeting-transcript.spec.ts
```

## Add the branded camera and live voice

Set `MEETING_PUBLIC_ORIGIN` to the public HTTPS origin serving the API on both the API and worker. The meeting bot displays the Rakazo mark and its name on camera. Generate a dedicated `MEETING_SIGNING_KEY` with `openssl rand -hex 32` and set it to the same value on the API and worker. It signs access to the camera page. The meeting provider needs access to `/api/meetings/media` and its assets on that origin.

Enable `MEETING_LIVE_VOICE=true` on the API and worker to let the bot listen and reply when addressed. Voice-enabled bots tell participants in meeting chat that they process speech live and can reply aloud. Configure server-side speech recognition, speech synthesis, and a model for the bot. Live voice uses those connections and their usage limits. The bot receives recent meeting speech as context for replies. The camera page carries that context while it is connected and discards it when it reloads. The post-meeting transcript is imported independently and includes the bot's spoken replies where the meeting provider can attribute them.

## Schedule calendar meetings

First [enable meeting links](#configure-a-deployment) for the Space. Then choose Google Calendar or CalDAV.

On desktop, calendar sign-in opens the system browser and returns to Rakazo. Desktop sign-in requires a public HTTPS web origin.

### Google Calendar with Recall.ai

Set `MEETING_CALENDAR_CLIENT_ID` and `MEETING_CALENDAR_CLIENT_SECRET` on the API and worker to enable calendar scheduling. Both also need the same dedicated `MEETING_SIGNING_KEY` even if the branded camera is disabled. Create a Google OAuth web application for the deployment, enable the Google Calendar API, and register `/api/meetings/calendar/oauth/callback` on the web origin as its redirect URI. Request the read-only calendar-events and email scopes. The meeting provider receives the OAuth refresh token to keep the primary calendar in sync. Rakazo stores the provider's connection ID and your event selections. See the [Google Calendar setup guide](https://docs.recall.ai/docs/calendar-v2-google-calendar).

Send `calendar.update` and `calendar.sync_events` webhooks to `/api/meetings/calendar/webhook` on the public API origin. Use the workspace signing secret. If your workspace uses legacy per-endpoint Svix secrets, set `MEETING_CALENDAR_WEBHOOK_SECRET` to the calendar endpoint's signing secret.

### Google Calendar with Attendee

With `MEETING_PROVIDER=attendee`, Rakazo reads Google Calendar itself; Attendee's own calendar feature is not used. Set `MEETING_CALENDAR_CLIENT_ID`, `MEETING_CALENDAR_CLIENT_SECRET` and `MEETING_SIGNING_KEY` on the API and worker. Leave `MEETING_CALENDAR_PROVIDER` empty. With only one of the two client settings, startup stops and names the missing one. No calendar webhook or webhook secret is needed.

In Google Cloud:

1. Enable the Google Calendar API.
2. Create an OAuth client of type web application. Add your web origin followed by `/api/meetings/calendar/oauth/callback`, such as `https://app.example.com/api/meetings/calendar/oauth/callback`, as an authorized redirect URI.
3. On the consent screen, add the scopes `https://www.googleapis.com/auth/calendar.events.readonly` and `https://www.googleapis.com/auth/userinfo.email`. Rakazo cannot change a calendar with these.
4. For an external app, set the publishing status to **In production** before members rely on it. While it is **Testing**, Google [expires each member's sign-in after seven days](https://developers.google.com/identity/protocols/oauth2#expiration), and the calendar shows as disconnected.

Rakazo stores each member's refresh token on the calendar connection, sealed with `ENCRYPTION_KEY`, and reads the primary calendar every 5 minutes. A meeting booked less than that before it starts can be missed. Each connected member costs about 290 event requests a day, more for calendars with over 100 events in the next 14 days, plus token renewals and reads when someone opens **Meetings**.

Disconnecting asks Google to revoke the sign-in, on a best-effort basis. Google can revoke everything the member granted to that Google Cloud project, so use a project dedicated to calendar access. A member who connected the same Google account in another Space may need to connect it again there.

### Join calendar meetings

In a bot's **Meetings** view, open **Auto-join calendar meetings**, connect Google Calendar, and choose a single meeting or its recurring series. **Skip this meeting** overrides a series for that occurrence. **Stop joining this series** also clears individually selected occurrences for that bot in the series. The **Scheduled** label confirms the provider has reserved a bot. Guest admission and capture permissions still apply. Rakazo reserves meetings within the next 14 days and extends a recurring series as that window moves. Each Space can use or reserve up to 20 meetings per UTC day. A manual join also counts meetings in the past 24 hours. **Space limit reached** marks a selected event that still needs a reservation. Linked calendars with the same selected bot share one scheduled participant per occurrence. The session owner's selection controls whether the final transcript appears in the Space's Artifacts. If they withdraw before the bot starts joining, Rakazo can pass the reservation to an active member who still has that occurrence booked.

### Use a CalDAV calendar instead

Members whose meetings live in iCloud, Fastmail, Nextcloud, or another CalDAV server can connect that calendar instead of Google Calendar. Set `MEETING_CALENDAR_PROVIDER=caldav` on the API and worker, with `MEETING_PROVIDER` set to `recall` or `attendee` and the same `MEETING_SIGNING_KEY`. The Google OAuth settings and calendar webhook are not used.

In **Auto-join calendar meetings**, each member enters the server's CalDAV address, their username, and an app password created for Rakazo. For iCloud, the address is `https://caldav.icloud.com` and the username is the Apple Account email; create the app password at [account.apple.com](https://account.apple.com) under **Sign-In and Security**. Rakazo checks the account, then stores the address, username, and app password on the calendar connection, sealed with `ENCRYPTION_KEY`. Disconnecting deletes them, and revoking the app password disconnects the calendar at the next check.

Rakazo reads every event calendar in the account. It finds the Zoom, Google Meet, or Microsoft Teams link in an event's URL, location, or notes, and reserves a meeting bot with the provider's scheduled-join API. CalDAV servers send no change notifications, so Rakazo reads each connected calendar every 10 minutes and before each scheduled meeting. Selections, limits, and transcript sharing work as described above. Rakazo skips declined invitations when the invited address matches the login email or an email address the calendar server reports at sign-in.

Give timed events a timezone or set a default timezone on the calendar. Rakazo skips floating times it cannot resolve. If you move a calendar or event to a different server path, review your join and skip selections. They are scoped to the original calendar and event addresses so a copied invitation cannot inherit another calendar’s choices.

Use a public HTTPS address. Rakazo sends credentials only to that origin or, for iCloud, its assigned calendar server. Private network addresses and HTTP redirects are blocked.

Before changing `MEETING_CALENDAR_PROVIDER`, changing `MEETING_PROVIDER`, or removing calendar credentials, have members disconnect their calendars and wait for cleanup to finish. If you switched too early, restore the previous provider and credentials on the API and worker, finish disconnecting, then switch again. Only the previous provider can cancel its reservations. Account, organization, and Space deletion require confirmed calendar cleanup before cancelling billing or removing content. If billing cancellation fails and you keep the account or organization, reconnect the calendar and select its meetings again.

To exercise connection and scheduling with the local emulator, run:

```sh
pnpm test:e2e -- --spec=meeting-calendar.spec.ts
```
