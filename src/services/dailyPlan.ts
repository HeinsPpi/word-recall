import type { AppSettings, ReviewLog, StudyCard } from '../types'

export const DEFAULT_DAILY_NEW_LIMIT = 40
export const MAX_DAILY_NEW_LIMIT = 200

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/
const DAY_MS = 86_400_000

export interface DailyPlan {
  /** Introduced cards whose due time has passed, oldest due first. Never capped. */
  reviewCards: StudyCard[]
  /** Not-yet-introduced cards allowed today, drawn at random from the whole unintroduced pool up to the quota. */
  newCards: StudyCard[]
  /** Cards whose first review log falls on today; they already used part of today's new-card quota. */
  introducedToday: number
  /** Cards not introduced yet. */
  unintroducedTotal: number
  /**
   * Target-date mode: days from today to introDeadline (not learnByDate) counting both ends, 0 or less once it
   * has passed. null without a target date.
   */
  daysLeft: number | null
  /** Days reserved between introducing the last word and learnByDate so it can be mastered; 0 in fixed mode. */
  leadDays: number
  /** learnByDate minus leadDays as YYYY-MM-DD: the last day to introduce new words; null in fixed mode. */
  introDeadline: string | null
  /** Today's new-card quota before subtracting introducedToday. */
  baseQuota: number
  remainingNewQuota: number
  /** Today's session queue: new cards first, then by due. */
  queue: StudyCard[]
  /** Everything in today's scope, including new cards already introduced today. */
  totalToday: number
  /** Review logs written today. */
  doneToday: number
  /** Cards left in today's queue; 0 means today's study is complete. */
  remaining: number
  mode: 'date' | 'fixed'
}

/** Local calendar date as YYYY-MM-DD, so the day turns over at local midnight rather than UTC. */
export function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Days between two YYYY-MM-DD keys, read as UTC dates so DST and the local offset cannot shift the result. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS)
}

/** Shifts a YYYY-MM-DD key by `days`, computed on UTC dates like daysBetween. */
export function addDays(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

/** YYYY-MM-DD as M/D for display. */
export function monthDay(dateKey: string): string {
  const [, month, day] = dateKey.split('-').map(Number)
  return `${month}/${day}`
}

export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = DATE_KEY.exec(value)
  if (!match) return false
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return parsed.toISOString().slice(0, 10) === value
}

export function dailyNewLimit(settings: Pick<AppSettings, 'dailyNewLimit'>): number {
  const limit = settings.dailyNewLimit
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_DAILY_NEW_LIMIT
  return Math.min(MAX_DAILY_NEW_LIMIT, Math.max(0, Math.floor(limit)))
}

/**
 * Days a word needs between introduction and mastery: reach promotionStabilityDays to move on to typing, then
 * masteryStabilityDays, plus 3 days of slack for the two Good typing answers on separate days and uneven answers.
 */
export function masteryLeadDays(settings: Pick<AppSettings, 'masteryStabilityDays' | 'promotionStabilityDays'>): number {
  return settings.masteryStabilityDays + settings.promotionStabilityDays + 3
}

export function computeDailyPlan(
  cards: StudyCard[],
  reviewLogs: ReviewLog[],
  settings: AppSettings,
  now: Date,
  random: () => number = Math.random
): DailyPlan {
  const today = localDateKey(now)
  const cardIds = new Set(cards.map((c) => c.id))
  const firstReviewByCard = new Map<string, number>()
  let doneToday = 0
  for (const log of reviewLogs) {
    const reviewedAt = new Date(log.reviewedAt)
    if (localDateKey(reviewedAt) === today) doneToday += 1
    const first = firstReviewByCard.get(log.cardId)
    if (first === undefined || reviewedAt.getTime() < first) firstReviewByCard.set(log.cardId, reviewedAt.getTime())
  }
  let introducedToday = 0
  for (const [cardId, first] of firstReviewByCard)
    if (cardIds.has(cardId) && localDateKey(new Date(first)) === today) introducedToday += 1

  const reviewCards = cards
    .filter((c) => c.introductionSeen && new Date(c.fsrsCardData.due) <= now)
    .sort((a, b) => new Date(a.fsrsCardData.due).getTime() - new Date(b.fsrsCardData.due).getTime())
  const unintroduced = cards.filter((c) => !c.introductionSeen)
  const unintroducedTotal = unintroduced.length

  const learnByDate = isDateKey(settings.learnByDate) ? settings.learnByDate : null
  const mode = learnByDate ? 'date' : 'fixed'
  // learnByDate is when every word should be mastered, so new words have to be in leadDays earlier.
  const leadDays = learnByDate ? masteryLeadDays(settings) : 0
  const introDeadline = learnByDate ? addDays(learnByDate, -leadDays) : null
  const daysLeft = introDeadline ? daysBetween(today, introDeadline) + 1 : null
  // The target-date quota is split from the words left at the start of today. Cards introduced earlier today
  // are added back so finishing part of today's quota does not shrink what is left of it.
  const poolToday = unintroducedTotal + introducedToday
  const baseQuota =
    daysLeft === null ? dailyNewLimit(settings) : daysLeft <= 0 ? poolToday : Math.ceil(poolToday / daysLeft)
  const remainingNewQuota = Math.max(0, baseQuota - introducedToday)

  // Fisher–Yates on a copy, so words and expressions are drawn uniformly and `cards` keeps its order.
  const shuffled = [...unintroduced]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  const newCards = shuffled.slice(0, remainingNewQuota)
  const queue = [...newCards, ...reviewCards].sort(
    (a, b) =>
      Number(a.introductionSeen) - Number(b.introductionSeen) ||
      a.fsrsCardData.due.localeCompare(b.fsrsCardData.due)
  )
  return {
    reviewCards,
    newCards,
    introducedToday,
    unintroducedTotal,
    daysLeft,
    leadDays,
    introDeadline,
    baseQuota,
    remainingNewQuota,
    queue,
    totalToday: reviewCards.length + newCards.length + introducedToday,
    doneToday,
    remaining: queue.length,
    mode
  }
}
