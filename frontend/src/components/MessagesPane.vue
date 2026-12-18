<script setup>
// The messages pane: toolbar (title, count, detection-mix bar, filter chips,
// clear), a horizontally-scrolling grid table with a sticky header + column
// filter row, infinite-scroll rows, and a loaded-count footer. It is the primary
// writer of the filters store and the driver of the shared messages store.
//
// The List column is left out while a list is in scope and the From column
// while a sender is (or in anonymous mode): the scope heading names them. The
// table's minimum width shrinks by exactly the hidden columns' widths and by
// nothing else, so the visible columns never get narrower than they need. The
// Subject filter cell also holds the thread picker, which suggests the threads
// of the current list / sender scope (the scope store's) as you type.
import { ref, computed, watch, onMounted } from 'vue'

import { get, apiUrl, postForm } from '../api'
import { rateTint, rateTextColor } from '../lib/colors'
import { fmtDate, fmtInt } from '../lib/format'
import {
  LABEL_SHORT,
  LABEL_COLORS,
  OBSERVABLE_10,
  PRED_ORDER,
  TIMELINE_BUCKETS,
  foldToPrediction,
} from '../lib/labels'
import { useFiltersStore } from '../stores/filters'
import { useUiStore } from '../stores/ui'
import { useMessagesStore } from '../stores/messages'
import { useCapabilitiesStore } from '../stores/capabilities'
import { useScopeStore } from '../stores/scope'
import ExportModal from './ExportModal.vue'
import MixBar from './MixBar.vue'
import TimelineRug from './TimelineRug.vue'
import WindowScores from './WindowScores.vue'

const emit = defineEmits(['open'])

const filters = useFiltersStore()
const ui = useUiStore()
const messages = useMessagesStore()
const capabilities = useCapabilitiesStore()
const scope = useScopeStore()

// --- reference data (lists / persons) ---
const lists = ref([]) // [{name, message_count}] — only lists with messages
const persons = ref([]) // [{id, canonical_name, message_count, addresses:[{email}]}]
const personsById = computed(() => {
  const map = {}
  for (const p of persons.value) {
    map[p.id] = { name: p.canonical_name, emails: (p.addresses || []).map((a) => a.email) }
  }
  return map
})

async function loadRefData() {
  try {
    const [l, p] = await Promise.all([get('/lists'), get('/persons')])
    lists.value = (l?.lists || []).filter((x) => x.message_count > 0)
    persons.value = p?.persons || []
  } catch {
    // Reference data is best-effort; controls still function without counts.
  }
}

// --- From combobox: type-ahead over /api/senders?q=… The store holds more
// senders than a preloaded <select> can carry, so each keystroke is a
// server-side substring search (over name or any email), scoped to the list
// filter, alphabetical, capped at one page of results.
const FROM_PER_PAGE = 50
const fromInput = ref('')
const fromDdOpen = ref(false)
const fromLoading = ref(false)
const fromResults = ref([]) // [{value: 'p:<person_id>'|'a:<email>', label, count}]
const fromTotal = ref(0) // server-side match count, before the page cap
let fromToken = 0
let fromTimer = null

async function searchSenders() {
  const token = ++fromToken
  fromLoading.value = true
  try {
    const data = await get('/senders', {
      q: fromInput.value.trim() || undefined,
      list: filters.list || undefined,
      sort: 'name',
      order: 'asc',
      per_page: FROM_PER_PAGE,
    })
    if (token !== fromToken) return
    const batch = data?.senders || []
    fromResults.value = batch
      .filter((s) => s.message_count > 0)
      .map((s) => ({
        value: s.type === 'person' ? 'p:' + s.person_id : 'a:' + (s.emails?.[0] || ''),
        label: s.name,
        count: `${fmtInt(s.message_count)} msgs`,
      }))
    fromTotal.value = data?.total ?? batch.length
  } catch {
    if (token === fromToken) {
      fromResults.value = []
      fromTotal.value = 0
    }
  } finally {
    if (token === fromToken) fromLoading.value = false
  }
}

// The closed input shows the active sender; while open it is the search box.
const fromDisplay = computed(() => {
  if (filters.person) return personsById.value[filters.person]?.name || filters.person
  return filters.address
})
const fromInputVal = computed(() => (fromDdOpen.value ? fromInput.value : fromDisplay.value))

// "(anyone)" clears the sender filter, like the list combobox's "(all lists)".
const fromOptions = computed(() => {
  const opts = fromResults.value.slice()
  if (!fromInput.value.trim()) {
    opts.unshift({ value: '', label: '(anyone)', count: null, all: true })
  }
  return opts
})
// Matches the page cap hid; narrowing the search brings them into view.
const fromHidden = computed(() => Math.max(0, fromTotal.value - fromResults.value.length))

function openFromDd() {
  fromDdOpen.value = true
  fromInput.value = fromDisplay.value
  searchSenders()
}
function onFromInput(e) {
  fromInput.value = e.target.value
  fromDdOpen.value = true
  clearTimeout(fromTimer)
  fromTimer = setTimeout(searchSenders, 250)
}
function blurFromDd() {
  setTimeout(() => {
    fromDdOpen.value = false
  }, 120)
}
function pickFrom(opt) {
  if (opt.all) filters.patch({ person: '', address: '' })
  else if (opt.value.startsWith('p:')) filters.setFilter('person', opt.value.slice(2))
  else filters.setFilter('address', opt.value.slice(2))
  fromDdOpen.value = false
}

