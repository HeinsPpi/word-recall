import { dictionaryDb } from '../db/dictionaryDb'
import type { CefrLevel, Definition, DictionaryExpression, DictionaryWord, Example, ExpressionExample, ExpressionMeaning, Meaning, Pronunciation, StudyPrompt, WiktionaryExistence } from '../types'
import { rankExpressions } from '../utils/expressions'
import { levenshtein } from '../utils/typo'
import { normalizeLookup } from '../utils/normalize'

export interface WordDetails { word: DictionaryWord; meanings: Meaning[]; definitions: Definition[]; pronunciations: Pronunciation[]; examples: Example[] }
export type SearchResult = { kind: 'word'; details: WordDetails; matchedBy: 'lemma' | 'form' } | { kind: 'expression'; details: NonNullable<Awaited<ReturnType<typeof expressionDetails>>> } | { kind: 'existence'; entry: WiktionaryExistence } | { kind: 'missing'; suggestions: DictionaryWord[] }

export async function getWordDetails(word: DictionaryWord): Promise<WordDetails> {
  const [meanings, definitions, pronunciations, examples] = await Promise.all([
    dictionaryDb.meanings.where('wordId').equals(word.id).toArray(), dictionaryDb.definitions.where('wordId').equals(word.id).toArray(),
    dictionaryDb.pronunciations.where('wordId').equals(word.id).toArray(), dictionaryDb.examples.where('wordId').equals(word.id).toArray()
  ])
  return { word, meanings, definitions, pronunciations, examples }
}

export async function searchDictionary(input: string): Promise<SearchResult> {
  const normalized = normalizeLookup(input)
  const exact = await dictionaryDb.words.where('normalizedLemma').equals(normalized).first()
  if (exact) return { kind: 'word', details: await getWordDetails(exact), matchedBy: 'lemma' }
  const form = await dictionaryDb.wordForms.where('normalizedForm').equals(normalized).first()
  if (form) { const word = await dictionaryDb.words.get(form.wordId); if (word) return { kind: 'word', details: await getWordDetails(word), matchedBy: 'form' } }
  const expression = await dictionaryDb.expressions.where('normalizedText').equals(normalized).first()
  if (expression) { const details = await expressionDetails(expression.id); if (details) return { kind: 'expression', details } }
  const existence = await dictionaryDb.wiktionaryExistence.get(normalized)
  if (existence) return { kind: 'existence', entry: existence }
  const prefix = normalized.slice(0, 2)
  const pool = await dictionaryDb.words.where('normalizedLemma').startsWith(prefix).limit(100).toArray()
  const suggestions = pool.map((word) => ({ word, distance: levenshtein(normalized, word.normalizedLemma) })).filter((x) => x.distance <= Math.max(1, Math.floor(normalized.length / 4))).sort((a, b) => a.distance - b.distance).slice(0, 5).map((x) => x.word)
  return { kind: 'missing', suggestions }
}

export async function relatedExpressions(wordId: string): Promise<DictionaryExpression[]> {
  const relations = await dictionaryDb.expressionWords.where('wordId').equals(wordId).toArray()
  const expressions = (await Promise.all(relations.map((r) => dictionaryDb.expressions.get(r.expressionId)))).filter((v): v is DictionaryExpression => Boolean(v))
  return rankExpressions(expressions)
}

export async function expressionDetails(expressionId: string): Promise<{ expression: DictionaryExpression; meanings: ExpressionMeaning[]; examples: ExpressionExample[] } | null> {
  const expression = await dictionaryDb.expressions.get(expressionId); if (!expression) return null
  const [meanings, examples] = await Promise.all([dictionaryDb.expressionMeanings.where('expressionId').equals(expressionId).toArray(), dictionaryDb.expressionExamples.where('expressionId').equals(expressionId).toArray()])
  return { expression, meanings, examples }
}

