import { afterEach, describe, expect, it } from 'vitest'
import { defaultSettings, ensureSettings, userDb } from '../src/db/userDb'
import { createBackup, validateBackup } from '../src/services/backupService'
import { addDays, computeDailyPlan, daysBetween, localDateKey, masteryLeadDays } from '../src/services/dailyPlan'
import { newFsrsCard } from '../src/services/fsrsService'
import type { AppSettings, ReviewLog, StudyCard } from '../src/types'

// Local-time constructors keep these tests independent of the machine's time zone.
const NOW = new Date(2026, 10, 17, 12, 0)
const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute)

function card(id: string, overrides: Partial<StudyCard> = {}, due = at(1, 9)): StudyCard {
  return { id, targetType: 'word', targetId: id, fsrsCardData: { ...newFsrsCard(due), due: due.toISOString() }, createdAt: due.toISOString(), lastReviewedAt: null, mastered: false, introductionSeen: false, promptCursor: 0, stage: 'recognition', ...overrides }
}
function unintroduced(count: number, prefix = 'n'): StudyCard[] {
  return Array.from({ length: count }, (_, i) => card(`${prefix}${String(i).padStart(4, '0')}`))
}
/** An already introduced card, due again at `due`. */
function introduced(id: string, due: Date): StudyCard {
  return card(id, { introductionSeen: true }, due)
}
function log(cardId: string, reviewedAt: Date, id = `${cardId}-${reviewedAt.getTime()}`): ReviewLog {
  return { id, cardId, reviewedAt: reviewedAt.toISOString(), rating: 3, promptType: 'definition', userAnswer: '', expectedAnswer: '', usedHint: false, wasTypo: false, responseTimeMs: 0 }
}
/** Deterministic random source (mulberry32) for reproducible shuffles. */
function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return { ...defaultSettings, ...overrides }
}
/** learnByDate `offset` local days from NOW. */
function target(offset: number): string {
  return localDateKey(new Date(2026, 10, 17 + offset, 12))
}
/** Default settings reserve 30 + 7 + 3 days between the last introduction and learnByDate. */
const LEAD = 40
/** learnByDate whose introduction deadline is `offset` local days from NOW under default settings. */
function deadline(offset: number): string {
  return target(offset + LEAD)
}

describe('fixed mode', () => {
  it('caps new cards at dailyNewLimit', () => {
    const plan = computeDailyPlan(unintroduced(100), [], settings({ dailyNewLimit: 40 }), NOW)
    expect(plan.mode).toBe('fixed')
    expect(plan.daysLeft).toBeNull()
    expect(plan.leadDays).toBe(0)
    expect(plan.introDeadline).toBeNull()
    expect(plan.baseQuota).toBe(40)
    expect(plan.newCards).toHaveLength(40)
    expect(plan.unintroducedTotal).toBe(100)
    expect(plan.totalToday).toBe(40)
    expect(plan.remaining).toBe(40)
  })
  it('falls back to 40 when a record has no dailyNewLimit', () => {
    const legacy = settings() as Partial<AppSettings>
    delete legacy.dailyNewLimit
    delete legacy.learnByDate
    expect(computeDailyPlan(unintroduced(100), [], legacy as AppSettings, NOW).newCards).toHaveLength(40)
  })
  it('introduces nothing when dailyNewLimit is 0', () => {
    const plan = computeDailyPlan(unintroduced(10), [], settings({ dailyNewLimit: 0 }), NOW)
    expect(plan.newCards).toHaveLength(0)
    expect(plan.remaining).toBe(0)
  })
  it('ignores the stability settings that set the lead days', () => {
    const plan = computeDailyPlan(unintroduced(100), [], settings({ dailyNewLimit: 25, masteryStabilityDays: 90, promotionStabilityDays: 20 }), NOW)
    expect(plan.leadDays).toBe(0)
    expect(plan.introDeadline).toBeNull()
    expect(plan.baseQuota).toBe(25)
    expect(plan.newCards).toHaveLength(25)
  })
  it('draws from words and expressions alike, leaving the input order untouched', () => {
    const cards = [card('b'), card('a', { targetType: 'expression' }), card('c'), card('a2')]
    // random() = 0 swaps each position with the first: [b, a, c, a2] -> [a, c, a2, b].
    const plan = computeDailyPlan(cards, [], settings({ dailyNewLimit: 3 }), NOW, () => 0)
    expect(plan.newCards.map((c) => c.id)).toEqual(['a', 'c', 'a2'])
    expect(cards.map((c) => c.id)).toEqual(['b', 'a', 'c', 'a2'])
  })
  it('takes the whole pool when the quota covers it', () => {
    const cards = [card('b'), card('a', { targetType: 'expression' }), card('c')]
    const plan = computeDailyPlan(cards, [], settings({ dailyNewLimit: 10 }), NOW)
    expect(new Set(plan.newCards.map((c) => c.id))).toEqual(new Set(['a', 'b', 'c']))
  })
  it('draws a random subset within the quota, reproducible with the same random source', () => {
    const pool = unintroduced(100)
    const plan = (seed: number) => computeDailyPlan(pool, [], settings({ dailyNewLimit: 10 }), NOW, seeded(seed))
    const ids = (seed: number) => plan(seed).newCards.map((c) => c.id)
    expect(ids(1)).toHaveLength(10)
    expect(new Set(ids(1)).size).toBe(10)
    expect(ids(1).every((id) => pool.some((c) => c.id === id))).toBe(true)
    expect(ids(1)).toEqual(ids(1))
    expect(ids(1)).not.toEqual(ids(2))
    expect(ids(1)).not.toEqual(pool.slice(0, 10).map((c) => c.id))
  })
})

