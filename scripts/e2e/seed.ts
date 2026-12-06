/**
 * Builds a throwaway Axiom Wiki project with realistic fixture content for the
 * end-to-end suite. No LLM and no API key: every page goes through the same
 * writers the product uses (`savePage`, `capture`, `appendLog`, `saveState`).
 *
 *   tsx scripts/e2e/seed.ts <project-dir> [--bulk N]
 *
 * Layout written under <project-dir>:
 *   axiom/config.json   local config (provider ollama, so no key is needed)
 *   axiom/raw/…         three source files, two of them "ingested"
 *   axiom/wiki/…        pages, index, moc, log
 *   axiom/state.json    compilation state for the ingested sources
 *
 * The expected numbers are exported as FIXTURE so the cases and the runner
 * agree on them; `seedProject` asserts them against a real snapshot.
 */
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import matter from 'gray-matter'

import { appendLog, scaffoldWiki, updateIndex, updateMOC } from '../../src/core/wiki.js'
import { savePage } from '../../src/core/page-ops.js'
import { capture } from '../../src/core/inbox.js'
import { loadState, recordIngest, saveState } from '../../src/core/state.js'
import { buildWikiSnapshot } from '../../src/core/snapshot.js'
import {
  addDays,
  countRevisitDue,
  localDate,
  planRevisit,
  setRevisitInRaw,
  type RevisitState,
} from '../../src/core/revisit.js'
import { appendScoutEvent, queueShare, scoutSummary } from '../../src/core/scout.js'

interface Seed {
  id: string
  title: string
  summary: string
  tags: string[]
  body: string
}

const concept = (slug: string, title: string, summary: string, tags: string[], body: string): Seed => ({
  id: `concepts/${slug}`,
  title,
  summary,
  tags,
  body,
})
const entity = (slug: string, title: string, summary: string, tags: string[], body: string): Seed => ({
  id: `entities/${slug}`,
  title,
  summary,
  tags,
  body,
})

/** An 11-character id that looks like a YouTube video and points nowhere real. */
const RAFT_TALK_ID = 'e2eRaftTalk'

