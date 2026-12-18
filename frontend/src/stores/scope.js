// The dashboard's current scope and the data every scope-aware panel shares.
//
// The scope is the part of the filters that says *what* is being looked at: a
// list, a sender (person or address), both, and optionally one reply thread
// inside them. The scope heading, the thread panel, the chip strip and the
// messages table's thread picker all read from here, so each request is made
// once per scope change:
//
//   summary   GET /api/summary?list&person|address&thread  (the heading's stats)
//   timeline  GET /api/messages/timeline?list&person|address (the scope's rug)
//   threads   GET /api/threads?list&person|address           (the thread panel)
//
// Reference data (GET /api/lists, GET /api/persons) names the scope in the
// heading — a list's sync stamp, a person's name and addresses. `start()` binds
// the watchers; Dashboard calls it once on mount.
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { get } from '../api'
import { TIMELINE_BUCKETS } from '../lib/labels'
import { useFiltersStore } from './filters'

function toPoints(raw) {
  return (raw || []).map(([id, t, bucket]) => ({
    id,
    t: t * 1000,
    bucket: TIMELINE_BUCKETS[bucket] || 'unscored',
  }))
}

// One thread from GET /api/threads, with its points in epoch ms.
function toThread(raw) {
  return {
    id: raw.id,
    list: raw.list,
    subject: raw.subject || '(no subject)',
    count: raw.count,
    people: raw.people,
    first: raw.first != null ? raw.first * 1000 : null,
    last: raw.last != null ? raw.last * 1000 : null,
    labelCounts: raw.label_counts || {},
    tooShort: raw.too_short || 0,
    mine: raw.mine,
    points: (raw.points || []).map(([id, t, bucket, mine, parent, cpm]) => ({
      id,
      t: t * 1000,
      bucket: TIMELINE_BUCKETS[bucket] || 'unscored',
      mine: !!mine,
      parent,
      cpm,
    })),
  }
}

