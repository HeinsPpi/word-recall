import Dexie from 'dexie'
import { afterEach, describe, expect, it } from 'vitest'
import { dictionaryDb } from '../src/db/dictionaryDb'
import { defaultSettings, ensureSettings, UserDatabase, userDb } from '../src/db/userDb'
import { createBackup, restoreBackup, validateBackup } from '../src/services/backupService'
import { makeMeaningChoice, makeMeaningChoicePrompt, type MeaningChoiceCandidate } from '../src/services/dictionaryService'
import { newFsrsCard, scheduleReview } from '../src/services/fsrsService'
import { toRemotePayload } from '../src/services/syncService'
import type { AppSettings, DictionaryWord, PromptType, ReviewLog, StudyCard } from '../src/types'
import { cardStage, isMastered, promoteStage } from '../src/utils/progress'

afterEach(async () => { await dictionaryDb.delete(); await dictionaryDb.open(); await userDb.delete(); await userDb.open() })

function card(overrides: Partial<StudyCard> = {}, stability = 0): StudyCard {
  const base: StudyCard = { id: 'c', targetType: 'word', targetId: 'w', fsrsCardData: newFsrsCard(new Date('2025-12-31T00:00:00Z')), createdAt: '2025-12-31T00:00:00Z', lastReviewedAt: null, mastered: false, introductionSeen: true, promptCursor: 0, stage: 'recognition', ...overrides }
  return { ...base, fsrsCardData: { ...base.fsrsCardData, stability } }
}
function log(date: string, promptType: PromptType, rating: 1 | 2 | 3 | 4 = 3): ReviewLog {
  return { id: `${date}-${promptType}`, cardId: 'c', reviewedAt: new Date(date).toISOString(), rating, promptType, userAnswer: '', expectedAnswer: '', usedHint: false, wasTypo: false, responseTimeMs: 0 }
}
/** Deterministic sequence so ranking ties and shuffles are reproducible. */
function seeded(seed: number): () => number {
  let state = seed
  return () => { state = (state * 1664525 + 1013904223) % 2 ** 32; return state / 2 ** 32 }
}

describe('mastery requires typing evidence', () => {
  it('does not master from recognition answers alone', () => {
    const logs = [log('2026-01-01', 'meaningChoice'), log('2026-01-02', 'meaningChoice'), log('2026-01-03', 'meaningChoice')]
    expect(isMastered(card({ stage: 'production' }, 40), logs, 30)).toBe(false)
  })
  it('masters a production card with two typing days and enough stability', () => {
    const logs = [log('2026-01-01', 'meaningChoice'), log('2026-01-02', 'definition'), log('2026-01-05', 'exampleCloze')]
    expect(isMastered(card({ stage: 'production' }, 40), logs, 30)).toBe(true)
    expect(isMastered(card({ stage: 'production' }, 20), logs, 30)).toBe(false)
  })
  it('counts one typing day plus one recognition day as one day', () => {
    expect(isMastered(card({ stage: 'production' }, 40), [log('2026-01-01', 'meaningChoice'), log('2026-01-02', 'japaneseFallback')], 30)).toBe(false)
  })
  it('never masters a recognition-stage card', () => {
    const logs = [log('2026-01-01', 'definition'), log('2026-01-02', 'expressionCloze')]
    expect(isMastered(card({ stage: 'recognition' }, 40), logs, 30)).toBe(false)
  })
  it('reads legacy cards without a stage by the migration rule', () => {
    const logs = [log('2026-01-01', 'definition'), log('2026-01-02', 'definition')]
    expect(isMastered(card({ stage: undefined, mastered: true }, 40), logs, 30)).toBe(true)
    expect(cardStage(card({ stage: undefined }, 3), 7)).toBe('recognition')
  })
})

describe('promotion to typing', () => {
  it('switches stage exactly at the threshold', () => {
    expect(promoteStage(card({}, 6.99), 7).stage).toBe('recognition')
    expect(promoteStage(card({}, 7), 7).stage).toBe('production')
  })
  it('never demotes a production card', () => {
    expect(promoteStage(card({ stage: 'production' }, 0.5), 7).stage).toBe('production')
    const reviewed = scheduleReview(card({ stage: 'production' }, 0), 1, 0.9, [], 30, new Date('2026-01-01T00:00:00Z'), 7)
    expect(reviewed.fsrsCardData.stability).toBeLessThan(7)
    expect(reviewed.stage).toBe('production')
  })
  it('promotes after a review that pushes stability over the threshold', () => {
    const now = new Date('2026-01-20T00:00:00Z')
    const review = card({ fsrsCardData: { ...newFsrsCard(), state: 2, reps: 3, difficulty: 5, last_review: '2026-01-10T00:00:00Z', due: '2026-01-16T00:00:00Z' } }, 6)
    const promoted = scheduleReview(review, 3, 0.9, [], 30, now, 7)
    expect(promoted.fsrsCardData.stability).toBeGreaterThanOrEqual(7)
    expect(promoted.stage).toBe('production')
    expect(promoted.mastered).toBe(false)
    const kept = scheduleReview(review, 3, 0.9, [], 30, now, 365)
    expect(kept.stage).toBe('recognition')
  })
  it('gives newly scheduled legacy cards a stored stage', () => {
    const reviewed = scheduleReview(card({ stage: undefined }, 0), 3, 0.9, [], 30, new Date('2026-01-01T00:00:00Z'), 7)
    expect(reviewed.stage).toBe('recognition')
  })
})