export function makePrompts(details: WordDetails, custom?: { meaning: string | null; definition: string | null; example: string | null }): StudyPrompt[] {
  const answer = details.word.lemma
  const meaning = custom?.meaning ?? details.meanings.find((m) => m.language === 'ja')?.text ?? null
  const definition = custom?.definition ?? details.definitions[0]?.text ?? null
  const prompts: StudyPrompt[] = []
  if (definition) prompts.push({ type: 'definition', prompt: definition, answer, meaning, definition })
  for (const example of details.examples) {
    const surface = example.targetSurface
    if (surface && normalizeLookup(example.sentence).includes(normalizeLookup(surface))) {
      const pattern = new RegExp(surface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      prompts.push({ type: 'exampleCloze', prompt: example.sentence.replace(pattern, '______'), answer: surface, meaning, definition })
    }
  }
  if (custom?.example && normalizeLookup(custom.example).includes(normalizeLookup(answer))) {
    const pattern = new RegExp(answer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    prompts.push({ type: 'exampleCloze', prompt: custom.example.replace(pattern, '______'), answer, meaning, definition })
  }
  if (prompts.length === 0 && meaning) prompts.push({ type: 'japaneseFallback', prompt: meaning, answer, meaning, definition })
  return prompts
}

export function makeExpressionPrompts(text: string, meanings: ExpressionMeaning[], examples: ExpressionExample[]): StudyPrompt[] {
  const meaning = meanings.find((m) => m.language === 'ja')?.text ?? null
  const prompts: StudyPrompt[] = []
  for (const example of examples) if (example.targetSurface && normalizeLookup(example.sentence).includes(normalizeLookup(example.targetSurface))) {
    const surface = example.targetSurface; const pattern = new RegExp(surface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    prompts.push({ type: 'expressionCloze', prompt: example.sentence.replace(pattern, '______'), answer: text, meaning, definition: null })
  }
  if (prompts.length === 0 && meaning) prompts.push({ type: 'japaneseFallback', prompt: meaning, answer: text, meaning, definition: null })
  return prompts
}

export interface MeaningChoiceTarget { kind: 'word' | 'expression'; id: string | null; answer: string; meaning: string | null; definition: string | null; pos: string[]; cefr: CefrLevel | null }
export interface MeaningChoiceCandidate { text: string; pos: string[]; cefr: CefrLevel | null }
type Random = () => number

const cefrLevels: CefrLevel[] = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2']
const choiceKey = (text: string) => text.normalize('NFKC').replace(/\s+/g, '')
function cefrDistance(a: CefrLevel | null, b: CefrLevel | null): number { return a && b ? Math.abs(cefrLevels.indexOf(a) - cefrLevels.indexOf(b)) : cefrLevels.length }
/** Lower is a closer distractor: same POS first, then nearby CEFR level, then anything else. */
function distractorScore(target: Pick<MeaningChoiceTarget, 'pos' | 'cefr'>, candidate: Pick<MeaningChoiceCandidate, 'pos' | 'cefr'>): number {
  return (candidate.pos.some((p) => target.pos.includes(p)) ? 0 : 10) + cefrDistance(target.cefr, candidate.cefr)
}
function rankByScore<T>(items: T[], score: (item: T) => number, random: Random): T[] {
  return items.map((item) => ({ item, score: score(item), tie: random() })).sort((a, b) => a.score - b.score || a.tie - b.tie).map((x) => x.item)
}
function shuffle<T>(items: T[], random: Random): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [result[i], result[j]] = [result[j], result[i]] }
  return result
}

/** Builds a four-way Japanese meaning question, or null when the item has no meaning or fewer than three usable distractors. */
export function makeMeaningChoicePrompt(target: Omit<MeaningChoiceTarget, 'kind' | 'id'>, candidates: MeaningChoiceCandidate[], random: Random = Math.random): StudyPrompt | null {
  if (!target.meaning?.trim()) return null
  const meaning = target.meaning.trim()
  const seen = new Set([choiceKey(meaning)])
  const distractors: string[] = []
  for (const candidate of rankByScore(candidates, (c) => distractorScore(target, c), random)) {
    const text = candidate.text.trim(); const key = choiceKey(text)
    if (!key || seen.has(key)) continue
    seen.add(key); distractors.push(text)
    if (distractors.length === 3) break
  }
  if (distractors.length < 3) return null
  return { type: 'meaningChoice', prompt: target.answer, answer: target.answer, meaning, definition: target.definition, choices: shuffle([meaning, ...distractors], random) }
}

const candidatePoolSize = 24
async function randomSlice<T>(collection: { count(): Promise<number>; offset(n: number): { limit(n: number): { toArray(): Promise<T[]> } } }, size: number, random: Random): Promise<T[]> {
  const count = await collection.count()
  return collection.offset(Math.floor(random() * Math.max(0, count - size))).limit(size).toArray()
}

async function wordCandidates(target: MeaningChoiceTarget, random: Random): Promise<MeaningChoiceCandidate[]> {
  const levels = target.cefr ? cefrLevels.filter((level) => cefrDistance(level, target.cefr) <= 1) : []
  const pools = await Promise.all([
    ...levels.map((level) => randomSlice<DictionaryWord>(dictionaryDb.words.where('cefrLevel').equals(level), 200, random)),
    randomSlice<DictionaryWord>(dictionaryDb.words.toCollection(), 100, random)
  ])
  const words = [...new Map(pools.flat().filter((w) => w.id !== target.id).map((w) => [w.id, w])).values()]
  const picked = rankByScore(words, (w) => distractorScore(target, { pos: w.pos, cefr: w.cefrLevel }), random).slice(0, candidatePoolSize)
  const byId = new Map(picked.map((w) => [w.id, w]))
  const meanings = await dictionaryDb.meanings.where('wordId').anyOf([...byId.keys()]).toArray()
  return meanings.filter((m) => m.language === 'ja').map((m) => ({ text: m.text, pos: byId.get(m.wordId)?.pos ?? [], cefr: byId.get(m.wordId)?.cefrLevel ?? null }))
}

async function expressionCandidates(target: MeaningChoiceTarget, random: Random): Promise<MeaningChoiceCandidate[]> {
  const expressions = (await dictionaryDb.expressions.toArray()).filter((x) => x.id !== target.id)
  const picked = rankByScore(expressions, (x) => cefrDistance(target.cefr, x.cefrLevel), random).slice(0, candidatePoolSize)
  const byId = new Map(picked.map((x) => [x.id, x]))
  const meanings = await dictionaryDb.expressionMeanings.where('expressionId').anyOf([...byId.keys()]).toArray()
  return meanings.filter((m) => m.language === 'ja').map((m) => ({ text: m.text, pos: [], cefr: byId.get(m.expressionId)?.cefrLevel ?? null }))
}

/** Recognition-stage question. Distractors come only from other dictionary entries of the same kind. */
export async function makeMeaningChoice(target: MeaningChoiceTarget, random: Random = Math.random): Promise<StudyPrompt | null> {
  if (!target.meaning?.trim()) return null
  const candidates = target.kind === 'word' ? await wordCandidates(target, random) : await expressionCandidates(target, random)
  return makeMeaningChoicePrompt(target, candidates, random)
}