export const useScopeStore = defineStore('scope', () => {
  const filters = useFiltersStore()

  // --- the scope itself -------------------------------------------------------
  const hasList = computed(() => !!filters.list)
  const hasSender = computed(() => !!(filters.person || filters.address))
  // 'all' | 'list' | 'sender' | 'listSender'
  const kind = computed(() => {
    if (hasList.value && hasSender.value) return 'listSender'
    if (hasList.value) return 'list'
    if (hasSender.value) return 'sender'
    return 'all'
  })
  const baseParams = computed(() => ({
    list: filters.list || undefined,
    person: filters.person || undefined,
    address: filters.address || undefined,
  }))
  const baseKey = computed(() => JSON.stringify(baseParams.value))

  // --- reference data -----------------------------------------------------------
  const lists = ref([])
  const persons = ref([])
  async function loadRef() {
    try {
      const [l, p] = await Promise.all([get('/lists'), get('/persons')])
      lists.value = l?.lists || []
      persons.value = p?.persons || []
    } catch {
      // The heading falls back to the raw filter values.
    }
  }

  const listMeta = computed(() => lists.value.find((l) => l.name === filters.list) || null)

  // The person a person filter names, or the person a linked address belongs to.
  const senderPerson = computed(() => {
    if (filters.person) {
      return persons.value.find((p) => String(p.id) === String(filters.person)) || null
    }
    if (filters.address) {
      const email = filters.address.trim().toLowerCase()
      return (
        persons.value.find((p) => (p.addresses || []).some((a) => a.email === email)) || null
      )
    }
    return null
  })

  // {name, emails, initials} for the heading's sender part.
  const sender = computed(() => {
    if (!hasSender.value) return null
    let name = ''
    let emails = []
    const p = senderPerson.value
    if (filters.person) {
      name = p ? p.canonical_name : `person ${filters.person}`
      emails = p ? (p.addresses || []).map((a) => a.email) : []
    } else {
      const email = filters.address.trim().toLowerCase()
      const own = (summary.value?.by_address || []).find((a) => a.email === email)
      name = p?.canonical_name || own?.display_name || email
      emails = [email]
    }
    // An address-named sender takes its initials from the local part alone.
    const base = name.includes('@') ? name.split('@')[0] : name
    const words = base.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean)
    const initials = (words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] || '?').slice(0, 2))
      .toUpperCase()
    return { name, emails, initials }
  })

  // --- summary (the heading's stats) -----------------------------------------------
  const summary = ref(null)
  let summaryToken = 0
  async function loadSummary() {
    const token = ++summaryToken
    try {
      const data = await get('/summary', { ...baseParams.value, thread: filters.thread || undefined })
      if (token === summaryToken) summary.value = data
    } catch {
      if (token === summaryToken) summary.value = null
    }
  }

  // --- timeline (the scope's rug) -----------------------------------------------
  const timeline = ref({ points: [], start: null, end: null, undated: 0 })
  const timelineLoading = ref(false)
  let timelineToken = 0
  async function loadTimeline() {
    const token = ++timelineToken
    timelineLoading.value = true
    try {
      const data = await get('/messages/timeline', baseParams.value)
      if (token !== timelineToken) return
      timeline.value = {
        points: toPoints(data?.points),
        start: data?.start != null ? data.start * 1000 : null,
        end: data?.end != null ? data.end * 1000 : null,
        undated: data?.undated || 0,
      }
    } catch {
      if (token === timelineToken) timeline.value = { points: [], start: null, end: null, undated: 0 }
    } finally {
      if (token === timelineToken) timelineLoading.value = false
    }
  }

  // --- threads (the thread panel) ------------------------------------------------
  const threads = ref([])
  const threadsStart = ref(null)
  const threadsEnd = ref(null)
  const threadsLoading = ref(false)
  const threadsError = ref('')
  let threadsToken = 0
  async function loadThreads() {
    const token = ++threadsToken
    if (kind.value === 'all') {
      threads.value = []
      threadsStart.value = null
      threadsEnd.value = null
      threadsLoading.value = false
      return
    }
    threadsLoading.value = true
    threadsError.value = ''
    try {
      const data = await get('/threads', baseParams.value)
      if (token !== threadsToken) return
      threads.value = (data?.threads || []).map(toThread)
      threadsStart.value = data?.start != null ? data.start * 1000 : null
      threadsEnd.value = data?.end != null ? data.end * 1000 : null
    } catch (err) {
      if (token !== threadsToken) return
      threads.value = []
      threadsError.value = err instanceof Error ? err.message : String(err)
    } finally {
      if (token === threadsToken) threadsLoading.value = false
    }
  }

  // The time axis the rug and every thread row share: the scope's own extent,
  // widened to the threads' (others' messages in a sender's threads can fall
  // outside the sender's own first and last message).
  const domain = computed(() => {
    const starts = [timeline.value.start, threadsStart.value].filter((v) => v != null)
    const ends = [timeline.value.end, threadsEnd.value].filter((v) => v != null)
    if (!starts.length || !ends.length) return { start: null, end: null }
    return { start: Math.min(...starts), end: Math.max(...ends) }
  })

  // The selected thread, named for the heading and the thread picker. A thread
  // outside the loaded scope (a pasted URL) is named from its root message.
  const threadName = ref('')
  let threadToken = 0
  async function resolveThreadName() {
    const token = ++threadToken
    const id = filters.thread
    if (!id) {
      threadName.value = ''
      return
    }
    const hit = threads.value.find((t) => String(t.id) === String(id))
    if (hit) {
      threadName.value = hit.subject
      return
    }
    try {
      const msg = await get(`/messages/${id}`)
      if (token === threadToken) threadName.value = msg?.subject || `thread ${id}`
    } catch {
      if (token === threadToken) threadName.value = `thread ${id}`
    }
  }

  function refresh() {
    loadSummary()
    loadTimeline()
    loadThreads().then(resolveThreadName)
  }

  let started = false
  function start() {
    if (started) return
    started = true
    loadRef()
    refresh()
    watch(baseKey, refresh)
    watch(
      () => filters.thread,
      () => {
        loadSummary()
        resolveThreadName()
      },
    )
  }

  return {
    kind,
    hasList,
    hasSender,
    baseParams,
    lists,
    persons,
    listMeta,
    sender,
    summary,
    timeline,
    timelineLoading,
    threads,
    threadsLoading,
    threadsError,
    domain,
    threadName,
    loadRef,
    refresh,
    start,
  }
})