// --- detection-mix (filtered summary) ---
const mixCounts = ref({})
// Messages gated under the reliability floor: the bar's trailing grey segment,
// and part of the total every share is computed over.
const mixTooShort = ref(0)
// Caption with each label's share of the total, e.g. "Human (62%) · …", plus a
// "Too short" entry when any message was gated. Percentages match the MixBar
// segment tooltips (share of the same total, rounded).
const mixCaption = computed(() => {
  const folded = foldToPrediction(mixCounts.value)
  const scored = PRED_ORDER.reduce((sum, l) => sum + (Number(folded[l]) || 0), 0)
  const total = scored + mixTooShort.value
  const part = (word, n) => (total ? `${word} (${Math.round((n / total) * 100)}%)` : word)
  const parts = PRED_ORDER.map((l) => part(LABEL_SHORT[l], Number(folded[l]) || 0))
  if (mixTooShort.value > 0) parts.push(part('Too short', mixTooShort.value))
  return parts.join(' · ')
})
// While no filter beyond the scope (list, sender) is set, the table's set is
// exactly the scope, whose summary and timeline the scope store has already
// fetched: they are reused rather than requested twice.
const NON_SCOPE_KEYS = [
  'date_from',
  'date_to',
  'label',
  'min_likelihood',
  'max_likelihood',
  'q',
  'has_score',
  'cpm_min',
  'cpm_max',
  'thread',
]
const sameAsScope = computed(() => NON_SCOPE_KEYS.every((k) => filters[k] === '' || filters[k] == null))
watch(
  () => [sameAsScope.value, scope.summary],
  () => {
    if (!sameAsScope.value) return
    mixCounts.value = scope.summary?.label_distribution || {}
    mixTooShort.value = scope.summary?.too_short || 0
  },
  { immediate: true },
)

let mixToken = 0
async function loadMix() {
  if (sameAsScope.value) return
  const token = ++mixToken
  try {
    const data = await get('/summary', filters.asParams)
    if (token === mixToken) {
      mixCounts.value = data?.label_distribution || {}
      mixTooShort.value = data?.too_short || 0
    }
  } catch {
    if (token === mixToken) {
      mixCounts.value = {}
      mixTooShort.value = 0
    }
  }
}

// --- filtered timeline (the toolbar rug beside the mix bar) ---
// GET /api/messages/timeline returns the filtered set's dated messages as slim
// [id, t, bucket] points, so the rug always shows exactly the set the table
// pages through.
const ownTimeline = ref([])
const timelinePoints = computed(() => (sameAsScope.value ? scope.timeline.points : ownTimeline.value))
let timelineToken = 0
async function loadTimeline() {
  if (sameAsScope.value) return
  const token = ++timelineToken
  try {
    const data = await get('/messages/timeline', filters.asParams)
    if (token === timelineToken) {
      ownTimeline.value = (data?.points || []).map(([id, t, bucket]) => ({
        id,
        t: t * 1000,
        bucket: TIMELINE_BUCKETS[bucket] || 'unscored',
      }))
    }
  } catch {
    if (token === timelineToken) ownTimeline.value = []
  }
}

// A binned column of the toolbar rug was clicked: narrow the current filters
// to the bin's date span.
function applyTimelineRange(range) {
  filters.patch({ date_from: range.from, date_to: range.to })
}

// --- watch all non-page filter/sort keys → refresh rows + mix ---
const filterKey = computed(() =>
  JSON.stringify([
    filters.list,
    filters.address,
    filters.person,
    filters.date_from,
    filters.date_to,
    filters.label,
    filters.min_likelihood,
    filters.max_likelihood,
    filters.q,
    filters.has_score,
    filters.cpm_min,
    filters.cpm_max,
    filters.thread,
    filters.sort,
    filters.order,
  ]),
)

watch(filterKey, () => {
  messages.refresh()
  loadMix()
  loadTimeline()
})

onMounted(() => {
  loadRefData()
  messages.refresh()
  loadMix()
  loadTimeline()
})

// --- active-filter border helper ---
const ACTIVE = '#2f6feb'
const IDLE = '#dfe3e8'
const b = (v) => (v !== '' && v != null ? ACTIVE : IDLE)

// The Humanizer pill's fill: the one Observable 10 colour the label vocabulary
// does not use (the same purple as the detail drawer's humanized swatch).
const HUMANIZED_COLOR = OBSERVABLE_10.purple

// --- grid columns ---
// Date · List · From · Subject · Analysis (prediction + Humanizer pills) ·
// AI Score (per-window scores) · Chars · Chars/min (the reply-timing rate).
// The filter row stacks its controls two deep, so Date needs room for only one
// date input and List gains the rest. List is hidden while a list is in scope,
// From while a sender is or in anonymous mode.
const LIST_W = 156
const FROM_W = 170
// The full table's minimum width; a hidden column gives back its own width.
const FULL_MIN_W = 1250
const showList = computed(() => !filters.list)
const showFrom = computed(() => !ui.anonymous && !filters.person && !filters.address)
const gridCols = computed(() =>
  [
    '120px',
    showList.value ? `${LIST_W}px` : null,
    showFrom.value ? `${FROM_W}px` : null,
    'minmax(200px, 1fr)',
    '160px',
    '220px',
    '64px',
    '92px',
  ]
    .filter(Boolean)
    .join(' '),
)
const minTableW = computed(
  () => FULL_MIN_W - (showList.value ? 0 : LIST_W) - (showFrom.value ? 0 : FROM_W),
)
const cellPad = computed(() => (ui.density === 'comfortable' ? '6px 10px' : '2px 10px'))

