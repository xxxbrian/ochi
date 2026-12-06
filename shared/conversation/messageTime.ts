export function needsDateSeparator(
  previous: string | undefined,
  next: string,
  gapMinutes = 15,
): boolean {
  const nextTime = Date.parse(next);
  if (!Number.isFinite(nextTime)) return false;
  if (!previous) return true;
  const prevTime = Date.parse(previous);
  if (!Number.isFinite(prevTime)) return true;
  const prevDate = new Date(prevTime);
  const nextDate = new Date(nextTime);
  if (
    prevDate.getFullYear() !== nextDate.getFullYear() ||
    prevDate.getMonth() !== nextDate.getMonth() ||
    prevDate.getDate() !== nextDate.getDate()
  ) {
    return true;
  }
  return Math.abs(nextTime - prevTime) >= gapMinutes * 60_000;
}