const CURATED: Seed[] = [
  concept(
    'raft-consensus',
    'Raft Consensus',
    'A consensus algorithm designed to be understandable, built on leader election and log replication.',
    ['distributed', 'consensus'],
    `Raft splits consensus into leader election, log replication and safety. A cluster elects one leader, and the leader accepts every write and replicates it to followers.

An entry is committed once a **quorum** of nodes has stored it. See [[concepts/quorum]] for why majorities matter and [[concepts/leader-election]] for how terms and heartbeats pick a leader.

Raft was introduced by [[entities/diego-ongaro]] as a more teachable alternative to [[concepts/paxos]]. It is the core of [[entities/etcd]]. The original paper is summarised in [[sources/raft-paper]].

## Safety

A candidate can only win if its log is at least as up to date as a majority of the cluster, so a committed entry is never lost.`,
  ),
  concept(
    'paxos',
    'Paxos',
    'The classic family of consensus protocols, proven correct but famously hard to implement.',
    ['distributed', 'consensus'],
    `Paxos lets a group of nodes agree on a single value even when some nodes fail. Proposers send numbered proposals and acceptors promise to ignore lower numbers.

It was described by [[entities/leslie-lamport]]. Multi-Paxos chains many decisions into a replicated log, which is what [[concepts/raft-consensus]] makes explicit. Compare the two in [[analyses/raft-vs-paxos]]. Like Raft it relies on a [[concepts/quorum]].`,
  ),
  concept(
    'quorum',
    'Quorum',
    'The minimum number of nodes that must agree for an operation to count as committed.',
    ['distributed', 'consensus'],
    `A quorum is usually a strict majority: with N replicas, floor(N/2)+1 nodes. Any two majorities overlap in at least one node, which is the property that stops a split brain.

Leaderless stores such as [[entities/cassandra]] and [[entities/dynamodb]] expose tunable quorums through read and write counts: choose R + W > N and a read always sees the latest acknowledged write.

Used by [[concepts/raft-consensus]], [[concepts/paxos]] and [[concepts/replication]].`,
  ),
  concept(
    'leader-election',
    'Leader Election',
    'How a cluster picks the single node that coordinates writes.',
    ['distributed', 'consensus'],
    `Nodes start as followers. If a follower hears no heartbeat before its election timeout, it becomes a candidate, increments the term and asks for votes.

Randomised timeouts keep two candidates from splitting the vote forever. [[entities/zookeeper]] offers leader election as a recipe on top of ephemeral nodes. The mechanism is central to [[concepts/raft-consensus]].`,
  ),
  concept(
    'replication',
    'Replication',
    'Keeping copies of data on several nodes for durability and availability.',
    ['distributed', 'storage'],
    `Replication can be synchronous, waiting for followers to acknowledge, or asynchronous, trading durability for latency. Leader-based systems ship a [[concepts/write-ahead-log]] to followers; leaderless systems write to several replicas and rely on [[concepts/gossip-protocol]] and repair.

Compare with partitioning in [[concepts/sharding]]. Strongly consistent replication needs a [[concepts/quorum]].

Related technique: [[concepts/chain-replication]] arranges replicas in a line so that writes flow head to tail.`,
  ),
  concept(
    'sharding',
    'Sharding',
    'Splitting a dataset across nodes so each holds only part of it.',
    ['distributed', 'storage'],
    `A shard key decides which node owns a row. Range sharding keeps neighbours together; hash sharding spreads load evenly but makes range scans expensive.

Each shard is usually replicated, see [[concepts/replication]]. [[entities/spanner]] and [[entities/cassandra]] both shard automatically. Cross-shard transactions need [[concepts/two-phase-commit]].`,
  ),
  concept(
    'consistency-models',
    'Consistency Models',
    'The guarantees a distributed store makes about what reads can observe.',
    ['distributed', 'database'],
    `From strongest to weakest: linearizable, sequential, causal, eventual. A linearizable store behaves as if there were one copy of the data.

[[entities/spanner]] offers external consistency, [[entities/dynamodb]] defaults to eventual reads. The trade-offs are framed by the [[concepts/cap-theorem]]; see [[concepts/eventual-consistency]] for the weak end.`,
  ),
  concept(
    'cap-theorem',
    'CAP Theorem',
    'During a network partition a system must choose between consistency and availability.',
    ['distributed', 'database'],
    `Conjectured by [[entities/eric-brewer]] and later proven. Partitions are not optional, so the real choice is what to give up while one is happening.

CP systems such as [[entities/etcd]] and [[entities/zookeeper]] refuse requests without a [[concepts/quorum]]. AP systems such as [[entities/cassandra]] keep answering. Worked comparison: [[analyses/cp-vs-ap-databases]].`,
  ),
  concept(
    'eventual-consistency',
    'Eventual Consistency',
    'If no new writes arrive, all replicas converge to the same value.',
    ['distributed', 'database'],
    `Convergence needs a rule for conflicting writes: last-writer-wins, or merge using version metadata. The Dynamo paper popularised this, see [[sources/dynamo-paper]].

Replicas exchange state through [[concepts/gossip-protocol]]. Stores like [[entities/dynamodb]] and [[entities/cassandra]] deletes leave a tombstone so a stale replica cannot resurrect old data. Defined formally within [[concepts/consistency-models]].`,
  ),
  concept(
    'write-ahead-log',
    'Write-Ahead Log',
    'Append every change to a durable log before applying it, so a crash can be replayed.',
    ['storage', 'database'],
    `The log is sequential, so it is fast, and replaying it rebuilds the state after a crash. The same log is what a leader ships to followers in [[concepts/replication]].

[[entities/kafka]] is essentially a distributed write-ahead log exposed as a product. [[entities/etcd]] stores its Raft log in a WAL before acknowledging.`,
  ),
  concept(
    'vector-clocks',
    'Vector Clocks',
    'Per-node counters that detect whether two versions are causally ordered or concurrent.',
    ['distributed', 'database'],
    `Each node keeps a counter per participant. Comparing two vectors shows whether one version descends from the other, or whether they conflict and need merging.

This page is deliberately not linked from anywhere else so the integrity report has an orphan to show.`,
  ),
  concept(
    'gossip-protocol',
    'Gossip Protocol',
    'Nodes periodically exchange state with random peers until everyone agrees.',
    ['distributed'],
    `Gossip spreads information in O(log N) rounds with no coordinator, and tolerates node loss. It is used for membership and failure detection, and for anti-entropy repair in [[entities/cassandra]] and [[entities/dynamodb]]. See [[concepts/eventual-consistency]].`,
  ),
  concept(
    'two-phase-commit',
    'Two-Phase Commit',
    'A blocking protocol that makes a transaction across several nodes commit atomically.',
    ['distributed', 'database'],
    `A coordinator asks every participant to prepare, then tells them all to commit or abort. If the coordinator dies after prepare, participants block.

[[entities/spanner]] runs two-phase commit across Paxos groups to avoid that, see [[concepts/paxos]]. Needed for cross-shard writes in [[concepts/sharding]].`,
  ),
  concept(
    'idempotency',
    'Idempotency',
    'An operation that can be applied many times with the same effect as once.',
    ['distributed', 'api'],
    `Retries are only safe when the operation is idempotent. Clients send an idempotency key and the server remembers the result.

Relevant to [[concepts/replication]] and to producers in [[entities/kafka]].`,
  ),

  entity(
    'leslie-lamport',
    'Leslie Lamport',
    'Computer scientist behind Paxos, logical clocks and TLA+.',
    ['person', 'distributed'],
    `Author of "Time, Clocks, and the Ordering of Events in a Distributed System" and of [[concepts/paxos]]. Won the Turing Award in 2013. His clock work underlies [[analyses/consensus-in-practice]].`,
  ),
  entity(
    'diego-ongaro',
    'Diego Ongaro',
    'Co-author of Raft, who wrote it as a PhD project at Stanford.',
    ['person', 'consensus'],
    `Created [[concepts/raft-consensus]] with John Ousterhout. The work is summarised in [[sources/raft-paper]].`,
  ),
  entity(
    'eric-brewer',
    'Eric Brewer',
    'Professor who stated the CAP conjecture.',
    ['person', 'distributed'],
    `Presented the conjecture at PODC 2000. See [[concepts/cap-theorem]]. Later wrote that the "two out of three" framing is misleading.`,
  ),
  entity(
    'etcd',
    'etcd',
    'A strongly consistent key-value store that uses Raft, the data store behind Kubernetes.',
    ['database', 'consensus'],
    `etcd keeps cluster configuration and uses [[concepts/raft-consensus]] for replication. Writes go through a [[concepts/write-ahead-log]]. It is a CP system, see [[concepts/cap-theorem]] and [[analyses/consensus-in-practice]].`,
  ),
  entity(
    'zookeeper',
    'ZooKeeper',
    'A coordination service offering ordered, hierarchical data with watches.',
    ['database', 'consensus'],
    `Apache ZooKeeper runs the Zab protocol, similar to Raft. Applications use it for locks, configuration and [[concepts/leader-election]]. Kafka used it for metadata until [[entities/kafka]] moved to its own Raft-based controller.`,
  ),
  entity(
    'cassandra',
    'Apache Cassandra',
    'A leaderless wide-column store with tunable consistency and tombstoned deletes.',
    ['database', 'storage'],
    `Cassandra partitions with consistent hashing, see [[concepts/sharding]]. Reads and writes pick a consistency level, which is a [[concepts/quorum]] choice. Membership uses [[concepts/gossip-protocol]]. An AP system in [[analyses/cp-vs-ap-databases]].`,
  ),
  entity(
    'kafka',
    'Apache Kafka',
    'A distributed commit log used for event streaming.',
    ['storage', 'streaming'],
    `Topics are partitioned and replicated logs, see [[concepts/write-ahead-log]]. Producers can be made safe to retry via [[concepts/idempotency]]. Mentioned in [[analyses/consensus-in-practice]].`,
  ),
  entity(
    'spanner',
    'Google Spanner',
    'A globally distributed SQL database with external consistency from synchronised clocks.',
    ['database', 'distributed'],
    `Spanner shards data into Paxos-replicated groups and runs [[concepts/two-phase-commit]] across them, see [[concepts/sharding]] and [[concepts/paxos]]. TrueTime bounds clock uncertainty so commits can be ordered, giving the guarantees in [[concepts/consistency-models]].`,
  ),
  entity(
    'dynamodb',
    'Amazon DynamoDB',
    'A managed key-value store descended from the Dynamo design.',
    ['database', 'storage'],
    `Reads are eventually consistent by default and strongly consistent on request, see [[concepts/consistency-models]]. The original design is in [[sources/dynamo-paper]] and uses [[concepts/quorum]] reads and writes. Another AP example in [[analyses/cp-vs-ap-databases]].`,
  ),
  {
    id: 'entities/jepsen',
    title: 'Jepsen',
    summary: '',
    tags: [],
    body: `A test framework that checks real databases for consistency bugs under failures. This page deliberately has no summary and no tags so the integrity report has something to flag. Referenced from [[analyses/consensus-in-practice]].`,
  },

  {
    id: 'sources/raft-paper',
    title: 'In Search of an Understandable Consensus Algorithm',
    summary: 'Summary of the Raft paper by Ongaro and Ousterhout.',
    tags: ['paper', 'consensus'],
    body: `Source: raft-paper.md

The paper argues that consensus should be designed for understandability. It decomposes the problem into leader election, log replication and safety, and reports a user study in which students learned Raft faster than Paxos.

Key pages: [[concepts/raft-consensus]], [[concepts/leader-election]], [[entities/diego-ongaro]].

## My notes

- [12:34](https://youtu.be/${RAFT_TALK_ID}?t=754) The moment the speaker shows why randomised timeouts stop split votes.
- Compare this with the Paxos walkthrough before the reading group.`,
  },
  {
    id: 'sources/dynamo-paper',
    title: 'Dynamo: Amazon\'s Highly Available Key-value Store',
    summary: 'Summary of the 2007 Dynamo paper.',
    tags: ['paper', 'database'],
    body: `Source: dynamo-paper.md

Dynamo trades consistency for availability. It uses consistent hashing, sloppy quorums, hinted handoff and vector clocks to reconcile divergent replicas.

Key pages: [[concepts/eventual-consistency]], [[concepts/quorum]], [[entities/dynamodb]].`,
  },

  {
    id: 'analyses/raft-vs-paxos',
    title: 'Raft vs Paxos',
    summary: 'Side-by-side comparison of the two consensus families.',
    tags: ['consensus', 'comparison'],
    body: `| | Raft | Paxos |
|---|---|---|
| Leader | strong, required | optional in basic Paxos |
| Log | contiguous | may have gaps |
| Teachability | high | low |

Both need a [[concepts/quorum]]. See [[concepts/raft-consensus]] and [[concepts/paxos]].`,
  },
  {
    id: 'analyses/cp-vs-ap-databases',
    title: 'CP vs AP Databases',
    summary: 'Which side of the CAP trade-off popular stores pick.',
    tags: ['database', 'comparison'],
    body: `Consistent under partition: [[entities/etcd]], [[entities/zookeeper]]. Available under partition: [[entities/cassandra]], [[entities/dynamodb]].

Background: [[concepts/cap-theorem]].`,
  },
  {
    id: 'analyses/consensus-in-practice',
    title: 'Consensus in Practice',
    summary: 'Where consensus protocols show up in production systems.',
    tags: ['consensus', 'comparison'],
    body: `Raft runs inside [[entities/etcd]]. Kafka replaces its ZooKeeper dependency with Raft. [[entities/jepsen]] has found bugs in most of them.

Background reading: [[entities/leslie-lamport]], [[entities/kafka]]. Running notes live in [[analyses/weekly-notes-index]].`,
  },
]

