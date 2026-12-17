import { Temporal } from '@js-temporal/polyfill'

export function calendar(zone = 'Asia/Taipei') {
  const local = seconds => Temporal.Instant.fromEpochMilliseconds(seconds * 1000).toZonedDateTimeISO(zone)
  const isoTime = seconds => local(seconds).toString({ timeZoneName: 'never', smallestUnit: 'second' })
  const date = seconds => local(seconds).toPlainDate().toString()
  const day = (seconds, days = 0) => local(seconds).add({ days }).startOfDay().epochMilliseconds / 1000
  const monday = seconds => day(seconds, 1 - local(seconds).dayOfWeek)
  return { isoTime, date, day, monday }
}
