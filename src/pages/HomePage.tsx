import { useLiveQuery } from 'dexie-react-hooks'
import { DonutChart } from '../components/DonutChart'
import { readSettings, userDb } from '../db/userDb'
import { computeDailyPlan, monthDay } from '../services/dailyPlan'
import { calculateProgress } from '../utils/progress'
import type { Page } from '../components/BottomNav'

export function HomePage({ go }: { go: (page: Page) => void }) {
  const data = useLiveQuery(async () => {
    const settings = await readSettings(); const words = await userDb.userWords.filter((w) => w.isActive).count()
    const cards = await userDb.studyCards.toArray(); const reviewLogs = await userDb.reviewLogs.toArray(); const now = new Date()
    const plan = computeDailyPlan(cards, reviewLogs, settings, now); const due = plan.reviewCards
    return { settings, words, plan, mastered: cards.filter((c) => c.targetType === 'word' && c.mastered).length, expressionMastered: cards.filter((c) => c.targetType === 'expression' && c.mastered).length, expressionTotal: cards.filter((c) => c.targetType === 'expression').length, dueWords: due.filter((c) => c.targetType === 'word').length, dueExpressions: due.filter((c) => c.targetType === 'expression').length, newCount: plan.unintroducedTotal }
  }, [])
  if (!data) return <main><div className="skeleton tall"/></main>
  const progress = calculateProgress(data.settings.totalEncounteredWords, data.words, data.mastered)
  const backupAge = data.settings.lastBackupAt ? (Date.now() - new Date(data.settings.lastBackupAt).getTime()) / 86_400_000 : Infinity
  const { plan } = data
  return <main className="page home-page"><header><p className="eyebrow">TODAY</p><h1>学習の現在地</h1></header><section className="hero-card"><DonutChart initiallyKnown={progress.initiallyKnown} mastered={progress.mastered} learning={progress.learning} rate={progress.knownRate}/><div className="legend"><div><i className="gray"/><span>最初から既知</span><strong>{progress.initiallyKnown}</strong></div><div><i className="blue"/><span>アプリで定着</span><strong>{progress.mastered}</strong></div><div><i className="pale"/><span>学習中</span><strong>{progress.learning}</strong></div></div></section>{progress.needsEncounteredUpdate && <p className="notice">単語帳でここまで見た単語数を更新してください。</p>}<section className="daily-plan" aria-label="今日の学習"><h2>今日の学習</h2><p className="muted">単語・熟語の合計</p><div className="metric-row"><article><span>復習</span><strong>{plan.reviewCards.length}件</strong></article><article><span>新規</span><strong>{plan.newCards.length + plan.introducedToday}件</strong></article><article><span>合計</span><strong>{plan.totalToday}件</strong></article></div><p>{plan.remaining === 0 ? `今日の学習は完了（済み ${plan.doneToday}件）` : `済み ${plan.doneToday}件・あと ${plan.remaining}件`}</p>{plan.mode === 'date' && data.settings.learnByDate && plan.introDeadline && <div className="plan-targets"><p className="muted">目標日 {monthDay(data.settings.learnByDate)}（全単語のタイピング完了を目指す日）</p><p className="muted">一回は触れる期限 {monthDay(plan.introDeadline)}</p><p className="muted">今日の新規目安 {plan.baseQuota.toLocaleString('ja-JP')}語（あと{plan.remainingNewQuota.toLocaleString('ja-JP')}語）</p><p className="muted">未導入の残り {plan.unintroducedTotal.toLocaleString('ja-JP')}語</p></div>}</section><section className="metric-row"><article><span>単語復習</span><strong>{data.dueWords}</strong></article><article><span>新規学習待ち</span><strong>{data.newCount}</strong></article><article><span>熟語復習</span><strong>{data.dueExpressions}</strong></article></section><section className="expression-summary"><span>熟語・表現</span><strong>{data.expressionMastered} / {data.expressionTotal} 定着</strong></section><div className="primary-actions"><button className="primary" onClick={() => go('study')}>今日の学習を始める</button><button className="secondary" onClick={() => go('add')}>単語を追加</button></div>{backupAge > 30 && data.words > 0 && <button className="backup-nudge" onClick={() => go('settings')}>学習データのバックアップをおすすめします</button>}</main>
}