/** Pages that only exist to make the Pages list span more than one screen. */
function weeklyNotes(count: number): Seed[] {
  const notes: Seed[] = []
  for (let i = 1; i <= count; i += 1) {
    const n = String(i).padStart(3, '0')
    notes.push({
      id: `analyses/weekly-note-${n}`,
      title: `Weekly Note ${n}`,
      summary: `Reading log entry number ${i}.`,
      tags: ['weekly'],
      body: `Entry ${i} of the reading log. Linked from [[analyses/weekly-notes-index]].`,
    })
  }
  const index: Seed = {
    id: 'analyses/weekly-notes-index',
    title: 'Weekly Notes Index',
    summary: 'Hub page linking every weekly reading-log note.',
    tags: ['weekly'],
    body: `${notes.map((note) => `- [[${note.id}]]`).join('\n')}\n`,
  }
  return [index, ...notes]
}

/** The numbers the QA cases assert. Keep them in sync with the seed above. */
export const FIXTURE = {
  curatedPages: CURATED.length,
  inboxNotes: 2,
  deadLinks: 1,
  deadLinkTarget: 'concepts/chain-replication',
  deadLinkSource: 'concepts/replication',
  orphanPage: 'concepts/vector-clocks',
  rawSources: 3,
  ingestedSources: 2,
  searchTerm: 'tombstone',
  searchHit: 'Apache Cassandra',
  /** What the Revisit page and the nav badge show right after seeding. */
  revisit: {
    due: 5,
    overdue: 4,
    upcoming: 3,
    paused: 1,
    scheduled: 9,
    /** Most overdue first: the card the Revisit page opens on. */
    firstCard: 'In Search of an Understandable Consensus Algorithm',
    videoJump: `https://youtu.be/${RAFT_TALK_ID}?t=754`,
    /** A page that carries no schedule, for the enroll flow. */
    unscheduled: 'entities/spanner',
  },
  scout: { queued: 2, running: 1, done: 1, failed: 1, total: 5 },
}

