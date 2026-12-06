import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

import { getPageHistory, getPageVersionAt } from '../../src/core/history.js'
import { renamePage, savePage } from '../../src/core/page-ops.js'
import { commitPaths } from '../../src/core/git.js'
import { loadState } from '../../src/core/state.js'

describe('page history', () => {
  let wikiDir = ''

  const commit = (message: string) => {
    execFileSync('git', ['add', '-A'], { cwd: wikiDir })
    execFileSync('git', ['commit', '-q', '--no-verify', '-m', message], { cwd: wikiDir })
  }

  beforeAll(() => {
    wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-history-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: wikiDir, stdio: 'ignore' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Axiom Test')
    git('config', 'commit.gpgsign', 'false')
  })

  afterAll(() => {
    fs.rmSync(wikiDir, { recursive: true, force: true })
  })

  it('does not give a new stub the history of a similar existing page', () => {
    savePage(wikiDir, { id: 'concepts/variance', title: 'Variance', body: 'Links to [[entities/thing]].' })
    commit('Create variance')
    savePage(wikiDir, { id: 'concepts/recoverable', title: 'Recoverable', body: 'keep me' })
    commit('Create recoverable')

    const history = getPageHistory(wikiDir, 'concepts/recoverable')
    expect(history.commits.map((c) => c.subject)).toEqual(['Create recoverable'])

    // Restoring the only version must bring back this page, not its look-alike.
    const only = history.commits[0]!.hash
    expect(getPageVersionAt(wikiDir, 'concepts/recoverable', only)).toContain('keep me')
  })

  it('still follows a real rename back to the page it was', () => {
    const body = [
      'Raft elects a leader, replicates a log, and commits an entry once a majority has stored it.',
      'Followers redirect clients to the leader and run an election after a missed heartbeat.',
      'Safety rests on the rule that a candidate must hold every committed entry before it can win.',
    ].join('\n\n')
    savePage(wikiDir, { id: 'concepts/raft', title: 'Raft', summary: 'Consensus.', body })
    commit('Create raft')

    renamePage(wikiDir, 'concepts/raft', 'concepts/raft-consensus', loadState(wikiDir))
    expect(commitPaths(wikiDir, ['wiki/pages'], 'Rename raft')).toBe(true)

    const history = getPageHistory(wikiDir, 'concepts/raft-consensus')
    expect(history.commits.map((c) => c.subject)).toEqual(['Rename raft', 'Create raft'])

    const created = history.commits[1]!.hash
    expect(getPageVersionAt(wikiDir, 'concepts/raft-consensus', created)).toContain('Raft elects a leader')
  })
})
