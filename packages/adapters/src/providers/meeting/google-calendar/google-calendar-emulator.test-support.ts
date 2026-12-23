/** Google's token, revocation and calendar event endpoints as the adapter uses them. */
export class GoogleCalendarEmulator {
  requests: { method: string; url: URL; form?: URLSearchParams }[] = [];
  /** Events as `singleEvents=true` returns them: recurrences already expanded. */
  events = new Map<string, Record<string, unknown> & { id: string }>();
  pageSize = 100;
  /** The scopes the member left ticked. */
  grantedScope =
    "https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/userinfo.email";
  revoked = new Set<string>();
  /** Answers the next matching request instead of the emulator. */
  failures: { match: (url: URL) => boolean; response: () => Response }[] = [];
  private readonly accessTokens = new Set<string>();
  private issued = 0;

  readonly refreshToken = "fake-refresh-token";

  put(event: Record<string, unknown> & { id: string }) {
    this.events.set(event.id, event);
  }

  /** As a revoked or expired access token. */
  expireAccessTokens() {
    this.accessTokens.clear();
  }

  fail(match: string, status: number, body?: unknown, headers?: Record<string, string>) {
    this.failures.push({
      match: (url) => url.href.includes(match),
      response: () => new Response(JSON.stringify(body ?? {}), { status, headers }),
    });
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const form = request.method === "POST" ? new URLSearchParams(await request.text()) : undefined;
    this.requests.push({ method: request.method, url, form });
    const failure = this.failures.findIndex((item) => item.match(url));
    if (failure >= 0) return this.failures.splice(failure, 1)[0]!.response();
    if (url.href === "https://oauth2.googleapis.com/token") return this.token(form!);
    if (url.href === "https://oauth2.googleapis.com/revoke") {
      const token = form!.get("token")!;
      if (this.revoked.has(token))
        return Response.json({ error: "invalid_token" }, { status: 400 });
      this.revoked.add(token);
      this.accessTokens.clear();
      return new Response(null, { status: 200 });
    }
    const bearer = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    if (!this.accessTokens.has(bearer)) return new Response(null, { status: 401 });
    const base = "/calendar/v3/calendars/primary/events";
    if (url.origin !== "https://www.googleapis.com" || !url.pathname.startsWith(base))
      return new Response(null, { status: 404 });
    if (url.pathname === base) return this.list(url.searchParams);
    const event = this.events.get(decodeURIComponent(url.pathname.slice(base.length + 1)));
    return event ? Response.json(event) : new Response(null, { status: 404 });
  };

  private token(form: URLSearchParams) {
    const refresh = form.get("grant_type") === "refresh_token";
    const valid = refresh
      ? form.get("refresh_token") === this.refreshToken && !this.revoked.has(this.refreshToken)
      : form.get("code") === "fake-code" && Boolean(form.get("code_verifier"));
    if (!valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const access = `fake-access-${++this.issued}`;
    this.accessTokens.add(access);
    if (!refresh) this.revoked.delete(this.refreshToken);
    return Response.json({
      access_token: access,
      expires_in: 3600,
      scope: this.grantedScope,
      ...(!refresh && { refresh_token: this.refreshToken }),
    });
  }

  private list(query: URLSearchParams) {
    if (query.get("singleEvents") !== "true") return new Response(null, { status: 400 });
    const time = (value: unknown) => {
      const at = value as { date?: string; dateTime?: string } | undefined;
      return Date.parse(at?.dateTime ?? at?.date ?? "");
    };
    const from = Date.parse(query.get("timeMin")!);
    const to = Date.parse(query.get("timeMax")!);
    const rows = [...this.events.values()]
      .filter((event) => event.status !== "cancelled")
      .filter((event) => time(event.end) > from && time(event.start) < to)
      .sort((first, second) => time(first.start) - time(second.start));
    const offset = Number(query.get("pageToken") ?? 0);
    const next = offset + this.pageSize;
    return Response.json({
      items: rows.slice(offset, next),
      ...(next < rows.length && { nextPageToken: String(next) }),
    });
  }
}
