<script setup>
// The "Lists" pane: every list with its history rug and mix bar
// (GET /api/lists, GET /api/lists/timelines), searchable, sortable, and with a
// Show-all switch. Shown in the lower band of the nothing-selected screen and
// in the scope heading's "+ list" picker. Clicking a row puts that list in
// scope; the per-list figures, timeline and threads then live in the scope
// heading and the thread panel.
//
// The header carries the Timelines link, "Add list" (a name and count, then
// the staged fetch → extract → check run) and "Rebuild index"
// (POST /api/lists/regenerate). Each row's "Add" button opens the fetch
// popover for that list. Both runs go through ListFetch, which owns the
// popover and the RunProcessModal.
import { ref, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { get, postJson } from '../api'
import { fmtDate, fmtInt } from '../lib/format'
import { TIMELINE_BUCKETS, aiCount } from '../lib/labels'
import { useFiltersStore } from '../stores/filters'
import ListFetch from './ListFetch.vue'
import MixBar from './MixBar.vue'
import TimelineRug from './TimelineRug.vue'

const filters = useFiltersStore()
const route = useRoute()
const router = useRouter()
const fetcher = ref(null)

// --- data -------------------------------------------------------------------
const lists = ref([]) // [{name, message_count, label_counts, last_synced_at, earliest_message_at, ...}]

async function loadLists() {
  try {
    const data = await get('/lists')
    lists.value = data?.lists || []
  } catch {
    lists.value = []
  }
  loadIndexTimelines()
}

// --- per-list history rugs (index rows) ---------------------------------------
// GET /api/lists/timelines without a list returns every list's dated messages
// as slim [id, t, bucket] points plus the corpus-wide dated extent — the shared
// x-domain, so every rug in the index places a given month at the same
// position. One fetch decorates all rows; refreshed with loadLists so the rugs
// track the same runs the counts do.
const indexRugs = ref({}) // list name -> [{id, t, bucket}]
const indexRugStart = ref(null) // shared domain, epoch ms (null → per-rug extent)
const indexRugEnd = ref(null)
let indexRugToken = 0
async function loadIndexTimelines() {
  const token = ++indexRugToken
  try {
    const data = await get('/lists/timelines')
    if (token !== indexRugToken) return
    indexRugStart.value = data?.start != null ? data.start * 1000 : null
    indexRugEnd.value = data?.end != null ? data.end * 1000 : null
    const byName = {}
    for (const entry of data?.lists || []) {
      byName[entry.list] = (entry.points || []).map(([id, t, bucket]) => ({
        id,
        t: t * 1000,
        bucket: TIMELINE_BUCKETS[bucket] || 'unscored',
      }))
    }
    indexRugs.value = byName
  } catch {
    // The rugs decorate rows the index already shows; a failed fetch just
    // leaves the bars alone.
  }
}

// A binned column of an index row's rug was clicked: filter the messages pane
// to that list and the bin's date span.
function applyIndexRugRange(list, range) {
  filters.patch({ list, date_from: range.from, date_to: range.to })
}

function openRugMessage(id) {
  router.push({ path: `/messages/${id}`, query: route.query })
}

// The Timelines screen: one adaptive rug per list with messages, stacked.
function openTimelines() {
  router.push({ path: '/timelines', query: route.query })
}

onMounted(loadLists)

// --- small helpers ----------------------------------------------------------
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// Compact "MMM DD HH:mm" stamp for last_synced_at (ISO), in UTC like every
// other date on the dashboard, or "never".
function fmtSynced(iso) {
  if (!iso) return 'never'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  const mm = MONTHS[d.getUTCMonth()]
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `${mm} ${dd} ${hh}:${mi}`
}

// --- pull / regenerate status ---------------------------------------------
const pullMsg = ref('')
const regenerating = ref(false)
const regenMsg = ref('')
const statusMsg = computed(() =>
  regenerating.value ? 'enumerating server folders…' : pullMsg.value || regenMsg.value,
)

// --- index mode -------------------------------------------------------------
// Two-state visibility toggle over the already-loaded lists array (client-side,
// not persisted). "Show active" keeps only tracked, recently-active lists;
// "Show all" shows every enumerated folder. Default: active.
const showActive = ref(true)
const ACTIVE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000

// A list is "active" when it is tracked (message_count > 0) AND either has no
// server-activity timestamp yet (first check not run → stay visible) or its
// newest server message is within the last 90 days.
function isActiveList(l) {
  if (!(Number(l.message_count) > 0)) return false
  const lm = l.last_message_at
  if (lm == null) return true
  const t = new Date(lm).getTime()
  if (Number.isNaN(t)) return true // unparseable → keep visible rather than hide data
  return t >= Date.now() - ACTIVE_WINDOW_MS
}

// Search over the index, as the Senders pane searches senders: a
// case-insensitive substring over the list name or its server folder (the
// folder being to a list what an address is to a sender). The whole index is
// already loaded, so this filters in place and needs no debounce or refetch.
const listQuery = ref('')
function matchesQuery(l) {
  const needle = listQuery.value.trim().toLowerCase()
  if (!needle) return true
  return (
    String(l.name || '').toLowerCase().includes(needle) ||
    String(l.folder || '').toLowerCase().includes(needle)
  )
}

const visibleLists = computed(() =>
  showActive.value ? lists.value.filter(isActiveList) : lists.value,
)
const filteredLists = computed(() => visibleLists.value.filter(matchesQuery))
const totalListCount = computed(() => lists.value.length)
// Filtering hid everything, but the API did return rows → show a friendly hint
// instead of a bare, rowless index. The two causes need different hints: a
// search that matched nothing is not the same as a list index with nothing
// active in it.
const showActiveEmpty = computed(
  () => showActive.value && lists.value.length > 0 && visibleLists.value.length === 0,
)
const showSearchEmpty = computed(
  () =>
    !showActiveEmpty.value &&
    !!listQuery.value.trim() &&
    visibleLists.value.length > 0 &&
    filteredLists.value.length === 0,
)

// Index ordering. Three sortable captions — List (name), Msgs (message count,
// the default, descending) and Aggregate analysis (AI share). Clicking a new
// caption applies its natural first order (names ascending, counts and shares
// descending); clicking the active one flips the order.
const indexSort = ref('count') // 'count' | 'name' | 'ai'
const indexOrder = ref('desc')
function sortIndex(col, firstOrder) {
  if (indexSort.value === col) {
    indexOrder.value = indexOrder.value === 'asc' ? 'desc' : 'asc'
  } else {
    indexSort.value = col
    indexOrder.value = firstOrder
  }
}
const indexInd = (col) =>
  indexSort.value === col ? (indexOrder.value === 'asc' ? ' ▲' : ' ▼') : ''
const nameInd = computed(() => indexInd('name'))
const countInd = computed(() => indexInd('count'))
const aiInd = computed(() => indexInd('ai'))

const listRows = computed(() => {
  // Stable base: message count descending (the default order), so ties under
  // any other sort keep it.
  const sorted = [...filteredLists.value].sort(
    (a, b) => (b.message_count || 0) - (a.message_count || 0),
  )
  const dir = indexOrder.value === 'asc' ? 1 : -1
  if (indexSort.value === 'name') {
    sorted.sort((a, b) => dir * String(a.name || '').localeCompare(String(b.name || '')))
  } else if (indexSort.value === 'ai') {
    // Equal AI + Mixed counts — including the many lists sharing a 0 — fall
    // back to message count descending. The tie-break is part of the comparator
    // rather than left to the base order, so it points the same way whichever
    // direction the count itself is sorted in.
    sorted.sort((a, b) => {
      const countDiff = aiCount(a.label_counts) - aiCount(b.label_counts)
      if (countDiff !== 0) return dir * countDiff
      return (b.message_count || 0) - (a.message_count || 0)
    })
  } else if (indexOrder.value === 'asc') {
    sorted.reverse()
  }
  return sorted.map((l) => ({
    name: l.name,
    count: fmtInt(l.message_count || 0),
    counts: l.label_counts || {},
    // The history rug's points, once the shared timelines fetch has landed.
    history: indexRugs.value[l.name] || null,
    // Gated under the reliability floor: the mix bar's trailing grey segment.
    tooShort: l.too_short_count || 0,
    // Oldest stored message date for the list (the message's own date), or an
    // em-dash when the list has no dated messages.
    earliest: l.earliest_message_at ? fmtDate(l.earliest_message_at) : '—',
    synced: fmtSynced(l.last_synced_at),
  }))
})

const pullFormOpen = ref(false)
const pullName = ref('')
const pullCount = ref(50)
function openPullForm() {
  pullFormOpen.value = true
  pullMsg.value = ''
  regenMsg.value = ''
}
function cancelPull() {
  pullFormOpen.value = false
}
function submitPull() {
  const name = pullName.value.trim()
  if (!name) {
    pullMsg.value = 'enter a list name'
    return
  }
  let count = parseInt(pullCount.value, 10)
  if (!Number.isFinite(count)) count = 50
  count = Math.min(1000, Math.max(1, count))
  // Close the form and clear the name input, then drive the staged run in the
  // modal (fetch → extract → check).
  pullFormOpen.value = false
  pullName.value = ''
  fetcher.value?.runNew(name, count)
}
// Summarise the POST /api/lists/regenerate response. Appends the per-list
// server-activity check counts when the backend reports them.
function regenSummary(c) {
  let msg =
    `${fmtInt(c.total)} lists · +${fmtInt(c.added)} added · ` +
    `+${fmtInt(c.restored)} restored · −${fmtInt(c.deleted)} removed`
  if (c.activity_checked) msg += ` · activity checked ${fmtInt(c.activity_checked)}`
  if (c.activity_failed > 0) msg += ` · activity failed ${fmtInt(c.activity_failed)}`
  return msg
}
async function regenerate() {
  if (regenerating.value) return
  regenerating.value = true
  regenMsg.value = ''
  pullMsg.value = ''
  try {
    const c = await postJson('/lists/regenerate', {})
    regenMsg.value = regenSummary(c)
    await loadLists()
  } catch (err) {
    regenMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    regenerating.value = false
  }
}
</script>

<template>
  <div class="card">
    <div class="pane-header">
      <span class="pane-title">Lists</span>
      <span class="pane-subtitle">{{ fmtInt(filteredLists.length) }}</span>
      <label class="show-all" :title="`Show all (${fmtInt(totalListCount)})`">
        <input
          type="checkbox"
          class="show-all-input"
          role="switch"
          :checked="!showActive"
          :aria-checked="!showActive"
          @change="(e) => (showActive = !e.target.checked)"
        />
        <span class="switch" aria-hidden="true"><span class="switch-knob"></span></span>
        <span class="show-all-text">Show All</span>
      </label>
      <input v-model="listQuery" type="search" placeholder="search lists…" class="lists-search" />
      <span class="header-actions">
        <button class="io-btn" title="One timeline per list, stacked" @click="openTimelines">
          Timelines
        </button>
        <button v-if="!pullFormOpen" class="io-btn" @click="openPullForm">Add list</button>
        <button class="io-btn" :disabled="regenerating" @click="regenerate">Rebuild index</button>
      </span>
    </div>
    <div class="pane-body ctx-body">
      <div v-if="pullFormOpen" class="pull-form">
        <div class="pull-form-row">
          <input
            type="text"
            placeholder="list name"
            :value="pullName"
            class="pull-name mono"
            @input="(e) => (pullName = e.target.value)"
          />
          <input
            type="number"
            min="1"
            max="1000"
            :value="pullCount"
            class="pull-count"
            @input="(e) => (pullCount = e.target.value)"
          />
          <button class="btn-primary btn-go" :disabled="fetcher?.running" @click="submitPull">
            Run process ($)
          </button>
          <button class="btn-cancel" @click="cancelPull">✕</button>
        </div>
        <div class="pull-note">Scoring sends extracted text to the paid Pangram API.</div>
      </div>
      <div v-if="statusMsg" class="status-mono status-mono-dark status-line">
        {{ statusMsg }}
      </div>
      <div class="index-caption">
        <span class="sortable" title="Sort by list name" @click="sortIndex('name', 'asc')"
          >List{{ nameInd }}</span
        >
        <span
          class="sortable"
          style="text-align: right;"
          title="Sort by message count"
          @click="sortIndex('count', 'desc')"
          >Msgs{{ countInd }}</span
        >
        <span class="sortable" title="Sort by AI + Mixed count" @click="sortIndex('ai', 'desc')"
          >Aggregate analysis{{ aiInd }}</span
        >
        <span style="text-align: right;">Earliest</span>
        <span style="text-align: right;" title="Last synced (UTC)">Synced</span>
        <span></span>
      </div>
      <div v-if="showActiveEmpty" class="index-empty">
        No active lists — add a list, or switch to Show all.
      </div>
      <div v-else-if="showSearchEmpty" class="index-empty">
        No lists match “{{ listQuery.trim() }}”.
      </div>
      <div
        v-for="l in listRows"
        :key="l.name"
        class="index-row hover-row"
        @click="filters.setFilter('list', l.name)"
      >
        <span class="index-name mono" :title="l.name">{{ l.name }}</span>
        <span class="index-count mono">{{ l.count }}</span>
        <span class="agg-cell">
          <TimelineRug
            v-if="l.history && l.history.length"
            :points="l.history"
            :start="indexRugStart"
            :end="indexRugEnd"
            :height="12"
            @open="openRugMessage"
            @range="(rg) => applyIndexRugRange(l.name, rg)"
          />
          <MixBar :counts="l.counts" :too-short="l.tooShort" :height="9" />
        </span>
        <span class="index-earliest mono">{{ l.earliest }}</span>
        <span class="index-synced mono">{{ l.synced }}</span>
        <button
          type="button"
          class="io-btn row-add-btn"
          @click.stop="fetcher?.toggle(l.name, $event)"
        >
          Add
        </button>
      </div>
    </div>

    <ListFetch ref="fetcher" @finished="loadLists" />
  </div>
</template>

<style scoped>
.ctx-body {
  padding: 0 12px 6px;
}
.mono {
  font-family: var(--mono);
}
.hover-row:hover {
  background: var(--hover-row);
}
.status-mono {
  font-size: 10.5px;
  color: var(--text-muted);
  font-family: var(--mono);
}
.status-mono-dark {
  color: var(--text-secondary);
}
.btn-primary {
  font-size: 11px;
  font-weight: 700;
  padding: 3px 9px;
  border: none;
  border-radius: 3px;
  background: var(--accent);
  color: #ffffff;
  cursor: pointer;
}
/* --- index mode --- */
/* Columns: name · msgs · mix · earliest · synced · Add. The name and Earliest
   columns share the space left by the fixed ones in a 2:1 ratio, so the name
   gets two thirds of the width it had before Earliest existed. `minmax(64px, 2fr)`
   lets the name shrink below its own min-content width (it ellipsises instead of
   forcing the row wider) but never collapse to nothing in a narrow pane, while
   Earliest keeps a floor wide enough for a full 'YYYY-MM-DD HH:mm' stamp in the
   mono face. */
.index-caption {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--surface);
  display: grid;
  grid-template-columns: minmax(64px, 2fr) 44px 150px minmax(104px, 1fr) 88px 34px;
  gap: 6px;
  border-bottom: 1px solid var(--border);
  padding: 2px 0;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}