interface RevisitSeed {
  id: string
  /** Days from today: negative is overdue. */
  offset: number
  interval: number
  count: number
  /** Days before today of the last review. */
  lastAgo?: number
  paused?: boolean
}

/**
 * The spaced-revisit fixture. Pages are existing ones, so adding a schedule
 * never changes a page count the other cases assert.
 */
const REVISIT_PLAN: RevisitSeed[] = [
  // Due, most overdue first (the order the Revisit page serves them in).
  { id: 'sources/raft-paper', offset: -9, interval: 1, count: 0 },
  { id: 'sources/dynamo-paper', offset: -4, interval: 7, count: 2, lastAgo: 11 },
  { id: 'concepts/paxos', offset: -2, interval: 14, count: 3, lastAgo: 16 },
  { id: 'entities/etcd', offset: -1, interval: 1, count: 0 },
  { id: 'concepts/quorum', offset: 0, interval: 3, count: 1, lastAgo: 3 },
  // Upcoming, soonest first.
  { id: 'concepts/replication', offset: 1, interval: 1, count: 1, lastAgo: 0 },
  { id: 'concepts/sharding', offset: 3, interval: 3, count: 2, lastAgo: 0 },
  { id: 'analyses/raft-vs-paxos', offset: 9, interval: 7, count: 4, lastAgo: 0 },
  // Paused (it would be overdue if it were not).
  { id: 'concepts/gossip-protocol', offset: -3, interval: 7, count: 2, lastAgo: 10, paused: true },
]