// --- sorting ---
const dateInd = computed(() =>
  filters.sort === 'date' ? (filters.order === 'asc' ? ' ▲' : ' ▼') : '',
)
const scoreInd = computed(() =>
  filters.sort === 'fraction_ai' ? (filters.order === 'asc' ? ' ▲' : ' ▼') : '',
)
const cpmInd = computed(() =>
  filters.sort === 'timing_cpm' ? (filters.order === 'asc' ? ' ▲' : ' ▼') : '',
)
function sortBy(col) {
  // NB: the real API's sort column for the score is 'fraction_ai' (not
  // 'likelihood' as the handoff prose says) — SORT_COLUMNS in store.py.
  const order = filters.sort === col && filters.order === 'desc' ? 'asc' : 'desc'
  filters.patch({ sort: col, order })
}

// --- list combobox ---
const listInput = ref('')
const listDdOpen = ref(false)
const listInputVal = computed(() => (listDdOpen.value ? listInput.value : filters.list))
const listOptions = computed(() => {
  const q = listInput.value.trim().toLowerCase()
  const opts = lists.value
    .filter((l) => !q || l.name.toLowerCase().includes(q))
    .map((l) => ({ name: l.name, count: `${fmtInt(l.message_count)} msgs` }))
  if (!q) opts.unshift({ name: '(all lists)', count: null, all: true })
  return opts
})
const listNoMatch = computed(
  () => !lists.value.some((l) => !listInput.value.trim() || l.name.toLowerCase().includes(listInput.value.trim().toLowerCase())),
)
function openListDd() {
  listDdOpen.value = true
  listInput.value = filters.list
}
function blurListDd() {
  setTimeout(() => {
    listDdOpen.value = false
  }, 120)
}
function pickList(opt) {
  filters.setFilter('list', opt.all ? '' : opt.name)
  listDdOpen.value = false
  listInput.value = opt.all ? '' : opt.name
}

// --- address / subject controls ---
function setAddress(e) {
  filters.setFilter('address', e.target.value.trim())
}
// debounce the subject search so we do not refetch on every keystroke.
const qLocal = ref(filters.q)
watch(
  () => filters.q,
  (v) => {
    if (v !== qLocal.value) qLocal.value = v
  },
)
let qTimer = null
function setQ(e) {
  qLocal.value = e.target.value
  clearTimeout(qTimer)
  const val = e.target.value
  qTimer = setTimeout(() => filters.setFilter('q', val), 250)
}

// --- thread picker ---
// Suggests the threads of the current scope (the scope store's, newest first)
// whose subject contains the typed text; picking one sets the `thread` filter.
// The closed input shows the selected thread's subject. With nothing in scope
// there are no threads to suggest.
const threadInput = ref('')
const threadDdOpen = ref(false)
const threadInputVal = computed(() => (threadDdOpen.value ? threadInput.value : scope.threadName))
const THREAD_SUGGESTIONS = 40
const threadOptions = computed(() => {
  const q = threadInput.value.trim().toLowerCase()
  const hits = scope.threads.filter((t) => !q || t.subject.toLowerCase().includes(q))
  return {
    shown: hits.slice(0, THREAD_SUGGESTIONS).map((t) => ({
      id: t.id,
      subject: t.subject,
      note: `${fmtInt(t.count)} msgs${scope.kind === 'sender' ? ` · ${t.list}` : ''}`,
    })),
    more: Math.max(0, hits.length - THREAD_SUGGESTIONS),
  }
})
function openThreadDd() {
  threadDdOpen.value = true
  threadInput.value = ''
}
function blurThreadDd() {
  setTimeout(() => {
    threadDdOpen.value = false
  }, 120)
}
function pickThread(opt) {
  filters.setFilter('thread', opt ? String(opt.id) : '')
  threadDdOpen.value = false
}

// --- chips ---
const chips = computed(() => {
  // The scope (list, sender, thread) is named, with its own ×, by the scope
  // heading, so the toolbar lists only the other filters.
  const defs = [
    ['label', 'label'],
    ['q', 'q'],
    ['min_likelihood', 'min'],
    ['max_likelihood', 'max'],
    ['date_from', 'from'],
    ['date_to', 'to'],
    ['has_score', 'scored'],
    ['cpm_min', 'cpm min'],
    ['cpm_max', 'cpm max'],
  ]
  const out = []
  for (const [key, name] of defs) {
    const raw = filters[key]
    if (raw === '' || raw == null) continue
    let val = raw
    if (key === 'has_score') val = raw === 'true' ? 'yes' : 'no'
    out.push({ key, label: `${name}=${val}` })
  }
  return out
})
function clearChip(key) {
  filters.setFilter(key, '')
}
function clearAll() {
  filters.patch({
    list: '',
    address: '',
    person: '',
    date_from: '',
    date_to: '',
    label: '',
    min_likelihood: '',
    max_likelihood: '',
    q: '',
    has_score: '',
    cpm_min: '',
    cpm_max: '',
    thread: '',
  })
}

