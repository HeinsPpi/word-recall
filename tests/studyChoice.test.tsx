import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dictionaryDb } from '../src/db/dictionaryDb'
import { userDb } from '../src/db/userDb'
import { StudyPage } from '../src/pages/StudyPage'
import { registerWord } from '../src/services/userService'
import type { DictionaryWord } from '../src/types'

const word = (id: string): DictionaryWord => ({ id, lemma: id, normalizedLemma: id, pos: ['verb'], cefrLevel: 'A1', cefrSource: 'CEFR-J', sourceCount: 2, sourceStatus: 'supported', sources: ['CEFR-J', 'DiQt'] })
const meanings: Record<string, string> = { study: '勉強する', run: '走る', eat: '食べる', sleep: '眠る' }

beforeEach(async () => {
  await dictionaryDb.words.bulkPut(Object.keys(meanings).map(word))
  await dictionaryDb.meanings.bulkPut(Object.entries(meanings).map(([id, text]) => ({ id: `m-${id}`, wordId: id, language: 'ja', text, source: 'DiQt' as const })))
  await dictionaryDb.definitions.put({ id: 'd-study', wordId: 'study', text: 'to learn about a subject', source: 'Wiktionary' })
  await registerWord(word('study'), { lemma: 'study' })
})
afterEach(async () => { await dictionaryDb.delete(); await dictionaryDb.open(); await userDb.delete(); await userDb.open() })

describe('recognition study', () => {
  it('asks a new word as a meaning choice and grades it Good without typing', async () => {
    render(<StudyPage />)
    expect(await screen.findByText('CHOOSE THE MEANING')).toBeInTheDocument()
    expect(screen.queryByLabelText('答え')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button').filter((b) => b.className.startsWith('choice'))).toHaveLength(4)
    fireEvent.click(screen.getByRole('button', { name: '勉強する' }))
    expect(await screen.findByRole('heading', { name: 'Correct' })).toBeInTheDocument()
    await waitFor(async () => expect(await userDb.reviewLogs.count()).toBe(1))
    const [log] = await userDb.reviewLogs.toArray()
    expect(log).toMatchObject({ promptType: 'meaningChoice', rating: 3, userAnswer: '勉強する', expectedAnswer: 'study', usedHint: false })
  })
  it('grades a hinted answer Hard and 分からない Again', async () => {
    render(<StudyPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Hint' }))
    expect(screen.getByRole('status')).toHaveTextContent('to learn about a subject')
    fireEvent.click(screen.getByRole('button', { name: '分からない' }))
    expect(await screen.findByRole('heading', { name: 'もう一度覚えよう' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: '定義を確認' })).toBeInTheDocument()
    await waitFor(async () => expect(await userDb.reviewLogs.count()).toBe(1))
    expect((await userDb.reviewLogs.toArray())[0]).toMatchObject({ rating: 1, userAnswer: '', usedHint: true })
  })
  it('falls back to typing when distractors are missing', async () => {
    await dictionaryDb.meanings.bulkDelete(['m-run', 'm-eat'])
    render(<StudyPage />)
    expect(await screen.findByLabelText('答え')).toBeInTheDocument()
    expect(screen.queryByText('CHOOSE THE MEANING')).not.toBeInTheDocument()
  })
})