/** The `source_url` clip header on a raw file is what a Revisit card links back to. */
const RAW_SOURCE_URLS: Record<string, string> = {
  'raft-paper.md': `https://youtu.be/${RAFT_TALK_ID}`,
  'dynamo-paper.md': 'https://example.invalid/dynamo-paper',
}

export interface SeedOptions {
  bulk?: number
}

export async function seedProject(
  projectDir: string,
  options: SeedOptions = {},
): Promise<{ wikiDir: string; pages: number }> {
  const bulk = options.bulk ?? 90
  const wikiDir = path.join(projectDir, 'axiom')
  fs.rmSync(projectDir, { recursive: true, force: true })
  fs.mkdirSync(wikiDir, { recursive: true })

  fs.writeFileSync(
    path.join(wikiDir, 'config.json'),
    JSON.stringify(
      {
        provider: 'ollama',
        model: 'e2e-fixture-model',
        wikiDir,
        rawDir: path.join(wikiDir, 'raw'),
        ollamaBaseUrl: 'http://127.0.0.1:9/v1',
      },
      null,
      2,
    ),
  )

  fs.mkdirSync(path.join(wikiDir, 'raw'), { recursive: true })
  await scaffoldWiki(wikiDir)

  const all = [...CURATED, ...(bulk > 0 ? weeklyNotes(bulk) : [])]
  for (const seed of all) {
    savePage(wikiDir, {
      id: seed.id,
      title: seed.title,
      summary: seed.summary,
      tags: seed.tags,
      body: seed.body,
    })
  }

  // Backdated so a note captured during the run always sorts first in the inbox
  // (the inbox sorts by updatedAt and ties would depend on directory order).
  const calvin = capture(wikiDir, {
    title: 'Read the Calvin paper',
    text: 'Read the Calvin paper on deterministic transactions and compare it with Spanner.',
    tags: ['todo'],
  })
  backdate(wikiDir, calvin.path, '2026-03-01')
  const hlc = capture(wikiDir, {
    title: 'Ask about hybrid logical clocks',
    text: 'Hybrid logical clocks combine physical and logical time. Worth a concept page.',
    source: 'https://example.invalid/hlc',
  })
  backdate(wikiDir, hlc.path, '2026-03-02')

  // Raw sources: two have been compiled (log entry + state), one is waiting.
  const rawDir = path.join(wikiDir, 'raw')
  const clipped = (file: string, body: string) => `---\nsource_url: ${RAW_SOURCE_URLS[file]}\n---\n\n${body}`
  fs.writeFileSync(
    path.join(rawDir, 'raft-paper.md'),
    clipped(
      'raft-paper.md',
      '# In Search of an Understandable Consensus Algorithm\n\nRaft is a consensus algorithm for managing a replicated log.\n',
    ),
  )
  fs.writeFileSync(
    path.join(rawDir, 'dynamo-paper.md'),
    clipped('dynamo-paper.md', "# Dynamo\n\nDynamo is Amazon's highly available key-value store.\n"),
  )
  fs.writeFileSync(path.join(rawDir, 'spanner-notes.txt'), 'Spanner notes that have not been ingested yet.\n')

  const state = loadState(wikiDir)
  recordIngest(state, 'raft-paper.md', path.join(rawDir, 'raft-paper.md'), [
    'wiki/pages/sources/raft-paper.md',
    'wiki/pages/concepts/raft-consensus.md',
    'wiki/pages/concepts/leader-election.md',
  ])
  recordIngest(state, 'dynamo-paper.md', path.join(rawDir, 'dynamo-paper.md'), [
    'wiki/pages/sources/dynamo-paper.md',
    'wiki/pages/concepts/eventual-consistency.md',
  ])
  saveState(wikiDir, state)

  await appendLog(wikiDir, 'raft-paper.md (3 pages)', 'ingest')
  await appendLog(wikiDir, 'dynamo-paper.md (2 pages)', 'ingest')
  await updateIndex(wikiDir)
  await updateMOC(wikiDir)

  // The two compiled source pages cite their raw file, as a real ingest records.
  setSources(wikiDir, 'sources/raft-paper', ['raft-paper.md'])
  setSources(wikiDir, 'sources/dynamo-paper', ['dynamo-paper.md'])
  resetRevisitFixture(wikiDir)
  seedScoutQueue(wikiDir)

  initGit(wikiDir)

  const snapshot = buildWikiSnapshot(wikiDir)
  verifyFixture(wikiDir, snapshot, bulk)
  return { wikiDir, pages: snapshot.pages.length }
}