// --- export / import ---
// Export and import carry whole messages and their pipeline state, not the
// filtered view: the export button opens a dialog for picking a format, one or
// more lists and an optional range of message dates (pre-ticked with the current
// list filter, and no other filter is applied); import ingests an uploaded JSON Lines
// dump, zstd-compressed (as exports now are), gzipped (as older ones are) or
// plain. The dialog's stats format is the exception: it writes scores and
// message metadata as CSV and is not re-importable. Both surface their outcome
// in a transient toolbar status that auto-clears.
const exportOpen = ref(false)
const exporting = ref(false)
const importing = ref(false)
const fileInput = ref(null)
const statusMsg = ref('')
const statusIsError = ref(false)
let statusTimer = null
function showStatus(msg, isError) {
  statusMsg.value = msg
  statusIsError.value = isError
  clearTimeout(statusTimer)
  statusTimer = setTimeout(() => {
    statusMsg.value = ''
  }, 8000)
}

// The dialog opens with the current list filter ticked, so the common case —
// export what I am looking at — is one click plus confirm.
const exportPreset = computed(() => (filters.list ? [filters.list] : []))

// Pull the server-provided filename out of a Content-Disposition header,
// preferring the RFC 5987 filename*=UTF-8'' form over the plain quoted one.
function filenameFromDisposition(cd) {
  if (!cd) return ''
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)
  if (star) {
    try {
      return decodeURIComponent(star[1])
    } catch {
      return star[1]
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(cd)
  return plain ? plain[1] : ''
}

// `lists` empty means every list, which is what the endpoint reads an absent
// `list` param as; buildQuery repeats the key for each name it is given.
//
// The two formats differ only in their endpoint: the stats export takes the
// same selection and answers with a zip of CSV files.
async function doExport({ format, lists: names, date_from, date_to }) {
  if (exporting.value) return
  const stats = format === 'stats'
  exporting.value = true
  try {
    const path = stats ? '/export/stats' : '/export'
    const params = { list: names, date_from, date_to }
    const res = await fetch(apiUrl(path, params), {
      headers: { Accept: stats ? 'application/zip' : 'application/zstd' },
    })
    if (!res.ok) {
      let msg = `Export failed (${res.status})`
      try {
        const j = await res.json()
        if (j && j.error) msg = j.error
      } catch {
        // keep the status-code fallback
      }
      throw new Error(msg)
    }
    const blob = await res.blob()
    const fname =
      filenameFromDisposition(res.headers.get('Content-Disposition')) ||
      (stats ? 'mlac-stats.zip' : 'mailing-list-export.jsonl.zst')
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fname
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  } catch (err) {
    showStatus(err instanceof Error ? err.message : String(err), true)
  } finally {
    exporting.value = false
    // Closed either way: the outcome of a failed export is a toolbar status,
    // which the dialog would otherwise cover.
    exportOpen.value = false
  }
}

function pickImport() {
  if (importing.value) return
  fileInput.value?.click()
}

async function onImportFile(e) {
  const file = e.target.files && e.target.files[0]
  e.target.value = '' // allow re-selecting the same file later
  if (!file) return
  importing.value = true
  try {
    const fd = new FormData()
    fd.append('file', file, file.name) // informational only: the server sniffs the content
    const data = await postForm('/import', fd)
    const parts = [
      `imported ${fmtInt(data.messages_inserted || 0)}`,
      `skipped ${fmtInt(data.messages_skipped || 0)}`,
    ]
    const updated = (data.extractions_updated || 0) + (data.scores_updated || 0)
    if (updated) parts.push(`updated ${fmtInt(updated)}`)
    if (data.body_mismatches) parts.push(`mismatches ${fmtInt(data.body_mismatches)}`)
    showStatus(parts.join(' · '), false)
    // Bring the pane in sync with the freshly imported data.
    loadRefData()
    messages.refresh()
    loadMix()
    loadTimeline()
    scope.loadRef()
    scope.refresh()
  } catch (err) {
    showStatus(err instanceof Error ? err.message : String(err), true)
  } finally {
    importing.value = false
  }
}

// --- rows ---
// Reply-timing tooltips: the Chars/min cell shows the rate itself, so the
// tooltip names the band it falls in. The thresholds live in store.py
// (TIMING_*_CPM).
const TIMING_TITLES = {
  implausible:
    'Implausible: new text implies ≥ 250 chars/minute since the parent message — too fast to have been composed in the window',
  suspicious: 'Suspicious: new text implies ≥ 100 chars/minute since the parent message',
  normal: 'Normal: new text implies < 100 chars/minute since the parent message',
}
const rows = computed(() =>
  messages.items.map((m) => {
    const person = m.person
    const emails = person ? personsById.value[person.id]?.emails : null
    const fromName = ui.anonymous
      ? ''
      : person
        ? person.name
        : m.from?.display_name || m.from?.address || ''
    const fromTitle = ui.anonymous
      ? ''
      : person
        ? (emails && emails.length ? emails.join(', ') : m.from?.address || '')
        : m.from?.address || ''
    const ext = m.extraction
    const sc = m.score
    const scored = sc != null && sc.fraction_ai != null
    // Analysis pill: the prediction_short bucket (the stored label holds the
    // same value verbatim), coloured like the score badges.
    const predShort = scored ? sc.prediction_short || sc.label : ''
    const windows = scored ? sc.windows || [] : []
    // Chars/min: the rate behind the timing band, as whole chars/minute. It is
    // absent exactly where the band is (non-replies, missing parent or dates,
    // no extraction), and from 100 up the cell is tinted by the rate.
    const cpm = m.timing_cpm == null ? null : Math.round(m.timing_cpm)
    return {
      id: m.id,
      dateStr: fmtDate(m.date),
      list: m.list,
      fromName,
      fromTitle,
      subject: m.subject,
      scored,
      predShort,
      pillColor: scored ? LABEL_COLORS[predShort] || LABEL_COLORS.unscored : '',
      // Detector v4 flags AI output passed through a humanizer tool per
      // window; any flagged window earns the row a Humanizer pill.
      humanized: windows.some((w) => w.is_humanized),
      // Under the 50-word reliability floor: gated before Pangram, so the
      // Analysis column says so rather than leaving the row blank.
      tooShort: ext != null && ext.status === 'too_short',
      // Pangram's per-window scores, in document order. Pangram emits no
      // document-level score, so the column lists one entry per window.
      windows,
      timingTitle: TIMING_TITLES[m.timing] || '',
      cpmText: cpm == null ? '—' : fmtInt(cpm),
      cpmBg: rateTint(cpm),
      cpmColor: rateTextColor(cpm),
      chars: ext && ext.char_count ? fmtInt(ext.char_count) : '—',
      person,
      address: m.from?.address || '',
    }
  }),
)

function openRow(id) {
  emit('open', id)
}
function filterList(name) {
  filters.setFilter('list', name)
}
function filterFrom(row) {
  if (row.person) filters.setFilter('person', String(row.person.id))
  else filters.setFilter('address', row.address)
}

// --- infinite scroll ---
function onScroll(e) {
  const el = e.target
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) {
    messages.loadMore()
  }
}