describe('meaningChoice generation', () => {
  const target = { answer: 'study', meaning: '勉強する', definition: 'to learn', pos: ['verb'], cefr: 'A1' as const }
  const candidate = (text: string, pos: string[] = ['verb'], cefr: MeaningChoiceCandidate['cefr'] = 'A1'): MeaningChoiceCandidate => ({ text, pos, cefr })

  it('returns four unique choices including the answer', () => {
    const prompt = makeMeaningChoicePrompt(target, [candidate('走る'), candidate('走る'), candidate(' 勉強する '), candidate('食べる'), candidate('眠る'), candidate('泳ぐ')], seeded(1))
    expect(prompt?.type).toBe('meaningChoice')
    expect(prompt?.choices).toHaveLength(4)
    expect(prompt?.choices).toContain('勉強する')
    expect(new Set(prompt?.choices).size).toBe(4)
    expect(prompt?.answer).toBe('study')
  })
  it('fails when fewer than three distinct distractors exist', () => {
    expect(makeMeaningChoicePrompt(target, [candidate('走る'), candidate('走る'), candidate('勉強する'), candidate('食べる')], seeded(1))).toBeNull()
    expect(makeMeaningChoicePrompt({ ...target, meaning: null }, [candidate('走る'), candidate('食べる'), candidate('眠る')], seeded(1))).toBeNull()
  })
  it('prefers same POS, then nearby CEFR', () => {
    const pool = [candidate('名詞C2', ['noun'], 'C2'), candidate('名詞A1', ['noun'], 'A1'), candidate('動詞C2', ['verb'], 'C2'), candidate('動詞A2', ['verb'], 'A2'), candidate('動詞A1', ['verb'], 'A1')]
    const prompt = makeMeaningChoicePrompt(target, pool, seeded(3))
    expect(new Set(prompt?.choices)).toEqual(new Set(['勉強する', '動詞A1', '動詞A2', '動詞C2']))
  })
  it('shuffles the correct answer position', () => {
    const pool = [candidate('走る'), candidate('食べる'), candidate('眠る')]
    const positions = new Set(Array.from({ length: 20 }, (_, i) => makeMeaningChoicePrompt(target, pool, seeded(i + 1))?.choices?.indexOf('勉強する')))
    expect(positions.size).toBeGreaterThan(1)
  })
  it('builds word choices from other dictionary words', async () => {
    const word = (id: string, cefrLevel: DictionaryWord['cefrLevel'], pos: string[]): DictionaryWord => ({ id, lemma: id, normalizedLemma: id, pos, cefrLevel, cefrSource: 'CEFR-J', sourceCount: 2, sourceStatus: 'supported', sources: ['CEFR-J', 'DiQt'] })
    await dictionaryDb.words.bulkPut([word('study', 'A1', ['verb']), word('run', 'A1', ['verb']), word('eat', 'A2', ['verb']), word('sleep', 'A1', ['verb']), word('river', 'C1', ['noun'])])
    await dictionaryDb.meanings.bulkPut([
      { id: 'm1', wordId: 'study', language: 'ja', text: '勉強する', source: 'DiQt' }, { id: 'm2', wordId: 'run', language: 'ja', text: '走る', source: 'DiQt' },
      { id: 'm3', wordId: 'eat', language: 'ja', text: '食べる', source: 'DiQt' }, { id: 'm4', wordId: 'sleep', language: 'ja', text: '眠る', source: 'DiQt' },
      { id: 'm5', wordId: 'river', language: 'en', text: 'stream', source: 'DiQt' }
    ])
    const prompt = await makeMeaningChoice({ kind: 'word', id: 'study', ...target }, seeded(5))
    expect(new Set(prompt?.choices)).toEqual(new Set(['勉強する', '走る', '食べる', '眠る']))
    await dictionaryDb.meanings.delete('m4')
    expect(await makeMeaningChoice({ kind: 'word', id: 'study', ...target }, seeded(5))).toBeNull()
  })
  it('builds expression choices from expression meanings', async () => {
    const expressions = ['account for', 'give up', 'look after', 'carry on'].map((text, i) => ({ id: `x${i}`, text, normalizedText: text, cefrLevel: 'B1' as const, inPhraseList: true, inPhaveList: false, sourceCount: 2, sourceStatus: 'supported' as const, sources: ['PHRASE' as const] }))
    await dictionaryDb.expressions.bulkPut(expressions)
    await dictionaryDb.expressionMeanings.bulkPut(['説明する', 'あきらめる', '世話をする', '続ける'].map((text, i) => ({ id: `xm${i}`, expressionId: `x${i}`, language: 'ja', text, source: 'DiQt' as const })))
    const prompt = await makeMeaningChoice({ kind: 'expression', id: 'x0', answer: 'account for', meaning: '説明する', definition: null, pos: [], cefr: 'B1' }, seeded(9))
    expect(prompt?.answer).toBe('account for')
    expect(new Set(prompt?.choices)).toEqual(new Set(['説明する', 'あきらめる', '世話をする', '続ける']))
  })
})