function setSources(wikiDir: string, id: string, sources: string[]): void {
  const abs = path.join(wikiDir, 'wiki/pages', `${id}.md`)
  const parsed = matter(fs.readFileSync(abs, 'utf-8'))
  fs.writeFileSync(abs, matter.stringify(parsed.content, { ...parsed.data, sources }), 'utf-8')
}

/**
 * Puts every `revisit` schedule back to the fixture state, through the same
 * frontmatter writer the product uses: the planned pages get their schedule and
 * any other page loses one. The runner calls this between write cases so each
 * of them starts from the same queue, whatever ran before it.
 */
export function resetRevisitFixture(wikiDir: string, today: string = localDate()): void {
  const planned = new Map(REVISIT_PLAN.map((entry) => [entry.id, entry]))
  const ids = new Set([...planned.keys(), ...buildWikiSnapshot(wikiDir).revisits.keys()])
  for (const id of ids) {
    const abs = path.join(wikiDir, 'wiki/pages', `${id}.md`)
    if (!fs.existsSync(abs)) continue
    const entry = planned.get(id)
    const state: RevisitState | null = entry
      ? {
          next: addDays(today, entry.offset),
          interval: entry.interval,
          count: entry.count,
          ...(entry.lastAgo === undefined ? {} : { last: addDays(today, -entry.lastAgo) }),
          ...(entry.paused ? { paused: true } : {}),
        }
      : null
    const raw = fs.readFileSync(abs, 'utf-8')
    const next = setRevisitInRaw(raw, state)
    if (next === null) throw new Error(`could not set the revisit schedule on ${id}`)
    if (next !== raw) fs.writeFileSync(abs, next, 'utf-8')
  }
}