describe('target-date mode', () => {
  it('splits the remaining words over the days left until the introduction deadline, rounding up', () => {
    // Mastery target 68 days away (today included) minus 40 lead days leaves 28 days to introduce 509 words.
    const plan = computeDailyPlan(unintroduced(509), [], settings({ learnByDate: target(67) }), NOW)
    expect(plan.mode).toBe('date')
    expect(plan.leadDays).toBe(40)
    expect(plan.introDeadline).toBe(target(27))
    expect(plan.daysLeft).toBe(28)
    expect(plan.baseQuota).toBe(19)
    expect(plan.newCards).toHaveLength(19)
  })
  it('derives the lead days from the stability settings', () => {
    expect(masteryLeadDays(settings())).toBe(40)
    expect(masteryLeadDays(settings({ masteryStabilityDays: 60 }))).toBe(70)
    expect(masteryLeadDays(settings({ promotionStabilityDays: 14 }))).toBe(47)
    const plan = computeDailyPlan(unintroduced(100), [], settings({ learnByDate: target(99), masteryStabilityDays: 60 }), NOW)
    expect(plan.leadDays).toBe(70)
    expect(plan.daysLeft).toBe(30)
    expect(plan.baseQuota).toBe(4)
  })
  it('sets the introduction deadline leadDays before the target date', () => {
    expect(computeDailyPlan([], [], settings({ learnByDate: '2027-01-31' }), NOW).introDeadline).toBe('2026-12-22')
    expect(computeDailyPlan([], [], settings({ learnByDate: '2027-03-15', promotionStabilityDays: 10 }), NOW).introDeadline).toBe('2027-01-31')
    expect(addDays('2026-03-29', -1)).toBe('2026-03-28')
    expect(addDays('2026-11-01', -1)).toBe('2026-10-31')
  })
  it('counts today and the introduction deadline: today is 1, tomorrow is 2', () => {
    expect(computeDailyPlan([], [], settings({ learnByDate: deadline(0) }), NOW).daysLeft).toBe(1)
    expect(computeDailyPlan([], [], settings({ learnByDate: deadline(1) }), NOW).daysLeft).toBe(2)
    expect(computeDailyPlan([], [], settings({ learnByDate: deadline(-3) }), NOW).daysLeft).toBe(-2)
  })
  it('makes every remaining word due once the introduction deadline is today or past, even before the target date', () => {
    for (const offset of [0, -1, -30, -LEAD, -LEAD - 1]) {
      const plan = computeDailyPlan(unintroduced(120), [], settings({ learnByDate: deadline(offset), dailyNewLimit: 5 }), NOW)
      expect(plan.baseQuota).toBe(120)
      expect(plan.newCards).toHaveLength(120)
    }
  })
  it('ignores dailyNewLimit', () => {
    const plan = computeDailyPlan(unintroduced(100), [], settings({ learnByDate: deadline(1), dailyNewLimit: 0 }), NOW)
    expect(plan.baseQuota).toBe(50)
  })
  it('lets tomorrow catch up after a skipped day', () => {
    const today = computeDailyPlan(unintroduced(100), [], settings({ learnByDate: deadline(9) }), NOW)
    const nextDay = computeDailyPlan(unintroduced(100), [], settings({ learnByDate: deadline(9) }), at(18, 12))
    expect(today.baseQuota).toBe(10)
    expect(nextDay.baseQuota).toBe(12)
  })
  it('treats a malformed date as unset', () => {
    expect(computeDailyPlan(unintroduced(10), [], settings({ learnByDate: '2026-02-30' }), NOW).mode).toBe('fixed')
  })
})

