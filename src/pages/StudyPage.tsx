import { useEffect, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { dictionaryDb } from '../db/dictionaryDb'
import { ensureSettings, readSettings, userDb } from '../db/userDb'
import type { ReviewLog, StudyCard, StudyPrompt } from '../types'
import {
  expressionDetails,
  getWordDetails,
  makeExpressionPrompts,
  makeMeaningChoice,
  makePrompts,
  type MeaningChoiceTarget
} from '../services/dictionaryService'
import { scheduleReview } from '../services/fsrsService'
import { normalizeAnswer } from '../utils/normalize'
import { isSafeTypo } from '../utils/typo'
import { SpeakButton } from '../components/SpeakButton'
import { updateDailySnapshot } from '../services/userService'
import { requestSync } from '../services/syncService'
import { cardStage } from '../utils/progress'
import { computeDailyPlan } from '../services/dailyPlan'

interface StudyItem {
  card: StudyCard
  label: string
  pos: string
  cefr: string | null
  ipa: string | null
  meaning: string | null
  definition: string | null
  example: string | null
  prompts: StudyPrompt[]
}
interface AnswerState {
  rating: 1 | 2 | 3
  correct: boolean
  typo: boolean
  expected: string
  user: string
  promoted: boolean
}
type LoadedItem = StudyItem & { choiceTarget: MeaningChoiceTarget }

/** Recognition-stage cards get a meaning choice; when one cannot be built they keep the typing prompts. */
async function loadStudyItem(
  card: StudyCard,
  promotionDays: number
): Promise<StudyItem | null> {
  const loaded = await loadItem(card)
  if (!loaded) return null
  const { choiceTarget, ...item } = loaded
  const choice =
    cardStage(card, promotionDays) === 'recognition'
      ? await makeMeaningChoice(choiceTarget)
      : null
  return choice ? { ...item, prompts: [choice] } : item
}

async function loadItem(card: StudyCard): Promise<LoadedItem | null> {
  if (card.targetType === 'word') {
    const userWord = await userDb.userWords.get(card.targetId)
    if (!userWord) return null
    const dictionaryWord = userWord.dictionaryWordId
      ? await dictionaryDb.words.get(userWord.dictionaryWordId)
      : null
    if (dictionaryWord) {
      const d = await getWordDetails(dictionaryWord)
      const prompts = makePrompts(d, {
        meaning: userWord.customMeaningJa,
        definition: userWord.customDefinitionEn,
        example: userWord.customExample
      })
      const meaning =
        userWord.customMeaningJa ??
        d.meanings.find((m) => m.language === 'ja')?.text ??
        null
      const definition =
        userWord.customDefinitionEn ?? d.definitions[0]?.text ?? null
      return {
        card,
        label: userWord.lemma,
        pos: dictionaryWord.pos.join(' · '),
        cefr: dictionaryWord.cefrLevel,
        ipa: d.pronunciations[0]?.ipa ?? null,
        meaning,
        definition,
        example: userWord.customExample ?? d.examples[0]?.sentence ?? null,
        prompts,
        choiceTarget: {
          kind: 'word',
          id: dictionaryWord.id,
          answer: userWord.lemma,
          meaning,
          definition,
          pos: dictionaryWord.pos,
          cefr: dictionaryWord.cefrLevel
        }
      }
    }
    return {
      card,
      choiceTarget: {
        kind: 'word',
        id: null,
        answer: userWord.lemma,
        meaning: userWord.customMeaningJa,
        definition: userWord.customDefinitionEn,
        pos: [],
        cefr: null
      },
      label: userWord.lemma,
      pos: '',
      cefr: null,
      ipa: null,
      meaning: userWord.customMeaningJa,
      definition: userWord.customDefinitionEn,
      example: userWord.customExample,
      prompts: [
        {
          type: userWord.customDefinitionEn ? 'definition' : 'japaneseFallback',
          prompt:
            userWord.customDefinitionEn ??
            userWord.customMeaningJa ??
            '綴りを思い出してください',
          answer: userWord.lemma,
          meaning: userWord.customMeaningJa,
          definition: userWord.customDefinitionEn
        }
      ]
    }
  }
  const relation = await userDb.userExpressions.get(card.targetId)
  if (!relation) return null
  const d = await expressionDetails(relation.expressionId)
  if (!d) return null
  const meaning = d.meanings.find((m) => m.language === 'ja')?.text ?? null
  return {
    card,
    label: d.expression.text,
    pos: 'expression',
    cefr: d.expression.cefrLevel,
    ipa: null,
    meaning,
    definition: null,
    example: d.examples[0]?.sentence ?? null,
    prompts: makeExpressionPrompts(d.expression.text, d.meanings, d.examples),
    choiceTarget: {
      kind: 'expression',
      id: d.expression.id,
      answer: d.expression.text,
      meaning,
      definition: null,
      pos: [],
      cefr: d.expression.cefrLevel
    }
  }
}

export function StudyPage() {
  const source = useLiveQuery(async () => {
    const [cards, reviewLogs, settings] = await Promise.all([
      userDb.studyCards.toArray(),
      userDb.reviewLogs.toArray(),
      readSettings()
    ])
    return { cards, reviewLogs, settings }
  }, [])
  const [queue, setQueue] = useState<StudyCard[] | null>(null)
  const [item, setItem] = useState<StudyItem | null>(null)
  const [index, setIndex] = useState(0)
  const [answer, setAnswer] = useState('')
  const [answerState, setAnswerState] = useState<AnswerState | null>(null)
  const [hint, setHint] = useState(0)
  const [startedAt, setStartedAt] = useState(Date.now())
  const [summary, setSummary] = useState<{
    reviewed: number
    correct: number
    again: number
    newlyMastered: number
    struggled: string[]
  } | null>(null)
  const resultRef = useRef({
    reviewed: 0,
    correct: 0,
    again: 0,
    newlyMastered: 0,
    struggled: [] as string[]
  })
  useEffect(() => {
    // The queue is fixed when the session starts; cards that fall due again mid-session wait for the next one.
    if (source && queue === null)
      setQueue(
        computeDailyPlan(
          source.cards,
          source.reviewLogs,
          source.settings,
          new Date()
        ).queue
      )
  }, [source, queue])
  useEffect(() => {
    if (!queue) return
    if (index >= queue.length) {
      if (queue.length > 0) {
        setSummary({ ...resultRef.current })
        void updateDailySnapshot()
      }
      return
    }
    const card = queue[index]
    void ensureSettings()
      .then((settings) => loadStudyItem(card, settings.promotionStabilityDays))
      .then(setItem)
  }, [queue, index])
  const prompt = useMemo(
    () =>
      item?.prompts[
        item.card.promptCursor % Math.max(1, item.prompts.length)
      ] ?? null,
    [item]
  )
  if (summary)
    return (
      <main className="page completion">
        <p className="eyebrow">SESSION COMPLETE</p>
        <h1>今日の学習終了</h1>
        <div className="completion-grid">
          <div>
            <span>復習</span>
            <strong>{summary.reviewed}</strong>
          </div>
          <div>
            <span>正解</span>
            <strong>{summary.correct}</strong>
          </div>
          <div>
            <span>要復習</span>
            <strong>{summary.again}</strong>
          </div>
          <div>
            <span>新しく定着</span>
            <strong>{summary.newlyMastered}</strong>
          </div>
        </div>
        {summary.struggled.length > 0 && (
          <section>
            <h2>今日苦戦した単語</h2>
            <p>{summary.struggled.join(' · ')}</p>
          </section>
        )}
        <p className="reflection">
          画面を見ずに、苦戦した語を一度思い出してみましょう。
        </p>
        <button
          className="secondary"
          onClick={() => {
            setQueue(null)
            setIndex(0)
            setSummary(null)
            resultRef.current = {
              reviewed: 0,
              correct: 0,
              again: 0,
              newlyMastered: 0,
              struggled: []
            }
          }}
        >
          更新
        </button>
      </main>
    )
  if (!queue || (queue.length && !item))
    return (
      <main className="page">
        <div className="skeleton tall" />
      </main>
    )
  if (queue.length === 0)
    return (
      <main className="page empty-state">
        <div className="check-mark">✓</div>
        <h1>今日の学習は完了です</h1>
        <p>次の復習時刻になるまで、追加の操作は必要ありません。</p>
      </main>
    )
  if (!item || !prompt)
    return (
      <main className="page empty-state">
        <h1>問題を作れません</h1>
        <p>
          この項目には安全に利用できる定義・例文・意味がありません。単語詳細から情報を追加してください。
        </p>
        <button onClick={() => setIndex((i) => i + 1)}>次へ</button>
      </main>
    )
  const currentItem = item
  const currentPrompt = prompt
  async function submit() {
    if (!answer.trim() || answerState) return
    const exact =
      normalizeAnswer(answer) === normalizeAnswer(currentPrompt.answer)
    const valid =
      (await dictionaryDb.words
        .where('normalizedLemma')
        .equals(normalizeAnswer(answer))
        .count()) > 0
    const typo =
      !exact &&
      isSafeTypo(
        answer,
        currentPrompt.answer,
        valid,
        currentItem.card.targetType === 'expression'
      )
    const rating: 1 | 2 | 3 = exact ? (hint > 0 ? 2 : 3) : typo ? 2 : 1
    await record({
      rating,
      correct: exact,
      typo,
      expected: currentPrompt.answer,
      user: answer,
      promoted: false
    })
  }
  /** `choice` is null for 分からない; it is logged as an empty answer. */
  async function choose(choice: string | null) {
    if (answerState) return
    const correct = choice !== null && choice === currentPrompt.meaning
    await record({
      rating: correct ? (hint > 0 ? 2 : 3) : 1,
      correct,
      typo: false,
      expected: currentPrompt.answer,
      user: choice ?? '',
      promoted: false
    })
  }
  async function record(state: AnswerState) {
    const { rating, typo } = state
    setAnswerState(state)
    const settings = await ensureSettings()
    const reviewedAt = new Date()
    const log: ReviewLog = {
      id: `review_${crypto.randomUUID()}`,
      cardId: currentItem.card.id,
      reviewedAt: reviewedAt.toISOString(),
      rating,
      promptType: currentPrompt.type,
      userAnswer: state.user,
      expectedAnswer: currentPrompt.answer,
      usedHint: hint > 0,
      wasTypo: typo,
      responseTimeMs: Date.now() - startedAt
    }
    const logs = [
      ...(await userDb.reviewLogs
        .where('cardId')
        .equals(currentItem.card.id)
        .toArray()),
      log
    ]
    const updated = scheduleReview(
      currentItem.card,
      rating,
      settings.desiredRetention,
      logs,
      settings.masteryStabilityDays,
      reviewedAt,
      settings.promotionStabilityDays
    )
    // A new item is introduced by recalling it, not by exposing its answer.
    // The first submitted attempt completes the introduction regardless of rating.
    updated.introductionSeen = true
    updated.promptCursor += 1
    await userDb.transaction(
      'rw',
      [userDb.reviewLogs, userDb.studyCards],
      async () => {
        await userDb.reviewLogs.add(log)
        await userDb.studyCards.put(updated)
      }
    )
    requestSync()
    if (
      cardStage(currentItem.card, settings.promotionStabilityDays) ===
        'recognition' &&
      updated.stage === 'production'
    )
      setAnswerState((current) => current && { ...current, promoted: true })
    resultRef.current.reviewed += 1
    if (state.correct) resultRef.current.correct += 1
    if (rating === 1) {
      resultRef.current.again += 1
      if (!resultRef.current.struggled.includes(currentItem.label))
        resultRef.current.struggled.push(currentItem.label)
    }
    if (!currentItem.card.mastered && updated.mastered)
      resultRef.current.newlyMastered += 1
  }
  function next() {
    setAnswer('')
    setAnswerState(null)
    setHint(0)
    setItem(null)
    setStartedAt(Date.now())
    setIndex((i) => i + 1)
  }
  return (
    <main className="page study-page">
      <div className="step-count">
        {index + 1} / {queue.length}
      </div>
      <section className="question-card">
        {prompt.type === 'meaningChoice' ? (
          <>
            <p className="prompt-label">CHOOSE THE MEANING</p>
            <h1>{prompt.prompt}</h1>
            <p className="choice-meta">
              {[item.pos, item.ipa && `/${item.ipa}/`]
                .filter(Boolean)
                .join(' · ')}{' '}
              {item.cefr && <span className="badge">{item.cefr}</span>}
            </p>
            {hint >= 1 && (
              <p className="hint" role="status">
                {prompt.definition ??
                  item.example ??
                  `${prompt.meaning?.[0] ?? ''}…`}
              </p>
            )}
            <div className="choice-list" role="group" aria-label="意味の選択肢">
              {prompt.choices?.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  className={`choice${
                    answerState && choice === prompt.meaning
                      ? ' is-correct'
                      : answerState && choice === answerState.user
                        ? ' is-chosen'
                        : ''
                  }`}
                  disabled={Boolean(answerState)}
                  onClick={() => void choose(choice)}
                >
                  {choice}
                </button>
              ))}
            </div>
            {!answerState && (
              <div className="answer-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={hint >= 1}
                  onClick={() => setHint(1)}
                >
                  Hint
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => void choose(null)}
                >
                  分からない
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <p className="prompt-label">
              {prompt.type === 'definition'
                ? 'ENGLISH DEFINITION'
                : prompt.type === 'japaneseFallback'
                  ? 'MEANING'
                  : 'COMPLETE THE SENTENCE'}
            </p>
            <h1>{prompt.prompt}</h1>
            {hint >= 1 && (
              <p className="hint" role="status">
                {prompt.answer[0]}
                {'_'.repeat(Math.max(1, prompt.answer.length - 1))}
              </p>
            )}
            {hint >= 2 && (
              <p className="hint" role="status">
                {prompt.meaning ?? `${prompt.answer.length}文字 · ${item.pos}`}
              </p>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void submit()
              }}
            >
              <input
                autoFocus
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                disabled={Boolean(answerState)}
                aria-label="答え"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
              />
              {!answerState && (
                <div className="answer-actions">
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => setHint((h) => Math.min(2, h + 1))}
                  >
                    Hint
                  </button>
                  <button className="primary" disabled={!answer.trim()}>
                    回答
                  </button>
                </div>
              )}
            </form>
          </>
        )}
        {answerState && (
          <div
            className={`feedback ${answerState.correct ? 'correct' : answerState.typo ? 'typo' : 'incorrect'}`}
            aria-live="polite"
          >
            <h2>
              {answerState.correct
                ? 'Correct'
                : answerState.typo
                  ? 'スペルミス'
                  : 'もう一度覚えよう'}
            </h2>
            {!answerState.correct && (
              <p>
                Your answer <strong>{answerState.user || '分からない'}</strong>
              </p>
            )}
            <p>
              Correct answer <strong>{answerState.expected}</strong>{' '}
              <SpeakButton text={answerState.expected} />
            </p>
            {prompt.meaning && <p>{prompt.meaning}</p>}
            {answerState.promoted && (
              <p className="muted">次回からタイピングで復習します</p>
            )}
            {!answerState.correct && (
              <section className="recall-review" aria-label="定義を確認">
                <h3>定義を確認</h3>
                {prompt.definition && (
                  <StudyInfo
                    label="English definition"
                    value={prompt.definition}
                  />
                )}
                {item.example && (
                  <StudyInfo label="Example" value={item.example} />
                )}
                {!prompt.definition && !item.example && prompt.meaning && (
                  <p>{prompt.meaning}</p>
                )}
              </section>
            )}
            <button className="primary" onClick={next}>
              Next
            </button>
          </div>
        )}
      </section>
    </main>
  )
}
function StudyInfo({ label, value }: { label: string; value: string }) {
  return (
    <div className="study-info">
      <span>{label}</span>
      <p>{value}</p>
    </div>
  )
}