// --- empty ---
const isEmpty = computed(() => !messages.loading && messages.total === 0)
</script>

<template>
  <div class="card">
    <!-- toolbar -->
    <div class="pane-header messages-toolbar">
      <span class="pane-title">Messages</span>
      <span class="messages-count">{{ fmtInt(messages.total) }} shown</span>
      <TimelineRug
        v-if="timelinePoints.length"
        class="toolbar-rug"
        :points="timelinePoints"
        :height="14"
        @open="openRow"
        @range="applyTimelineRange"
      />
      <MixBar
        :counts="mixCounts"
        :too-short="mixTooShort"
        :height="10"
        width="200px"
        :clickable="true"
        @select="(l) => filters.setFilter('label', l)"
      />
      <span class="mix-caption">{{ mixCaption }}</span>
      <span
        v-for="c in chips"
        :key="c.key"
        class="filter-chip"
      >
        {{ c.label }}
        <button class="filter-chip-x" title="Remove filter" @click="clearChip(c.key)">×</button>
      </span>
      <span style="flex: 1;"></span>
      <button
        class="clear-filters-btn"
        :disabled="!filters.hasActiveFilters"
        :style="{ opacity: filters.hasActiveFilters ? 1 : 0.4 }"
        @click="clearAll"
      >
        clear filters
      </button>
      <span
        v-if="statusMsg"
        class="io-status"
        :class="{ 'io-status-error': statusIsError }"
        >{{ statusMsg }}</span
      >
      <button
        v-if="capabilities.canExport"
        class="io-btn"
        :disabled="exporting"
        title="Export lists (whole messages, optionally within a date range)…"
        @click="exportOpen = true"
      >
        {{ exporting ? 'exporting…' : 'export' }}
      </button>
      <button
        class="io-btn"
        :disabled="importing"
        title="Import a list export (.jsonl.zst / .jsonl / older .gz)…"
        @click="pickImport"
      >
        {{ importing ? 'importing…' : 'import' }}
      </button>
      <input
        ref="fileInput"
        type="file"
        accept=".jsonl,.zst,.jsonl.zst,.gz,.jsonl.gz,application/zstd,application/gzip"
        style="display: none;"
        @change="onImportFile"
      />
      <ExportModal
        :open="exportOpen"
        :lists="lists"
        :preset="exportPreset"
        :busy="exporting"
        :allow-full="capabilities.allowExport"
        :allow-stats="capabilities.allowStatsExport"
        @close="exportOpen = false"
        @export="doExport"
      />
    </div>

    <!-- scroll region -->
    <div class="messages-scroll" @scroll="onScroll">
      <div :style="{ minWidth: minTableW + 'px' }">
        <div class="messages-sticky">
          <!-- header row -->
          <div class="messages-grid messages-head" :style="{ gridTemplateColumns: gridCols }">
            <div class="col-head sortable" @click="sortBy('date')">Date{{ dateInd }}</div>
            <div v-if="showList" class="col-head">List</div>
            <div v-if="showFrom" class="col-head">From</div>
            <div class="col-head">Subject</div>
            <div class="col-head">Analysis</div>
            <div class="col-head sortable" @click="sortBy('fraction_ai')">
              AI Score (Confidence){{ scoreInd }}
            </div>
            <div class="col-head" style="text-align: right;">Chars</div>
            <div
              class="col-head sortable"
              style="text-align: right;"
              @click="sortBy('timing_cpm')"
            >
              Chars/min{{ cpmInd }}
            </div>
          </div>
          <!-- column filter row -->
          <div
            class="messages-grid messages-filter-row"
            :style="{ gridTemplateColumns: gridCols }"
          >
            <div class="fcell">
              <input
                type="date"
                :value="filters.date_from"
                title="From date"
                :style="{ border: `1px solid ${b(filters.date_from)}` }"
                class="fctl fctl-date"
                @change="(e) => filters.setFilter('date_from', e.target.value)"
              />
              <input
                type="date"
                :value="filters.date_to"
                title="To date"
                :style="{ border: `1px solid ${b(filters.date_to)}` }"
                class="fctl fctl-date"
                @change="(e) => filters.setFilter('date_to', e.target.value)"
              />
            </div>
            <div v-if="showList" class="fcell" style="position: relative;">
              <input
                type="text"
                placeholder="any list…"
                :value="listInputVal"
                class="fctl fctl-mono"
                style="width: 100%;"
                :style="{ border: `1px solid ${b(filters.list)}` }"
                @input="(e) => { listInput = e.target.value; listDdOpen = true }"
                @focus="openListDd"
                @blur="blurListDd"
              />
              <div v-if="listDdOpen" class="list-dropdown">
                <div
                  v-for="o in listOptions"
                  :key="o.name"
                  class="list-dropdown-item"
                  @mousedown="pickList(o)"
                >
                  <span style="font-weight: 600; color: #1f52bf;">{{ o.name }}</span>
                  <span v-if="o.count" style="color: #8a929b;">{{ o.count }}</span>
                </div>
                <div v-if="listNoMatch" class="list-dropdown-empty">no matching lists</div>
              </div>
            </div>
            <div v-if="showFrom" class="fcell" style="position: relative;">
              <template v-if="showFrom">
                <input
                  type="text"
                  placeholder="anyone…"
                  :value="fromInputVal"
                  title="Sender (type to search)"
                  class="fctl"
                  style="width: 100%;"
                  :style="{ border: `1px solid ${b(filters.person || filters.address)}` }"
                  @input="onFromInput"
                  @focus="openFromDd"
                  @blur="blurFromDd"
                />
                <div v-if="fromDdOpen" class="list-dropdown from-dropdown">
                  <div
                    v-for="o in fromOptions"
                    :key="o.value"
                    class="list-dropdown-item"
                    @mousedown="pickFrom(o)"
                  >
                    <span class="from-option-name">{{ o.label }}</span>
                    <span v-if="o.count" style="color: #8a929b;">{{ o.count }}</span>
                  </div>
                  <div v-if="fromLoading" class="list-dropdown-empty">searching…</div>
                  <div v-else-if="!fromResults.length" class="list-dropdown-empty">
                    no matching senders
                  </div>
                  <div v-else-if="fromHidden > 0" class="list-dropdown-empty">
                    {{ fmtInt(fromHidden) }} more — keep typing to narrow
                  </div>
                </div>
                <input
                  type="text"
                  placeholder="exact email"
                  :value="filters.address"
                  class="fctl fctl-mono"
                  style="width: 100%;"
                  :style="{ border: `1px solid ${b(filters.address)}` }"
                  @change="setAddress"
                />
              </template>
            </div>
            <div class="fcell" style="position: relative;">
              <input
                type="search"
                placeholder="subject / text…"
                :value="qLocal"
                class="fctl"
                style="width: 100%;"
                :style="{ border: `1px solid ${b(filters.q)}` }"
                @input="setQ"
              />
              <input
                type="text"
                placeholder="thread…"
                :value="threadInputVal"
                title="Thread (type to search the threads in scope)"
                class="fctl"
                style="width: 100%;"
                :style="{ border: `1px solid ${b(filters.thread)}` }"
                @input="(e) => { threadInput = e.target.value; threadDdOpen = true }"
                @focus="openThreadDd"
                @blur="blurThreadDd"
              />
              <div v-if="threadDdOpen" class="list-dropdown thread-dropdown">
                <div v-if="filters.thread" class="list-dropdown-item" @mousedown="pickThread(null)">
                  <span style="font-weight: 600; color: #1f52bf;">(any thread)</span>
                </div>
                <div
                  v-for="o in threadOptions.shown"
                  :key="o.id"
                  class="list-dropdown-item"
                  @mousedown="pickThread(o)"
                >
                  <span class="from-option-name">{{ o.subject }}</span>
                  <span style="color: #8a929b; flex: none;">{{ o.note }}</span>
                </div>
                <div v-if="scope.kind === 'all'" class="list-dropdown-empty">
                  choose a list or a sender to search its threads
                </div>
                <div v-else-if="scope.threadsLoading" class="list-dropdown-empty">loading threads…</div>
                <div v-else-if="!threadOptions.shown.length" class="list-dropdown-empty">
                  no matching threads
                </div>
                <div v-else-if="threadOptions.more" class="list-dropdown-empty">
                  {{ fmtInt(threadOptions.more) }} more — keep typing to narrow
                </div>
              </div>
            </div>
            <div class="fcell">
              <select
                :value="filters.label"
                title="Analysis"
                class="fctl"
                style="width: 100%;"
                :style="{ border: `1px solid ${b(filters.label)}` }"
                @change="(e) => filters.setFilter('label', e.target.value)"
              >
                <option value="">any</option>
                <option value="Human">Human</option>
                <option value="Mixed">Mixed</option>
                <option value="AI">AI</option>
              </select>
            </div>
            <!-- Scored / unscored: it lived under Extraction, which is gone. -->
            <div class="fcell">
              <select
                :value="filters.has_score"
                title="Scoring status"
                class="fctl"
                style="width: 100%;"
                :style="{ border: `1px solid ${b(filters.has_score)}` }"
                @change="(e) => filters.setFilter('has_score', e.target.value)"
              >
                <option value="">any</option>
                <option value="true">scored</option>
                <option value="false">unscored</option>
              </select>
            </div>
            <div class="fcell"></div>
            <!-- Chars/min: an inclusive range on the reply-timing rate. Either
                 bound alone drops every message with no rate. -->
            <div class="fcell">
              <input
                type="number"
                min="0"
                step="1"
                placeholder="min"
                :value="filters.cpm_min"
                title="Minimum chars/min"
                class="fctl fctl-num"
                :style="{ border: `1px solid ${b(filters.cpm_min)}` }"
                @change="(e) => filters.setFilter('cpm_min', e.target.value)"
              />
              <input
                type="number"
                min="0"
                step="1"
                placeholder="max"
                :value="filters.cpm_max"
                title="Maximum chars/min"
                class="fctl fctl-num"
                :style="{ border: `1px solid ${b(filters.cpm_max)}` }"
                @change="(e) => filters.setFilter('cpm_max', e.target.value)"
              />
            </div>
          </div>
        </div>

        <!-- rows -->
        <div>
          <div
            v-for="m in rows"
            :key="m.id"
            class="messages-grid messages-row"
            :style="{ gridTemplateColumns: gridCols }"
            @click="openRow(m.id)"
          >
            <div class="cell cell-mono cell-muted" :style="{ padding: cellPad, whiteSpace: 'nowrap' }">
              {{ m.dateStr }}
            </div>
            <div v-if="showList" class="cell cell-ellipsis" :style="{ padding: cellPad }">
              <a href="#" class="cell-link cell-link-mono" title="Filter to this list" @click.prevent.stop="filterList(m.list)">{{ m.list }}</a>
            </div>
            <div v-if="showFrom" class="cell cell-ellipsis" :style="{ padding: cellPad }">
              <a
                href="#"
                class="cell-link"
                :title="m.fromTitle"
                @click.prevent.stop="filterFrom(m)"
                >{{ m.fromName }}</a
              >
            </div>
            <div class="cell cell-ellipsis" :style="{ padding: cellPad }">{{ m.subject }}</div>
            <!-- The prediction pill, a Humanizer pill to its right when any
                 window is flagged; "Too short to test" replaces the pill row
                 on gated rows. -->
            <div class="cell analysis-cell" :style="{ padding: cellPad }">
              <span v-if="m.scored || !m.tooShort" class="analysis-pills">
                <span v-if="m.scored" class="pred-pill" :style="{ background: m.pillColor }">{{
                  m.predShort
                }}</span>
                <span v-else class="cell-dash">—</span>
                <span
                  v-if="m.humanized"
                  class="pred-pill"
                  :style="{ background: HUMANIZED_COLOR }"
                  title="At least one window reads as AI output passed through a humanizer tool"
                  >Humanizer</span
                >
              </span>
              <span
                v-if="m.tooShort"
                class="too-short-text"
                title="Under the 50-word reliability floor — not sent to Pangram"
                >Too short to test</span
              >
            </div>
            <div class="cell" :style="{ padding: cellPad, minWidth: 0 }">
              <WindowScores :windows="m.windows" />
            </div>
            <div
              class="cell cell-mono cell-muted"
              :style="{ padding: cellPad, textAlign: 'right' }"
            >
              {{ m.chars }}
            </div>
            <!-- Chars/min: the reply-timing rate, in the Chars column's face,
                 with a purple tint per hundred from 100 chars/min up. -->
            <div
              class="cell cell-mono cell-muted cell-rate"
              :style="{ padding: cellPad, background: m.cpmBg, color: m.cpmColor }"
              :title="m.timingTitle"
            >
              {{ m.cpmText }}
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-if="isEmpty" class="messages-empty">No messages match the current filters.</div>
  </div>
