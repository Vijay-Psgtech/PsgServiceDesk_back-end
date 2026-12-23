const formatters = new Map();

function getFormatter(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function getLocalParts(date, timeZone = "UTC") {
  const parts = Object.fromEntries(
    getFormatter(timeZone)
      .formatToParts(date)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, Number(value)]),
  );
  return parts;
}

function localDateKey(date, timeZone = "UTC") {
  const { year, month, day } = getLocalParts(date, timeZone);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addCalendarDays(dateKey, days) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) throw new RangeError("Expected a date in YYYY-MM-DD format.");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  if (!Number.isFinite(date.getTime())) throw new RangeError("Invalid calendar date.");
  return date.toISOString().slice(0, 10);
}

function startOfLocalDate(dateKey, timeZone = "UTC") {
  const target = Date.parse(`${dateKey}T00:00:00.000Z`);
  if (!Number.isFinite(target) || localDateKey(new Date(target), "UTC") !== dateKey) {
    throw new RangeError("Expected a valid date in YYYY-MM-DD format.");
  }

  let low = target - 48 * 60 * 60 * 1000;
  let high = target + 48 * 60 * 60 * 1000;
  while (high - low > 1000) {
    const midpoint = Math.floor((low + high) / 2000) * 1000;
    if (midpoint <= low) break;
    if (localDateKey(new Date(midpoint), timeZone) < dateKey) low = midpoint;
    else high = midpoint;
  }

  const boundary = new Date(high);
  if (localDateKey(boundary, timeZone) !== dateKey) {
    throw new RangeError(`The local date ${dateKey} does not exist in ${timeZone}.`);
  }
  return boundary;
}

function localDateTimeToUtc(dateKey, time, timeZone = "UTC") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new RangeError("Expected a valid local date and HH:mm time.");
  }
  const [year, month, day] = dateKey.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  const candidate = new Date(target);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = getLocalParts(candidate, timeZone);
    const represented = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const difference = target - represented;
    if (difference === 0) return candidate;
    candidate.setTime(candidate.getTime() + difference);
  }

  throw new RangeError(`The local time ${dateKey} ${time} does not exist in ${timeZone}.`);
}

function localDayRange(now = new Date(), timeZone = "UTC") {
  const today = localDateKey(now, timeZone);
  const tomorrow = addCalendarDays(today, 1);
  return {
    start: startOfLocalDate(today, timeZone),
    end: startOfLocalDate(tomorrow, timeZone),
  };
}

function nextLocalMidnight(now = new Date(), timeZone = "UTC") {
  const tomorrow = addCalendarDays(localDateKey(now, timeZone), 1);
  return startOfLocalDate(tomorrow, timeZone);
}

module.exports = {
  addCalendarDays,
  localDateKey,
  localDateTimeToUtc,
  localDayRange,
  nextLocalMidnight,
  startOfLocalDate,
};