/**
 * Scout items in every state, written through the real queue functions. No
 * worker runs in the suite, so nothing moves them afterwards.
 */
function seedScoutQueue(wikiDir: string): void {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const share = (input: Parameters<typeof queueShare>[1]) => {
    const [item] = queueShare(wikiDir, { source: 'share', ...input }).added
    if (!item) throw new Error('seed: a scout item was not queued')
    return item
  }

  const waiting = share({
    url: 'https://example.invalid/articles/queued-reading',
    title: 'Queued reading list',
    tags: ['read-later'],
    note: 'Waiting for the next drain',
  })
  share({ url: 'https://example.invalid/articles/second-in-line', tags: ['todo'] })
  const running = share({
    url: `https://youtu.be/${RAFT_TALK_ID}?t=754`,
    title: 'Raft explained in 40 minutes',
    note: 'Why randomised timeouts avoid split votes',
    capturedAt: at(30),
    anchor: { kind: 'time', seconds: 754, label: 'randomised timeouts' },
    tags: ['consensus'],
  })
  const done = share({
    url: 'https://example.invalid/articles/compiled-already',
    title: 'A page that was compiled',
    note: 'Landed in the wiki',
  })
  const failed = share({
    url: 'https://example.invalid/articles/blocked',
    title: 'A page that blocked the clip',
    note: 'Needs a manual copy',
  })

  appendScoutEvent(wikiDir, {
    type: 'requeue',
    at: at(25),
    id: waiting.id,
    message: 'Waiting for another compile to finish',
  })
  appendScoutEvent(wikiDir, { type: 'start', at: at(20), id: running.id })
  appendScoutEvent(wikiDir, {
    type: 'progress',
    at: at(19),
    id: running.id,
    phase: 'transcribing',
    message: 'Reading captions, chunk 2 of 3',
  })
  appendScoutEvent(wikiDir, { type: 'start', at: at(15), id: done.id })
  appendScoutEvent(wikiDir, {
    type: 'done',
    at: at(14),
    id: done.id,
    result: { pages: ['sources/raft-paper'], filename: 'raft-paper.md', tags: [] },
  })
  appendScoutEvent(wikiDir, { type: 'start', at: at(10), id: failed.id })
  appendScoutEvent(wikiDir, { type: 'failed', at: at(9), id: failed.id, error: 'Could not fetch the page: HTTP 403' })
}