describe('new cards introduced today', () => {
  const cards = [...unintroduced(97), introduced('t1', at(18, 9)), introduced('t2', at(18, 9)), introduced('t3', at(18, 9)), introduced('old', at(18, 9))]
  const logs = [log('t1', at(17, 8)), log('t1', at(17, 9)), log('t2', at(17, 10)), log('t3', at(17, 11)), log('old', at(16, 20)), log('old', at(17, 7))]

  it('uses up quota only for cards first reviewed today', () => {
    const plan = computeDailyPlan(cards, logs, settings({ dailyNewLimit: 10 }), NOW)
    expect(plan.introducedToday).toBe(3)
    expect(plan.remainingNewQuota).toBe(7)
    expect(plan.newCards).toHaveLength(7)
    expect(plan.totalToday).toBe(10)
    expect(plan.doneToday).toBe(5)
    expect(plan.remaining).toBe(7)
  })
  it('subtracts them in target-date mode as well', () => {
    // 97 left now + 3 introduced today = 100 at the start of the day, over 10 days.
    const plan = computeDailyPlan(cards, logs, settings({ learnByDate: deadline(9) }), NOW)
    expect(plan.unintroducedTotal).toBe(97)
    expect(plan.baseQuota).toBe(10)
    expect(plan.remainingNewQuota).toBe(7)
  })
  it('keeps the rest of today’s quota on the introduction deadline itself', () => {
    const plan = computeDailyPlan(cards, logs, settings({ learnByDate: deadline(0) }), NOW)
    expect(plan.baseQuota).toBe(100)
    expect(plan.newCards).toHaveLength(97)
  })
  it('never lets the remaining quota go below zero', () => {
    const plan = computeDailyPlan(cards, logs, settings({ dailyNewLimit: 1 }), NOW)
    expect(plan.remainingNewQuota).toBe(0)
    expect(plan.newCards).toHaveLength(0)
    expect(plan.totalToday).toBe(3)
  })
  it('ignores logs of cards that no longer exist', () => {
    const plan = computeDailyPlan(unintroduced(5), [log('deleted', at(17, 9))], settings({ dailyNewLimit: 2 }), NOW)
    expect(plan.introducedToday).toBe(0)
    expect(plan.doneToday).toBe(1)
  })
})

describe('reviews', () => {
  it('includes every due review regardless of the new-card limit, oldest due first', () => {
    const reviews = Array.from({ length: 60 }, (_, i) => introduced(`r${i}`, new Date(NOW.getTime() - (i + 1) * 60_000)))
    const notDue = introduced('later', at(18, 9))
    const plan = computeDailyPlan([...reviews, notDue, ...unintroduced(5)], [], settings({ dailyNewLimit: 0 }), NOW)
    expect(plan.reviewCards).toHaveLength(60)
    expect(plan.reviewCards[0].id).toBe('r59')
    expect(plan.reviewCards.at(-1)?.id).toBe('r0')
    expect(plan.queue).toHaveLength(60)
  })
  it('puts new cards before reviews in the queue', () => {
    const plan = computeDailyPlan([introduced('r', at(17, 8)), ...unintroduced(2)], [], settings({ dailyNewLimit: 2 }), NOW)
    expect(plan.queue.map((c) => c.introductionSeen)).toEqual([false, false, true])
    expect(plan.remaining).toBe(3)
  })
})

describe('local day boundary', () => {
  it('splits 23:59 and 0:01 into different days', () => {
    const cards = [introduced('late', at(18, 9)), introduced('early', at(18, 9)), ...unintroduced(10)]
    const logs = [log('late', at(16, 23, 59)), log('early', at(17, 0, 1))]
    const plan = computeDailyPlan(cards, logs, settings({ dailyNewLimit: 5 }), at(17, 0, 2))
    expect(plan.introducedToday).toBe(1)
    expect(plan.doneToday).toBe(1)
    expect(plan.newCards).toHaveLength(4)
    const before = computeDailyPlan(cards, logs, settings({ dailyNewLimit: 5 }), at(16, 23, 59))
    expect(before.introducedToday).toBe(1)
    expect(before.doneToday).toBe(1)
  })
  it('counts days from the local date, not UTC', () => {
    // Introduction deadline 2026-11-18.
    expect(computeDailyPlan([], [], settings({ learnByDate: '2026-12-28' }), at(17, 23, 59)).daysLeft).toBe(2)
    expect(computeDailyPlan([], [], settings({ learnByDate: '2026-12-28' }), at(18, 0, 1)).daysLeft).toBe(1)
    expect(daysBetween('2026-03-07', '2026-03-09')).toBe(2)
    expect(daysBetween('2026-10-31', '2026-11-02')).toBe(2)
  })
})

describe('settings', () => {
  afterEach(async () => { await userDb.delete(); await userDb.open() })
  it('fills dailyNewLimit and learnByDate for records saved before they existed', async () => {
    const legacy: Partial<AppSettings> = { ...defaultSettings, masteryStabilityDays: 45 }
    delete legacy.dailyNewLimit
    delete legacy.learnByDate
    await userDb.appSettings.put(legacy as AppSettings)
    expect(await ensureSettings()).toMatchObject({ masteryStabilityDays: 45, dailyNewLimit: 40, learnByDate: null })
    expect((await userDb.appSettings.get('settings'))?.dailyNewLimit).toBeUndefined()
  })
  it('accepts the new fields in backups and rejects invalid values', async () => {
    await userDb.appSettings.put({ ...defaultSettings, dailyNewLimit: 25, learnByDate: '2027-01-31' })
    const backup = JSON.parse(JSON.stringify(await createBackup())) as { data: { appSettings: Record<string, unknown>[] } }
    expect(validateBackup(backup)).toBe(true)
    backup.data.appSettings[0].learnByDate = 'tomorrow'
    expect(validateBackup(backup)).toBe(false)
    backup.data.appSettings[0].learnByDate = null
    backup.data.appSettings[0].dailyNewLimit = 500
    expect(validateBackup(backup)).toBe(false)
  })
})
