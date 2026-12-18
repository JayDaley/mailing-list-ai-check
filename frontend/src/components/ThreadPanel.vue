<script setup>
// The timeline and thread panel, shown whenever a list and/or a sender is in
// scope. One scrolling grid, two halves on one time axis:
//
//   - left (55%): the scope's timeline rug in the sticky header — every message
//     of the list, the sender, or the list-and-sender combination — under a
//     month axis; dragging across it sets the date window (date_from/date_to).
//     Below it, one compact row per thread with that thread's messages as dots
//     on the same axis, each reply joined to its parent by a line (tinted by
//     the reply's chars/minute rate where that is flagged, as the messages
//     table's Chars/min column is). With a sender in scope only that sender's
//     threads are listed, and the sender's own messages are the filled dots.
//   - right (45%): the thread list, row-aligned with the dots — subject, list
//     (sender-only scope), start date, messages, people, detection mix — with
//     a search box and sortable column captions. Rows are ordered by start
//     date, oldest first, by default; one-message threads are hidden until
//     the "1-message" box is ticked.
//
// Clicking a row puts the thread in scope (the `thread` filter, which narrows
// the messages table); clicking the selected row again takes it out. Clicking
// a dot opens that message. While a date window is set, only threads with a
// message inside it are listed. The scroll height is the user's (the drag
// handle under the panel, persisted as ui.threadPanelH); with few threads the
// panel shrinks to fit. Rows render in pages as the list scrolls.
import { computed, nextTick, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { rateTint } from '../lib/colors'
import { fmtDate, fmtInt } from '../lib/format'
import { BUCKET_PHRASES, aiCount, bucketColor } from '../lib/labels'
import { useFiltersStore } from '../stores/filters'
import { useScopeStore } from '../stores/scope'
import { useUiStore } from '../stores/ui'
import MixBar from './MixBar.vue'
import MonthAxis from './MonthAxis.vue'
import TimelineRug from './TimelineRug.vue'

const filters = useFiltersStore()
const scope = useScopeStore()
const ui = useUiStore()
const route = useRoute()
const router = useRouter()

const showListCol = computed(() => scope.kind === 'sender')
const senderFirst = computed(() => (scope.sender?.name || 'the sender').split(/\s+/)[0])

// --- captions ---------------------------------------------------------------
const timelineCaption = computed(() => {
  const n = fmtInt(scope.timeline.points.length)
  const undated = scope.timeline.undated ? ` · ${fmtInt(scope.timeline.undated)} undated not shown` : ''
  if (scope.kind === 'list') return `all ${n} messages on ${filters.list}, oldest → newest${undated}`
  if (scope.kind === 'sender')
    return `all ${n} of ${scope.sender?.name || 'the sender'}’s messages, every list${undated}`
  return `${scope.sender?.name || 'the sender'}’s ${n} messages on ${filters.list}${undated}`
})
const threadCaption = computed(() => {
  const win = hasWindow.value ? ' · threads active in the date window' : ''
  if (scope.kind === 'list') return `one row per thread on the timeline’s axis · click a row to add it to the scope${win}`
  const where = scope.kind === 'sender' ? ', every list' : ''
  return `threads ${senderFirst.value} took part in${where} · filled = ${senderFirst.value}, hollow = others${win}`
})

// --- the date window ----------------------------------------------------------
function dayMs(iso) {
  if (!iso) return null
  const t = Date.parse(iso.length === 10 ? iso + 'T00:00:00Z' : iso)
  return Number.isFinite(t) ? t : null
}
const winFrom = computed(() => dayMs(filters.date_from))
const winTo = computed(() => dayMs(filters.date_to))
const hasWindow = computed(() => winFrom.value != null || winTo.value != null)

function onBrush(range) {
  filters.patch({ date_from: range.from, date_to: range.to })
}
function onRange(range) {
  filters.patch({ date_from: range.from, date_to: range.to })
}
function clearWindow() {
  filters.patch({ date_from: '', date_to: '' })
}
function openMessage(id) {
  router.push({ path: `/messages/${id}`, query: route.query })
}

// --- thread rows ----------------------------------------------------------------
const search = ref('')
const searchEl = ref(null)
// Oldest start first: each thread's lane begins a little to the right of the
// one above, so the rows spread across the time axis.
const sortKey = ref('first') // 'first' | 'last' | 'subject' | 'count' | 'people' | 'mix'
const sortDir = ref('asc')
// One-message threads (announcements, digests, unanswered posts) are hidden
// unless asked for; a selected one stays visible.
const showSingles = ref(false)
const singles = computed(() => scope.threads.filter((t) => t.count < 2).length)
function sortBy(key, first) {
  if (sortKey.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else {
    sortKey.value = key
    sortDir.value = first
  }
}
const ind = (key) => (sortKey.value === key ? (sortDir.value === 'asc' ? ' ▲' : ' ▼') : '')

const filtered = computed(() => {
  const needle = search.value.trim().toLowerCase()
  const lo = winFrom.value
  const hi = winTo.value
  const sel = String(filters.thread || '')
  return scope.threads.filter((t) => {
    if (!showSingles.value && t.count < 2 && String(t.id) !== sel) return false
    if (needle && !t.subject.toLowerCase().includes(needle)) return false
    if (lo != null || hi != null) {
      return t.points.some((p) => (lo == null || p.t >= lo) && (hi == null || p.t <= hi))
    }
    return true
  })
})

const sorted = computed(() => {
  const rows = filtered.value.slice()
  const dir = sortDir.value === 'asc' ? 1 : -1
  const key = sortKey.value
  const val = (t) => {
    if (key === 'subject') return t.subject.toLowerCase()
    if (key === 'count') return t.count
    if (key === 'people') return t.people
    if (key === 'mix') return aiCount(t.labelCounts)
    if (key === 'first') return t.first ?? Infinity
    return t.last ?? -Infinity
  }
  rows.sort((a, b) => {
    const va = val(a)
    const vb = val(b)
    if (va < vb) return -dir
    if (va > vb) return dir
    return (b.last ?? 0) - (a.last ?? 0)
  })
  return rows
})

// Paged rendering: a large list can hold thousands of threads.
const PAGE = 150
const shown = ref(PAGE)
watch([filtered, sortKey, sortDir, showSingles], () => {
  shown.value = PAGE
})
const visible = computed(() => sorted.value.slice(0, shown.value))

function onScroll(e) {
  const el = e.target
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 200 && shown.value < sorted.value.length) {
    shown.value += PAGE
  }
}

// One lane per visible thread: dots and parent→reply segments as percentages
// of the shared domain, so they line up with the rug's columns above.
const lanes = computed(() => {
  const { start, end } = scope.domain
  const out = {}
  if (start == null || end == null) return out
  const span = end > start ? end - start : 1
  const pct = (t) => ((t - start) / span) * 100
  const withSender = scope.hasSender
  for (const t of visible.value) {
    const byId = new Map(t.points.map((p) => [p.id, p]))
    const dots = t.points.map((p) => ({
      id: p.id,
      left: pct(p.t) + '%',
      filled: !withSender || p.mine,
      color: bucketColor(p.bucket),
      title: `${fmtDate(p.t)} · ${BUCKET_PHRASES[p.bucket] || p.bucket}${withSender && p.mine ? ` · ${senderFirst.value}` : ''}`,
    }))
    const segs = []
    for (const p of t.points) {
      const parent = p.parent != null ? byId.get(p.parent) : null
      if (!parent) continue
      const a = Math.min(pct(parent.t), pct(p.t))
      const b = Math.max(pct(parent.t), pct(p.t))
      segs.push({ id: p.id, left: a + '%', width: Math.max(b - a, 0) + '%', glow: rateTint(p.cpm) })
    }
    out[t.id] = { dots, segs }
  }
  return out
})

const selectedId = computed(() => String(filters.thread || ''))
function pick(t) {
  filters.setFilter('thread', selectedId.value === String(t.id) ? '' : String(t.id))
}

// --- resize ---------------------------------------------------------------------
const scrollEl = ref(null)
function startResize(event) {
  event.preventDefault()
  const startY = event.clientY
  const startH = scrollEl.value ? scrollEl.value.clientHeight : ui.threadPanelH
  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
  const move = (ev) => ui.setThreadPanelH(startH + (ev.clientY - startY))
  const up = () => {
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

function focusSearch() {
  nextTick(() => searchEl.value?.focus())
}
defineExpose({ focusSearch })

const gridInfo = computed(() =>
  showListCol.value
    ? 'minmax(0, 1fr) 96px 70px 40px 48px 76px'
    : 'minmax(0, 1fr) 70px 40px 48px 76px',
)
const startDay = (t) => (t.first != null ? fmtDate(t.first).slice(0, 10) : '—')
</script>

<template>
  <div class="tp">
    <div ref="scrollEl" class="tp-scroll" :style="{ maxHeight: ui.threadPanelH + 'px' }" @scroll="onScroll">
      <div class="tp-head">
        <div class="tp-axis tp-axis-head">
          <div class="tp-caption">
            {{ timelineCaption }} · drag to set a date window
            <button v-if="hasWindow" type="button" class="tp-link" @click="clearWindow">
              clear window
            </button>
          </div>
          <MonthAxis :start="scope.domain.start" :end="scope.domain.end" />
          <TimelineRug
            :points="scope.timeline.points"
            :start="scope.domain.start"
            :end="scope.domain.end"
            :height="40"
            brush
            :sel-from="winFrom"
            :sel-to="winTo"
            class="tp-rug"
            @open="openMessage"
            @range="onRange"
            @brush="onBrush"
          />
        </div>
        <div class="tp-info-head">
          <div class="tp-title-row">
            <span class="tp-title">Threads</span>
            <span class="tp-count">{{
              filtered.length === scope.threads.length
                ? fmtInt(scope.threads.length)
                : `${fmtInt(filtered.length)} of ${fmtInt(scope.threads.length)}`
            }}</span>
            <label v-if="singles" class="tp-toggle" title="Show threads with a single message">
              <input v-model="showSingles" type="checkbox" />
              1-message ({{ fmtInt(singles) }})
            </label>
            <input
              ref="searchEl"
              v-model="search"
              type="search"
              class="tp-search"
              placeholder="search threads…"
              aria-label="Search threads"
            />
          </div>
          <div class="tp-caption tp-caption-wrap">{{ threadCaption }}</div>
          <div class="tp-cols" :style="{ gridTemplateColumns: gridInfo }">
            <span class="sortable" title="Sort by subject" @click="sortBy('subject', 'asc')"
              >Thread{{ ind('subject') }}</span
            >
            <span v-if="showListCol">List</span>
            <span class="sortable" title="Sort by first message" @click="sortBy('first', 'asc')"
              >Started{{ ind('first') }}</span
            >
            <span class="sortable num" title="Sort by message count" @click="sortBy('count', 'desc')"
              >Msgs{{ ind('count') }}</span
            >
            <span class="sortable num" title="Sort by people" @click="sortBy('people', 'desc')"
              >People{{ ind('people') }}</span
            >
            <span class="sortable" title="Sort by AI + Mixed count; again for latest first" @click="sortKey === 'mix' && sortDir === 'asc' ? sortBy('last', 'desc') : sortBy('mix', 'desc')"
              >Mix{{ ind('mix') }}{{ sortKey === 'last' ? ' · latest ▼' : '' }}</span
            >
          </div>
        </div>
      </div>

      <div
        v-for="t in visible"
        :key="t.id"
        class="tp-row"
        :class="{ 'tp-row-on': selectedId === String(t.id) }"
        :title="selectedId === String(t.id) ? 'Remove this thread from the scope' : 'Add this thread to the scope'"
        @click="pick(t)"
      >
        <div class="tp-axis">
          <div v-if="lanes[t.id]" class="tp-lane">
            <span
              v-for="sg in lanes[t.id].segs"
              :key="'g' + sg.id"
              class="tp-seg"
              :class="{ 'tp-seg-glow': sg.glow }"
              :style="{ left: sg.left, width: sg.width, background: sg.glow || undefined }"
            ></span>
            <span
              v-for="d in lanes[t.id].dots"
              :key="d.id"
              class="tp-dot"
              :class="{ 'tp-dot-hollow': !d.filled }"
              :style="{ left: d.left, background: d.filled ? d.color : undefined }"
              :title="d.title"
              @click.stop="openMessage(d.id)"
            ></span>
          </div>
        </div>
        <div class="tp-info" :style="{ gridTemplateColumns: gridInfo }">
          <span class="tp-subject" :title="t.subject">{{ t.subject }}</span>
          <span v-if="showListCol" class="tp-list">{{ t.list }}</span>
          <span class="tp-start">{{ startDay(t) }}</span>
          <span class="num">{{ fmtInt(t.count) }}</span>
          <span class="num">{{ fmtInt(t.people) }}</span>
          <MixBar :counts="t.labelCounts" :too-short="t.tooShort" :height="7" />
        </div>
      </div>

      <div v-if="scope.threadsLoading && !scope.threads.length" class="tp-empty">loading threads…</div>
      <div v-else-if="scope.threadsError" class="tp-empty tp-error">{{ scope.threadsError }}</div>
      <div v-else-if="!filtered.length" class="tp-empty">
        {{
          !scope.threads.length
            ? 'No threads in this scope.'
            : !showSingles && singles === scope.threads.length
              ? 'Every thread here has a single message; tick “1-message” to list them.'
              : 'No threads match.'
        }}
      </div>
    </div>
    <div class="tp-resize" title="Drag to resize" @pointerdown="startResize">
      <span class="tp-grip"></span>
    </div>
  </div>
</template>

<style scoped>
.tp {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.tp-scroll {
  overflow: auto;
  min-height: 0;
}
.tp-head,
.tp-row {
  display: grid;
  grid-template-columns: 55% 45%;
}
.tp-head {
  position: sticky;
  top: 0;
  z-index: 3;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
/* The axis column: same horizontal padding in the header and every lane, so
   the rug's columns and the dots share one x scale. */
.tp-axis {
  padding: 0 10px;
  border-right: 1px solid var(--border);
  min-width: 0;
}
.tp-axis-head {
  padding-top: 4px;
  padding-bottom: 5px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}
.tp-rug {
  margin-top: 2px;
}
.tp-caption {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-bottom: 2px;
}
.tp-caption-wrap {
  white-space: normal;
  line-height: 1.35;
}
.tp-link {
  border: none;
  background: none;
  padding: 0 0 0 4px;
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.tp-info-head {
  padding: 4px 10px 3px 8px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  min-width: 0;
}
.tp-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tp-title {
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-secondary);
}
.tp-count {
  font-size: 12px;
  color: var(--text-secondary);
}
.tp-toggle {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  cursor: pointer;
}
.tp-toggle input {
  margin: 0;
}
.tp-toggle + .tp-search {
  margin-left: 0;
}
.tp-start {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
}
.tp-search {
  margin-left: auto;
  width: 170px;
  height: 21px;
  font-size: 11px;
  padding: 0 6px;
  border: 1px solid var(--border-input);
  border-radius: 3px;
}
.tp-cols {
  display: grid;
  gap: 8px;
  margin-top: 4px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-secondary);
}
.tp-cols .sortable {
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}
.tp-cols .sortable:hover {
  color: var(--text);
}
.num {
  text-align: right;
}
.tp-row {
  height: 19px;
  cursor: pointer;
  border-bottom: 1px solid var(--border-row);
  font-size: 12px;
}
.tp-row:hover {
  background: var(--hover-row);
}
.tp-row-on,
.tp-row-on:hover {
  background: #e8f0fe;
  box-shadow: inset 3px 0 0 var(--accent);
}
/* The lane fills the axis cell's content box, so its percentages are of the
   same width the rug bins over. */
.tp-lane {
  position: relative;
  height: 100%;
}
.tp-lane > * {
  position: absolute;
}
.tp-seg {
  top: 9px;
  height: 1px;
  background: #aab2bb;
}
.tp-seg-glow {
  top: 7px;
  height: 5px;
  border-radius: 3px;
}
.tp-dot {
  top: 4px;
  width: 9px;
  height: 9px;
  margin-left: -4.5px;
  border-radius: 50%;
  box-sizing: border-box;
  cursor: pointer;
}
.tp-dot:hover {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.tp-dot-hollow {
  background: #ffffff;
  border: 1.5px solid #9aa3ad;
}
.tp-info {
  display: grid;
  gap: 8px;
  align-items: center;
  padding: 0 10px 0 8px;
  min-width: 0;
}
.tp-subject,
.tp-list {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tp-list {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-secondary);
}
.tp-empty {
  padding: 10px 14px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.tp-error {
  color: var(--danger);
}
.tp-resize {
  height: 9px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-top: 1px solid #eef0f3;
  cursor: row-resize;
}
.tp-grip {
  width: 36px;
  height: 3px;
  border-radius: 2px;
  background: #c7ccd1;
}
</style>