</template>

<style scoped>
.messages-toolbar {
  gap: 12px;
  flex-wrap: wrap;
}
.messages-count {
  font-size: 11.5px;
  color: #626a72;
  font-family: var(--mono);
}
/* The filtered set's timeline, left of the detection-mix bar and as wide. */
.toolbar-rug {
  width: 200px;
  flex: none;
}
.mix-caption {
  font-size: 10px;
  color: #8a929b;
  font-family: var(--mono);
}
.filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: #eaf1fe;
  color: #1f52bf;
  border: 1px solid #c9dbfa;
  border-radius: 3px;
  padding: 0 2px 0 6px;
  font-size: 10.5px;
  font-weight: 600;
  font-family: var(--mono);
}
.filter-chip-x {
  border: none;
  background: none;
  color: #1f52bf;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  padding: 0 3px;
}
.clear-filters-btn {
  font-size: 11px;
  font-weight: 600;
  border: none;
  background: none;
  color: #2f6feb;
  cursor: pointer;
  padding: 0;
}
/* export / import: same lightweight text-button look as clear-filters, kept in
   the toolbar's compact rhythm. */
.io-btn {
  font-size: 11px;
  font-weight: 600;
  border: none;
  background: none;
  color: #2f6feb;
  cursor: pointer;
  padding: 0;
}
.io-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.io-status {
  font-size: 10px;
  color: #626a72;
  font-family: var(--mono);
}
.io-status-error {
  color: #b23636;
}
.messages-scroll {
  overflow: auto;
  flex: 1;
  min-height: 0;
}
.messages-sticky {
  position: sticky;
  top: 0;
  z-index: 5;
  background: #ffffff;
}
.messages-grid {
  display: grid;
  align-items: center;
}
.messages-head {
  border-bottom: 1px solid #eef0f3;
  align-items: end;
}
.col-head {
  padding: 5px 10px 2px;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: #626a72;
  white-space: nowrap;
}
.col-head.sortable {
  cursor: pointer;
  user-select: none;
}
.col-head.sortable:hover {
  color: #1c2024;
}
/* Two rows deep: each cell stacks its controls, so the Date and From columns
   hold two full-width controls instead of two half-width ones side by side. */
