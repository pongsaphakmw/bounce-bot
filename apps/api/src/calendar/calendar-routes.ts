import type { RouterContext } from "../routes/context.js";

/** The calendar page. The service checks, saves and signals; these only hand it the actor. */
export function calendarRoutes(ctx: RouterContext) {
  const { deps, labEnabled } = ctx;
  const calendarEnabled = labEnabled("calendar");
  return {
    calendar: {
      sources: calendarEnabled.calendar.sources.handler(({ context, input }) =>
        deps.calendar.sources(context.actor, input),
      ),
      events: calendarEnabled.calendar.events.handler(({ context, input }) =>
        deps.calendar.events(context.actor, input),
      ),
      createEvent: calendarEnabled.calendar.createEvent.handler(({ context, input }) =>
        deps.calendar.createEvent(context.actor, input),
      ),
      updateEvent: calendarEnabled.calendar.updateEvent.handler(({ context, input }) =>
        deps.calendar.updateEvent(context.actor, input),
      ),
      removeEvent: calendarEnabled.calendar.removeEvent.handler(({ context, input }) =>
        deps.calendar.removeEvent(context.actor, input),
      ),
    },
  };
}