describe('stage migration and persistence', () => {
  it('backfills stage on upgrade from version 2', async () => {
    const name = `WordRecallMigration_${crypto.randomUUID()}`
    const v2 = new Dexie(name)
    v2.version(2).stores({
      userWords: '&id, &normalizedLemma, addedAt, isActive', userExpressions: '&id, expressionId, parentUserWordId, enabled',
      studyCards: '&id, [targetType+targetId], targetType, targetId, lastReviewedAt, mastered, introductionSeen, fsrsCardData.due',
      reviewLogs: '&id, cardId, reviewedAt, [cardId+reviewedAt]', appSettings: '&id', progressSnapshots: '&id, date',
      syncMeta: '&id, userId, [userId+tableName+recordId]', syncState: '&id'
    })
    const legacy = (id: string, stability: number, mastered: boolean) => card({ id, mastered, stage: undefined }, stability)
    await v2.table('studyCards').bulkPut([legacy('mastered-low', 2, true), legacy('stable', 7, false), legacy('fresh', 6.9, false), { ...legacy('kept', 50, false), stage: 'recognition' }])
    v2.close()
    const upgraded = new UserDatabase(name)
    const stages = Object.fromEntries((await upgraded.studyCards.toArray()).map((c) => [c.id, c.stage]))
    expect(stages).toEqual({ 'mastered-low': 'production', stable: 'production', fresh: 'recognition', kept: 'recognition' })
    upgraded.close()
    await Dexie.delete(name)
  })
  it('fills the promotion threshold for settings saved before it existed', async () => {
    const legacy: Partial<AppSettings> = { ...defaultSettings, masteryStabilityDays: 45 }
    delete legacy.promotionStabilityDays
    await userDb.appSettings.put(legacy as AppSettings)
    expect(await ensureSettings()).toMatchObject({ masteryStabilityDays: 45, promotionStabilityDays: 7 })
  })
  it('keeps stage, meaningChoice logs and the promotion setting through a backup round trip', async () => {
    await userDb.appSettings.put({ ...defaultSettings, promotionStabilityDays: 10 })
    await userDb.studyCards.bulkPut([card({ id: 'r', stage: 'recognition' }), card({ id: 'p', stage: 'production' }, 12)])
    await userDb.reviewLogs.put({ ...log('2026-01-01', 'meaningChoice'), cardId: 'r' })
    const backup = JSON.parse(JSON.stringify(await createBackup())) as unknown
    expect(validateBackup(backup)).toBe(true)
    await userDb.studyCards.clear(); await userDb.reviewLogs.clear(); await userDb.appSettings.clear()
    await restoreBackup(backup)
    expect((await userDb.studyCards.get('r'))?.stage).toBe('recognition')
    expect((await userDb.studyCards.get('p'))?.stage).toBe('production')
    expect((await userDb.reviewLogs.toArray())[0]?.promptType).toBe('meaningChoice')
    expect((await userDb.appSettings.get('settings'))?.promotionStabilityDays).toBe(10)
  })
  it('accepts backups from before the two-stage format and rejects unknown stages', async () => {
    const legacyCard: Partial<StudyCard> = card()
    delete legacyCard.stage
    const backup = await createBackup()
    expect(validateBackup({ ...backup, data: { ...backup.data, studyCards: [legacyCard] } })).toBe(true)
    expect(validateBackup({ ...backup, data: { ...backup.data, studyCards: [{ ...legacyCard, stage: 'expert' }] } })).toBe(false)
  })
  it('syncs the stage with study cards', () => {
    expect(toRemotePayload('studyCards', card({ stage: 'production' }))).toMatchObject({ stage: 'production' })
  })
})
