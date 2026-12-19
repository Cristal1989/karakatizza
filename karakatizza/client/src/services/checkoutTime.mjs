const kyivFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function kyivDateTime(value) {
  const parts = Object.fromEntries(kyivFormatter.formatToParts(value).map(part => [part.type, part.value]));
  return { date: parts.year + '-' + parts.month + '-' + parts.day, time: parts.hour + ':' + parts.minute };
}

export function kyivToday(now = Date.now()) {
  return kyivDateTime(now).date;
}

export function normalizeCheckoutTime(value) {
  const text = String(value ?? '').trim();
  let hour, minute;
  if (/^\d{1,2}$/.test(text)) {
    hour = text; minute = '00';
  } else if (/^\d{3,4}$/.test(text)) {
    hour = text.slice(0, -2); minute = text.slice(-2);
  } else {
    const match = text.match(/^(\d{1,2})[:.](\d{2})$/);
    if (!match) return null;
    [,hour,minute] = match;
  }
  if (Number(hour) > 23 || Number(minute) > 59) return null;
  return hour.padStart(2, '0') + ':' + minute;
}

export function isCompleteTimeInput(value) {
  return /^(\d{4}|\d{2}[:.]\d{2})$/.test(String(value ?? '').trim());
}

function kyivInstant(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const nominal = Date.parse(date + 'T' + time + ':00Z');
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 10) !== date) return NaN;
  // The offset may change on a daylight-saving transition.
  const offsets = new Set([-1, 0, 1].map(day => {
    const sample = nominal + day * 86_400_000;
    const local = kyivDateTime(sample);
    return Date.parse(local.date + 'T' + local.time + ':00Z') - sample;
  }));
  const candidates = [...offsets].map(offset => nominal - offset).filter(candidate => {
    const local = kyivDateTime(candidate);
    return local.date === date && local.time === time;
  });
  return candidates.length === 1 ? candidates[0] : NaN;
}

export function requestedTimeError(date, time, now = Date.now()) {
  if (!date) return 'Оберіть бажану дату.';
  if (!time) return 'Вкажіть коректний час у форматі ГГ:ХХ.';
  const instant = kyivInstant(date, time);
  if (!Number.isFinite(instant)) return 'Вкажіть коректні дату та час.';
  if (instant <= now) return 'Оберіть час, який ще не минув.';
  return '';
}

export function formatSuggestedTime({ date, time }, now = Date.now()) {
  const label = date === kyivToday(now) ? 'сьогодні' : date.split('-').reverse().join('.');
  return 'Обрати ' + label + ' о ' + time;
}