function backdate(wikiDir: string, pagePath: string, date: string): void {
  const abs = path.join(wikiDir, pagePath)
  const parsed = matter(fs.readFileSync(abs, 'utf-8'))
  fs.writeFileSync(abs, matter.stringify(parsed.content, { ...parsed.data, updatedAt: date }), 'utf-8')
}

/**
 * Page history, delete and restore need a git repository. The repo-local
 * identity keeps commits working under an isolated HOME with no global config.
 */
function initGit(wikiDir: string): void {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: nullDevice(), GIT_CONFIG_SYSTEM: nullDevice() }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: wikiDir, env, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Axiom E2E')
  git('config', 'user.email', 'e2e@example.invalid')
  git('config', 'commit.gpgsign', 'false')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'Seed fixture wiki')
}

function nullDevice(): string {
  return process.platform === 'win32' ? 'NUL' : '/dev/null'
}

function verifyFixture(wikiDir: string, snapshot: ReturnType<typeof buildWikiSnapshot>, bulk: number): void {
  const problems: string[] = []
  const expectedPages = FIXTURE.curatedPages + (bulk > 0 ? bulk + 1 : 0) + FIXTURE.inboxNotes
  if (snapshot.pages.length !== expectedPages) {
    problems.push(`expected ${expectedPages} pages, found ${snapshot.pages.length}`)
  }
  const dead = snapshot.graph.deadLinks
  if (dead.length !== FIXTURE.deadLinks || dead[0]?.to !== FIXTURE.deadLinkTarget) {
    problems.push(`expected exactly the dead link to ${FIXTURE.deadLinkTarget}, found ${JSON.stringify(dead)}`)
  }
  const orphans = snapshot.graph.orphans.filter((id) => !id.startsWith('inbox/')).sort()
  if (orphans.length !== 1 || orphans[0] !== FIXTURE.orphanPage) {
    problems.push(`expected only ${FIXTURE.orphanPage} as a non-inbox orphan, found ${JSON.stringify(orphans)}`)
  }

  const today = localDate()
  const plan = planRevisit(wikiDir, today, { snapshot })
  const { dueCount, overdueCount } = countRevisitDue(snapshot, today)
  const want = FIXTURE.revisit
  const got = {
    due: dueCount,
    overdue: overdueCount,
    upcoming: plan.upcomingCount,
    paused: plan.pausedCount,
    scheduled: plan.scheduled,
  }
  for (const key of Object.keys(got) as Array<keyof typeof got>) {
    if (got[key] !== want[key]) problems.push(`expected ${want[key]} revisit ${key}, found ${got[key]}`)
  }
  if (plan.due[0]?.title !== want.firstCard) {
    problems.push(`expected the first revisit card to be “${want.firstCard}”, found “${plan.due[0]?.title}”`)
  }
  if (snapshot.revisits.has(want.unscheduled)) problems.push(`${want.unscheduled} must stay unscheduled`)

  const scout = scoutSummary(wikiDir)
  const scoutGot = { queued: scout.pending, running: scout.running, done: scout.done, failed: scout.failed, total: scout.total }
  for (const key of Object.keys(scoutGot) as Array<keyof typeof scoutGot>) {
    if (scoutGot[key] !== FIXTURE.scout[key]) {
      problems.push(`expected ${FIXTURE.scout[key]} scout ${key}, found ${scoutGot[key]}`)
    }
  }

  if (problems.length > 0) throw new Error(`seed fixture drifted: ${problems.join('; ')}`)
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (isMain) {
  const dir = process.argv[2]
  if (!dir) {
    process.stderr.write('usage: tsx scripts/e2e/seed.ts <project-dir> [--bulk N]\n')
    process.exit(2)
  }
  const bulkFlag = process.argv.indexOf('--bulk')
  const bulk = bulkFlag > -1 ? Number(process.argv[bulkFlag + 1]) : undefined
  const { wikiDir, pages } = await seedProject(path.resolve(dir), { bulk })
  process.stdout.write(`seeded ${pages} pages in ${wikiDir}\n`)
}
