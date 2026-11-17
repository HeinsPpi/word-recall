import Dexie, { type EntityTable } from 'dexie'
import type { AppSettings, ProgressSnapshot, ReviewLog, StudyCard, SyncMeta, SyncState, UserExpression, UserWord } from '../types'
import { cardStage, DEFAULT_PROMOTION_STABILITY_DAYS } from '../utils/progress'
import { DEFAULT_DAILY_NEW_LIMIT } from '../services/dailyPlan'

export class UserDatabase extends Dexie {
  userWords!: EntityTable<UserWord, 'id'>
  userExpressions!: EntityTable<UserExpression, 'id'>
  studyCards!: EntityTable<StudyCard, 'id'>
  reviewLogs!: EntityTable<ReviewLog, 'id'>
  appSettings!: EntityTable<AppSettings, 'id'>
  progressSnapshots!: EntityTable<ProgressSnapshot, 'id'>
  syncMeta!: EntityTable<SyncMeta, 'id'>
  syncState!: EntityTable<SyncState, 'id'>
  constructor(name = 'WordRecallUserDB') {
    super(name)
    this.version(1).stores({
      userWords: '&id, &normalizedLemma, addedAt, isActive', userExpressions: '&id, expressionId, parentUserWordId, enabled',
      studyCards: '&id, [targetType+targetId], targetType, targetId, lastReviewedAt, mastered, introductionSeen, fsrsCardData.due',
      reviewLogs: '&id, cardId, reviewedAt, [cardId+reviewedAt]', appSettings: '&id', progressSnapshots: '&id, date'
    })
    this.version(2).stores({
      userWords: '&id, &normalizedLemma, addedAt, isActive', userExpressions: '&id, expressionId, parentUserWordId, enabled',
      studyCards: '&id, [targetType+targetId], targetType, targetId, lastReviewedAt, mastered, introductionSeen, fsrsCardData.due',
      reviewLogs: '&id, cardId, reviewedAt, [cardId+reviewedAt]', appSettings: '&id', progressSnapshots: '&id, date',
      syncMeta: '&id, userId, [userId+tableName+recordId]', syncState: '&id'
    })
    this.version(3).stores({
      userWords: '&id, &normalizedLemma, addedAt, isActive', userExpressions: '&id, expressionId, parentUserWordId, enabled',
      studyCards: '&id, [targetType+targetId], targetType, targetId, lastReviewedAt, mastered, introductionSeen, fsrsCardData.due',
      reviewLogs: '&id, cardId, reviewedAt, [cardId+reviewedAt]', appSettings: '&id', progressSnapshots: '&id, date',
      syncMeta: '&id, userId, [userId+tableName+recordId]', syncState: '&id'
    }).upgrade(async (tx) => {
      const settings = await tx.table<AppSettings, string>('appSettings').get('settings')
      const promotionDays = settings?.promotionStabilityDays ?? DEFAULT_PROMOTION_STABILITY_DAYS
      await tx.table<StudyCard, string>('studyCards').toCollection().modify((card) => { card.stage = cardStage(card, promotionDays) })
    })
  }
}
export const userDb = new UserDatabase()

export const defaultSettings: AppSettings = {
  id: 'settings', totalEncounteredWords: null, desiredRetention: 0.9, masteryStabilityDays: 30,
  promotionStabilityDays: DEFAULT_PROMOTION_STABILITY_DAYS, dailyNewLimit: DEFAULT_DAILY_NEW_LIMIT, learnByDate: null,
  dictionaryVersion: null, lastBackupAt: null
}

/**
 * Fills settings missing from a stored record with their defaults, without writing.
 * Safe inside live queries, which must not write; use it with appSettings.get('settings').
 */
export function resolveSettings(stored: AppSettings | undefined): AppSettings {
  if (!stored) return defaultSettings
  // Records saved (or synced from older clients) before a setting existed are read with its default.
  const missing: Partial<AppSettings> = {}
  if (typeof stored.promotionStabilityDays !== 'number') missing.promotionStabilityDays = defaultSettings.promotionStabilityDays
  if (typeof stored.dailyNewLimit !== 'number') missing.dailyNewLimit = defaultSettings.dailyNewLimit
  if (stored.learnByDate === undefined) missing.learnByDate = defaultSettings.learnByDate
  return Object.keys(missing).length ? { ...stored, ...missing } : stored
}

/** Reads settings, creating the default record if none exists. Writes, so never call it inside a live query. */
export async function ensureSettings(): Promise<AppSettings> {
  const current = await userDb.appSettings.get('settings')
  // An existing record is left untouched; missing fields are only filled in the returned value.
  if (current) return resolveSettings(current)
  await userDb.appSettings.put(defaultSettings)
  return defaultSettings
}

/** Read-only settings lookup for live queries. */
export async function readSettings(): Promise<AppSettings> {
  return resolveSettings(await userDb.appSettings.get('settings'))
}

/**
 * Removes the signed-in profile from this browser without touching the local
 * dictionary. Call only after a successful cloud sync.
 */
export async function clearLocalLearningData(): Promise<void> {
  await userDb.transaction(
    'rw',
    [
      userDb.userWords,
      userDb.userExpressions,
      userDb.studyCards,
      userDb.reviewLogs,
      userDb.appSettings,
      userDb.progressSnapshots,
      userDb.syncMeta,
      userDb.syncState
    ],
    async () => {
      await Promise.all([
        userDb.userWords.clear(),
        userDb.userExpressions.clear(),
        userDb.studyCards.clear(),
        userDb.reviewLogs.clear(),
        userDb.appSettings.clear(),
        userDb.progressSnapshots.clear(),
        userDb.syncMeta.clear(),
        userDb.syncState.clear()
      ])
      await userDb.appSettings.put(defaultSettings)
    }
  )
}
