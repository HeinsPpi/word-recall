import type { PromptType, ReviewLog, StudyCard, StudyStage, TypingPromptType } from '../types'

export interface ProgressTotals { initiallyKnown: number; learning: number; mastered: number; knownTotal: number; knownRate: number | null; needsEncounteredUpdate: boolean }
export function calculateProgress(totalEncountered: number | null, registered: number, mastered: number): ProgressTotals {
  const needsEncounteredUpdate = totalEncountered !== null && totalEncountered < registered
  if (totalEncountered === null || needsEncounteredUpdate) return { initiallyKnown: Math.max(0, (totalEncountered ?? 0) - registered), learning: registered - mastered, mastered, knownTotal: mastered, knownRate: null, needsEncounteredUpdate }
  const initiallyKnown = Math.max(0, totalEncountered - registered)
  const knownTotal = initiallyKnown + mastered
  return { initiallyKnown, learning: registered - mastered, mastered, knownTotal, knownRate: totalEncountered === 0 ? null : knownTotal / totalEncountered, needsEncounteredUpdate }
}

export const DEFAULT_PROMOTION_STABILITY_DAYS = 7
const typingPromptTypes: readonly PromptType[] = ['definition', 'exampleCloze', 'expressionCloze', 'japaneseFallback'] satisfies TypingPromptType[]
export function isTypingPrompt(type: PromptType): type is TypingPromptType { return typingPromptTypes.includes(type) }

/** Cards stored before the two-stage format have no stage; they are read with the same rule the v3 migration applies. */
export function cardStage(card: Pick<StudyCard, 'stage' | 'mastered' | 'fsrsCardData'>, promotionDays: number): StudyStage {
  if (card.stage) return card.stage
  return card.mastered || card.fsrsCardData.stability >= promotionDays ? 'production' : 'recognition'
}

/** Recognition cards move to typing once stable enough. Production cards never move back. */
export function promoteStage(card: StudyCard, promotionDays: number): StudyCard {
  const stage = cardStage(card, promotionDays)
  return { ...card, stage: stage === 'recognition' && card.fsrsCardData.stability >= promotionDays ? 'production' : stage }
}

/** Mastery needs typing-stage evidence: recognition answers alone never count. */
export function isMastered(card: StudyCard, logs: ReviewLog[], stabilityDays: number, promotionDays = DEFAULT_PROMOTION_STABILITY_DAYS): boolean {
  if (cardStage(card, promotionDays) !== 'production') return false
  if (card.fsrsCardData.stability < stabilityDays) return false
  const goodDays = new Set(logs.filter((l) => l.cardId === card.id && l.rating >= 3 && isTypingPrompt(l.promptType)).map((l) => l.reviewedAt.slice(0, 10)))
  return goodDays.size >= 2
}
