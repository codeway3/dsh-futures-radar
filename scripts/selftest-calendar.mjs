#!/usr/bin/env node
/** 交易日历覆盖范围与节假日降级自测。 */
import assert from 'node:assert'
import { CALENDAR_COVERAGE, calendarStatus } from '../trend-runtime.js'

assert.deepEqual(CALENDAR_COVERAGE, { from: '2026-01-01', to: '2027-12-31' })
assert.equal(calendarStatus(new Date('2026-12-03T10:00:00+08:00')).covered, true)
assert.equal(calendarStatus(new Date('2027-10-08T10:00:00+08:00')).covered, true)
assert.equal(calendarStatus(new Date('2026-10-01T10:00:00+08:00')).trading, false)
assert.equal(calendarStatus(new Date('2027-10-04T10:00:00+08:00')).trading, false)
assert.equal(calendarStatus(new Date('2028-01-03T10:00:00+08:00')).covered, false)
assert.equal(calendarStatus(new Date('2028-01-03T10:00:00+08:00')).trading, true, '越界后降级为只跳周末')
console.log('  ✓ 2026–2027 覆盖、节假日休市、2028 越界降级均正确')
