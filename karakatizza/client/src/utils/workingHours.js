const kyivClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export function isOutsideWorkingHours(openTime, closeTime, now = new Date()) {
  if (!openTime || !closeTime) return false;

  const [hour, minute] = kyivClock.format(now).split(':').map(Number);
  const currentMinutes = hour * 60 + minute;

  const [openHours, openMinutes] = openTime.split(":").map(Number);
  const [closeHours, closeMinutes] = closeTime.split(":").map(Number);

  const openTotal = openHours * 60 + openMinutes;
  const closeTotal = closeHours * 60 + closeMinutes;

  return currentMinutes < openTotal || currentMinutes >= closeTotal;
}

function getOpenTimeValue(workingHours) {
  return (
    workingHours?.openTime ||
    workingHours?.openingTime ||
    ""
  );
}

function getCloseTimeValue(workingHours) {
  return (
    workingHours?.closeTime ||
    workingHours?.closingTime ||
    ""
  );
}

function getClosedTodayValue(workingHours) {
  if (typeof workingHours?.closedToday === "boolean") {
    return workingHours.closedToday;
  }

  if (typeof workingHours?.closedAllDay === "boolean") {
    return workingHours.closedAllDay;
  }

  return false;
}

// GET returns openingTime/closingTime, while PUT returns openTime/closeTime.
export function readWorkingHours(workingHours) {
  const openTime = getOpenTimeValue(workingHours);
  const closeTime = getCloseTimeValue(workingHours);
  if (!openTime || !closeTime ||
      typeof workingHours?.allowOrdersAfterHours !== 'boolean' ||
      (typeof workingHours.closedToday !== 'boolean' && typeof workingHours.closedAllDay !== 'boolean')) return null;
  return { openTime, closeTime, closedToday: getClosedTodayValue(workingHours),
    allowOrdersAfterHours: workingHours.allowOrdersAfterHours };
}

export function getWorkingHoursLabel(workingHours) {
  if (!workingHours) return "";

  const closedToday = getClosedTodayValue(workingHours);
  if (closedToday) {
    return "Сьогодні зачинено";
  }

  const openTime = getOpenTimeValue(workingHours);
  const closeTime = getCloseTimeValue(workingHours);

  if (!openTime || !closeTime) {
    return "";
  }

  return `${openTime} – ${closeTime}`;
}

export function getWorkingStatusLabel(workingHours) {
  if (!workingHours) return "";

  const closedToday = getClosedTodayValue(workingHours);
  if (closedToday) {
    return "Сьогодні зачинено";
  }

  const openTime = getOpenTimeValue(workingHours);
  const closeTime = getCloseTimeValue(workingHours);

  if (!openTime || !closeTime) {
    return "";
  }

  const outside = isOutsideWorkingHours(openTime, closeTime);

  return outside ? "Зачинено" : "Відчинено";
}
