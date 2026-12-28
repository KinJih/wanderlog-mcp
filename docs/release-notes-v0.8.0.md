# Wanderlog MCP v0.8.0

## Plan and edit an itinerary

- Sort timed places for one day while preserving untimed positions and ties.
- Preview and apply a batch of place edits or additions. Shift itinerary days and supported reservations together.
- Check an entire trip or one day for schedule overlaps, short travel gaps, and weekly opening hours, including breaks and overnight hours.
- Preview changes to places, sections, dates, and bookings. Approve with a short-lived single-use token. Existing immediate-write calls remain available.

## Copy, compare, and export

- Copy places, custom lists and day contents between trips with fresh IDs and date mapping.
- Compare local backups with the current itinerary or another backup of the same trip.
- List recent acknowledged itinerary operations and undo eligible changes with a safety backup.
- Export Markdown, CSV and iCalendar with optional date selection and pagination.

## Compatibility and limits

- Codex Cloud HTTP Secrets support REST and ShareDB WebSocket authentication.
- Routes are estimates. Opening-hour checks use weekly data. Confirm holidays, time zones and live traffic separately.
- Cross-trip copies exclude bookings and expenses. Undo history is process-local and retained for up to one hour.
- Calendar exports use floating local times by default. Select one IANA zone for UTC conversion. When traveling across zones, verify each reservation in its local time zone.
