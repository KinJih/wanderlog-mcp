export function formatTime(iso: string): string {
  // ISO times like "2025-11-13T09:00:00Z" or "09:00" — keep it tolerant.
  const match = /(\d{2}:\d{2})/.exec(iso);
  return match ? match[1]! : iso;
}