.messages-filter-row {
  border-bottom: 1px solid #e2e5e9;
  background: #fafbfc;
  align-items: stretch;
}
.fcell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 3px 10px 5px;
  min-width: 0;
}
.fctl {
  font-size: 11px;
  height: 21px;
  padding: 0 5px;
  border-radius: 3px;
  background: #ffffff;
  color: #1c2024;
  box-sizing: border-box;
}
.fctl-date {
  font-size: 10px;
  padding: 0 3px;
  width: 100%;
  min-width: 0;
  color: #626a72;
}
.fctl-mono {
  font-family: var(--mono);
}
.fctl-num {
  font-size: 10.5px;
  padding: 0 3px;
  width: 100%;
  min-width: 0;
  text-align: right;
  /* The stepper arrows would eat most of a 92px column; the inputs stay
     type="number" for the numeric keypad and the browser's own validation. */
  -moz-appearance: textfield;
  appearance: textfield;
}
.fctl-num::-webkit-outer-spin-button,
.fctl-num::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
select.fctl {
  padding: 0 2px;
}
.list-dropdown {
  position: absolute;
  left: 10px;
  right: 10px;
  top: 27px;
  z-index: 40;
  background: #ffffff;
  border: 1px solid #e2e5e9;
  border-radius: 4px;
  box-shadow: 0 8px 24px rgba(15, 18, 22, 0.16);
  max-height: 220px;
  overflow-y: auto;
}
.list-dropdown-item {
  padding: 4px 8px;
  font-size: 11px;
  font-family: var(--mono);
  cursor: pointer;
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.list-dropdown-item:hover {
  background: #f4f7fb;
}
.list-dropdown-empty {
  padding: 4px 8px;
  font-size: 10.5px;
  color: #8a929b;
}
/* The From column is narrower than sender names + counts, so its dropdown
   escapes the column width instead of stretching between the cell paddings. */
.from-dropdown {
  right: auto;
  width: 300px;
}
/* Thread subjects run long: the picker escapes the Subject column too. */
.thread-dropdown {
  top: 53px;
  right: auto;
  width: 440px;
  max-height: 260px;
}
.from-option-name {
  font-weight: 600;
  color: #1f52bf;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.messages-row {
  border-bottom: 1px solid #f2f4f6;
  cursor: pointer;
  font-size: 11.5px;
}
.messages-row:hover {
  background: #f4f7fb;
}
.cell {
  min-width: 0;
}
.cell-mono {
  font-family: var(--mono);
  font-size: 11px;
}
.cell-muted {
  color: #626a72;
}
.cell-ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cell-link {
  font-weight: 500;
  color: var(--text-name);
}
.cell-link:hover {
  color: var(--accent);
}
.cell-link-mono {
  font-family: var(--mono);
}
/* Analysis column: the pill row on top, the too-short status underneath. */
.analysis-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 2px;
  min-width: 0;
}
.analysis-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
/* The prediction_short bucket as a pill (Human / Mixed / AI), and the purple
   Humanizer pill beside it when any window is flagged. */
.pred-pill {
  flex: none;
  padding: 0 7px;
  border-radius: 3px;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 16px;
  color: #ffffff;
}
/* Gated as too short to score: set in the monospace face, unlike the
   proportional headline, so it reads as a status rather than a verdict. */
.too-short-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--mono);
  font-size: 10.5px;
  color: #8a929b;
}
.cell-dash {
  color: #b3b9c0;
}
/* Chars/min: right-aligned like Chars, but stretched to the row height so its
   tint reads as a band across the whole row rather than only behind the text. */
.cell-rate {
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: flex-end;
}
.messages-empty {
  padding: 28px;
  text-align: center;
  color: #8a929b;
}
</style>