.index-caption .sortable {
  cursor: pointer;
}
.index-caption .sortable:hover {
  color: var(--accent);
}
.index-row {
  display: grid;
  grid-template-columns: minmax(64px, 2fr) 44px 150px minmax(104px, 1fr) 88px 34px;
  gap: 6px;
  align-items: center;
  border-bottom: 1px solid var(--border-row);
  cursor: pointer;
  padding: 3px 0;
  font-size: 11.5px;
  position: relative; /* anchors the per-row add-and-check popover */
}
.index-name {
  font-weight: 500;
  color: var(--text-name);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.index-row:hover .index-name {
  color: var(--accent);
}
.index-count {
  text-align: right;
  color: var(--text-secondary);
}
.index-earliest {
  text-align: right;
  color: var(--text-muted);
  font-size: 10.5px;
  white-space: nowrap;
}
.index-synced {
  text-align: right;
  color: var(--text-muted);
  font-size: 10.5px;
  white-space: nowrap;
}
.index-empty {
  padding: 10px 2px;
  font-size: 11.5px;
  color: var(--text-muted);
}

/* The list's history rug above its mix bar (the Aggregate analysis cell). The
   rug appears once the shared timelines fetch has landed. */
.agg-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

/* Index search box, matching the Senders pane's. */
.lists-search {
  font-size: 11px;
  height: 21px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  width: 150px;
  box-sizing: border-box;
  margin-left: auto;
}

/* --- "Show All" toggle switch --- */
.show-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  cursor: pointer;
  user-select: none;
}
.show-all-text {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
}
/* Native checkbox drives state/focus but is visually replaced by the switch. */
.show-all-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  margin: 0;
}
.switch {
  position: relative;
  display: inline-block;
  width: 26px;
  height: 14px;
  border-radius: 7px;
  background: var(--border);
  transition: background 0.12s ease;
  flex: none;
}
.switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 1px rgba(0, 0, 0, 0.25);
  transition: transform 0.12s ease;
}
.show-all-input:checked + .switch {
  background: var(--accent);
}
.show-all-input:checked + .switch .switch-knob {
  transform: translateX(12px);
}
.show-all-input:focus-visible + .switch {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

/* --- lightweight text buttons (matches MessagesPane .io-btn) --- */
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
.row-add-btn {
  justify-self: end;
}
/* --- header actions + pull form --- */
.header-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.status-line {
  margin: 4px 0 6px;
}
.pull-form {
  margin: 6px 0 8px;
  background: var(--tile);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 7px 9px;
}
.pull-form-row {
  display: flex;
  gap: 5px;
  align-items: center;
}
.pull-name {
  font-size: 11px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  flex: 1;
  min-width: 0;
}
.pull-count {
  font-size: 11px;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  width: 54px;
}
.btn-go {
  height: 24px;
  padding: 0 9px;
}
.btn-cancel {
  font-size: 11px;
  height: 24px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--surface);
  cursor: pointer;
}
.pull-note {
  font-size: 10px;
  color: var(--text-muted);
  margin-top: 4px;
}
</style>
