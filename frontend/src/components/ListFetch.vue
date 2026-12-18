<script setup>
// The fetch-and-check controls for one list, shared by the lists index (one
// "Add" button per row, plus the "Add list" form) and the scope heading (the
// selected list's "fetch…" button).
//
// "Run process ($)" does not pull-and-score in one call. It closes the popover
// and opens the RunProcessModal, which drives the three pipeline stages
// sequentially via separate endpoints: fetch (POST /api/pull/fetch or
// /api/pull/range/fetch), then extract (POST /api/extract), then check (POST
// /api/score). The popover's two tabs preview server-side messages ("new since
// last fetch" / "before last fetch") through POST /api/lists/preview.
//
// The host calls the exposed `toggle(name, event)` from its button (the event's
// currentTarget anchors the popover) and `runNew(name, count)` from an add-list
// form; `finished` is emitted after every run, completed or not, so the host
// can refresh what it shows.
import { ref, computed, watch, onUnmounted } from 'vue'

import { postJson } from '../api'
import { fmtDate, fmtInt } from '../lib/format'
import RunProcessModal from './RunProcessModal.vue'

const emit = defineEmits(['finished'])

// --- staged run modal (fetch → extract → check) -----------------------------
// The "Run process ($)" buttons drive the pipeline in three sequential POSTs,
// surfacing each stage's status in RunProcessModal. runProcess owns the
// reactive stage state; the modal is presentational. The Add-list form and the
// popover differ only in the fetch endpoint/body and detail formatter.
const STAGE_DEFS = [
  { key: 'fetch', label: 'Fetch' },
  { key: 'extract', label: 'Extract' },
  { key: 'check', label: 'Check' },
]
const processRunning = ref(false) // a stage is in flight → guard + disable Close
const processModalOpen = ref(false)
const processTitle = ref('')
const processStages = ref([])
const processModalTitle = computed(() => `Run process — ${processTitle.value}`)

function initStages() {
  processStages.value = STAGE_DEFS.map((d) => ({ ...d, status: 'pending', detail: '' }))
}
function setStage(key, status, detail) {
  const s = processStages.value.find((x) => x.key === key)
  if (!s) return
  s.status = status
  if (detail !== undefined) s.detail = detail
}
function errMsg(err) {
  return err instanceof Error ? err.message : String(err)
}

// Fetch-stage detail lines. Plain: the Add-list form flow; range: the popover
// flow (prepends the matched count, appends the cap note when the API capped).
function fetchDetailPlain(r) {
  return (
    `fetched ${fmtInt(r.fetched)} · duplicates ${fmtInt(r.duplicates)} · ` +
    `parse errors ${fmtInt(r.parse_errors)}`
  )
}
function fetchDetailRange(r) {
  let line =
    `matched ${fmtInt(r.matched)} · fetched ${fmtInt(r.fetched)} · ` +
    `duplicates ${fmtInt(r.duplicates)} · parse errors ${fmtInt(r.parse_errors)}`
  if (r.capped) line += ' · capped at 1,000'
  return line
}

// Run the three stages strictly in order. fetchFn returns the fetch response
// (which echoes the `limit` fed to extract/score); fetchDetailFn formats it. On
// any stage error the run stops, that stage shows the message, later stages stay
// pending, and Close is re-enabled. The pane refreshes whether or not the run
// completed: an error after (or during) the fetch stage may still have
// inserted messages.
async function runProcess(name, fetchFn, fetchDetailFn) {
  if (processRunning.value) return
  processTitle.value = name
  initStages()
  processModalOpen.value = true
  processRunning.value = true
  try {
    // Fetch
    setStage('fetch', 'running')
    let fetchRes
    try {
      fetchRes = await fetchFn()
    } catch (err) {
      setStage('fetch', 'error', errMsg(err))
      return
    }
    setStage('fetch', 'done', fetchDetailFn(fetchRes))

    const limit = fetchRes.limit
    if (limit === 0) {
      // Range matched nothing — nothing to extract or score.
      setStage('extract', 'done', 'nothing to process')
      setStage('check', 'done', 'nothing to process')
    } else {
      // Extract
      setStage('extract', 'running')
      let extractRes
      try {
        extractRes = await postJson('/extract', { limit })
      } catch (err) {
        setStage('extract', 'error', errMsg(err))
        return
      }
      setStage(
        'extract',
        'done',
        `extracted ${fmtInt(extractRes.extracted)} · empty ${fmtInt(extractRes.empty)}`,
      )

      // Check
      setStage('check', 'running')
      let scoreRes
      try {
        scoreRes = await postJson('/score', { limit })
      } catch (err) {
        setStage('check', 'error', errMsg(err))
        return
      }
      if (scoreRes.scoring_skipped) {
        setStage('check', 'skipped', 'skipped (no Pangram API key)')
      } else {
        setStage(
          'check',
          'done',
          `scored ${fmtInt(scoreRes.scored)} · cache hits ${fmtInt(scoreRes.cache_hits)} · ` +
            `API calls ${fmtInt(scoreRes.api_calls)} · too short ${fmtInt(scoreRes.too_short)}`,
        )
      }
    }
  } finally {
    processRunning.value = false
    emit('finished')
  }
}

function closeProcessModal() {
  if (processRunning.value) return
  processModalOpen.value = false
}

// --- add-and-check popover ---------------------------------------------------
// One popover open at a time, anchored under the Add button that opened it (an
// index row's or the scope heading's). Its two tabs
// preview server-side messages ("new since last fetch" / "before last fetch").
// Each "Run process ($)" button closes the popover and hands the chosen range
// to runProcess, which drives the staged fetch/extract/check run in the modal.
const popoverList = ref(null) // name of the list whose Add popover is open
const popoverTab = ref('new') // 'new' | 'before'
// Inline fixed-position style for the teleported popover (see toggleAddPopover).
const popoverStyle = ref({})
const POPOVER_WIDTH = 400

// Tab 1 — "new since last fetch".
const newPreview = ref(null) // {mode, list, total, shown, more, messages}
const newPreviewLoading = ref(false)
const newPreviewError = ref('')
const newCountInput = ref('all') // "all" or a positive integer (as a string)

// Tab 2 — "before last fetch".
const beforePreview = ref(null)
const beforePreviewLoading = ref(false)
const beforePreviewError = ref('')
const beforeCount = ref(25) // requested preview window (1..1000)
const beforePreviewedCount = ref(0) // the count the last successful preview used
const beforePreviewed = ref(false) // a preview has run → enable "Run process ($)"

function senderName(m) {
  return m.from_name || m.from_email || '(unknown)'
}
// The other half of the sender pair as a tooltip (email when a name is shown).
function senderTitle(m) {
  return m.from_name ? m.from_email || '' : ''
}

function resetPopover() {
  newPreview.value = null
  newPreviewError.value = ''
  newCountInput.value = 'all'
  beforePreview.value = null
  beforePreviewError.value = ''
  beforeCount.value = 25
  beforePreviewedCount.value = 0
  beforePreviewed.value = false
}

function closeAddPopover() {
  popoverList.value = null
}
// Fixed-position style anchored to the clicked Add button. The popover is
// teleported to <body>, so no ancestor overflow clips it; it right-aligns to
// the button, clamps to the viewport, and flips above when room below is tight.
function computePopoverStyle(btn) {
  const rect = btn.getBoundingClientRect()
  const gap = 4
  const margin = 8
  // Horizontal clamping is left to CSS (100vw resolves in the layout engine,
  // which knows the real viewport even in embedded webviews where
  // window.innerWidth reports 0).
  const style = {
    position: 'fixed',
    width: `min(${POPOVER_WIDTH}px, calc(100vw - ${2 * margin}px))`,
    left: `clamp(${margin}px, ${Math.round(rect.right - POPOVER_WIDTH)}px, calc(100vw - ${POPOVER_WIDTH + margin}px))`,
  }
  const viewH = window.innerHeight || document.documentElement.clientHeight
  const spaceBelow = viewH - rect.bottom
  // Open upward (anchored by its bottom edge) only when below is tight and
  // above has more room; without a usable JS viewport height (viewH 0) open
  // downward. The popover grows with its content either way.
  if (viewH && spaceBelow < 260 && rect.top > spaceBelow) {
    style.bottom = `calc(100vh - ${Math.round(rect.top - gap)}px)`
  } else {
    style.top = `${Math.round(rect.bottom + gap)}px`
  }
  return style
}

// Toggle from an "Add" button (index row or scope heading); clicking a
// different list's Add moves the popover there.
function toggleAddPopover(name, event) {
  if (popoverList.value === name) {
    closeAddPopover()
    return
  }
  if (event && event.currentTarget) {
    popoverStyle.value = computePopoverStyle(event.currentTarget)
  }
  popoverList.value = name
  popoverTab.value = 'new'
  resetPopover()
  loadNewPreview()
}
function setPopoverTab(tab) {
  popoverTab.value = tab
  // Lazily load tab 1 the first time it is shown (or after an error clears).
  if (tab === 'new' && !newPreview.value && !newPreviewLoading.value && !newPreviewError.value) {
    loadNewPreview()
  }
}

async function loadNewPreview() {
  const name = popoverList.value
  if (!name) return
  newPreviewLoading.value = true
  newPreviewError.value = ''
  try {
    newPreview.value = await postJson('/lists/preview', { list: name, mode: 'new' })
  } catch (err) {
    newPreview.value = null
    newPreviewError.value = err instanceof Error ? err.message : String(err)
  } finally {
    newPreviewLoading.value = false
  }
}

async function runBeforePreview() {
  const name = popoverList.value
  if (!name || beforePreviewLoading.value) return
  let count = parseInt(beforeCount.value, 10)
  if (!Number.isFinite(count)) count = 25
  count = Math.min(1000, Math.max(1, count))
  beforeCount.value = count
  beforePreviewLoading.value = true
  beforePreviewError.value = ''
  try {
    beforePreview.value = await postJson('/lists/preview', { list: name, mode: 'before', count })
    beforePreviewedCount.value = count
    beforePreviewed.value = true
  } catch (err) {
    beforePreview.value = null
    beforePreviewError.value = err instanceof Error ? err.message : String(err)
    beforePreviewed.value = false
  } finally {
    beforePreviewLoading.value = false
  }
}

// Restore the tab-1 fetch input to "all" when it is cleared.
function normaliseNewCount() {
  if (String(newCountInput.value).trim() === '') newCountInput.value = 'all'
}

// A "Run process ($)" button in the popover: compute the range the same way the
// preview tabs do, close the popover, and hand the run to the staged modal.
// 'new': input "all"/empty → null (all new). 'before': the previewed count.
function startPopoverProcess(mode) {
  const name = popoverList.value
  if (!name) return
  let count
  if (mode === 'new') {
    const raw = String(newCountInput.value).trim()
    if (raw === '' || raw === 'all') {
      count = null
    } else {
      count = parseInt(raw, 10)
      if (!Number.isFinite(count) || count < 1) count = null
    }
  } else {
    count = beforePreviewedCount.value
  }
  closeAddPopover()
  runProcess(name, () => postJson('/pull/range/fetch', { list: name, mode, count }), fetchDetailRange)
}

// Close on Escape or a click outside the open popover (the row's own Add button
// handles its own toggle). Capture phase so it runs regardless of @click.stop.
function onPopoverKeydown(e) {
  if (e.key === 'Escape') closeAddPopover()
}
function onPopoverDocClick(e) {
  if (!popoverList.value) return
  const el = e.target
  if (el.closest && (el.closest('.add-popover') || el.closest('.row-add-btn'))) return
  closeAddPopover()
}
// The anchor row can scroll out from under a fixed-position popover, so close
// on any scroll that does not originate inside the popover itself.
function onPopoverScroll(e) {
  if (!popoverList.value) return
  const el = e.target
  if (el && el.nodeType === 1 && el.closest && el.closest('.add-popover')) return
  closeAddPopover()
}
watch(popoverList, (open) => {
  if (open) {
    document.addEventListener('keydown', onPopoverKeydown)
    document.addEventListener('click', onPopoverDocClick, true)
    document.addEventListener('scroll', onPopoverScroll, true)
  } else {
    document.removeEventListener('keydown', onPopoverKeydown)
    document.removeEventListener('click', onPopoverDocClick, true)
    document.removeEventListener('scroll', onPopoverScroll, true)
  }
})
onUnmounted(() => {
  document.removeEventListener('keydown', onPopoverKeydown)
  document.removeEventListener('click', onPopoverDocClick, true)
  document.removeEventListener('scroll', onPopoverScroll, true)
})

// Start a fetch of the newest `count` messages of a list (the "Add list" form).
function runNew(name, count) {
  runProcess(name, () => postJson('/pull/fetch', { list: name, count }), fetchDetailPlain)
}

defineExpose({ toggle: toggleAddPopover, runNew, running: processRunning })
</script>

<template>
  <div class="list-fetch">
    <!-- add-and-check popover, anchored to whichever Add button opened it (an
         index row's or the scope heading's); teleported to <body> so no
         ancestor overflow (scrolling pane body, clipped card) can hide it -->
    <Teleport to="body">
      <div v-if="popoverList" class="add-popover" :style="popoverStyle" @click.stop>
        <div class="pop-head">
          <div class="pop-tabs" role="tablist">
            <button
              type="button"
              class="pop-tab"
              :class="{ 'pop-tab-on': popoverTab === 'new' }"
              :aria-selected="popoverTab === 'new'"
              @click="setPopoverTab('new')"
            >
              New since last fetch
            </button>
            <button
              type="button"
              class="pop-tab"
              :class="{ 'pop-tab-on': popoverTab === 'before' }"
              :aria-selected="popoverTab === 'before'"
              @click="setPopoverTab('before')"
            >
              Before last fetch
            </button>
          </div>
          <button type="button" class="pop-close" title="Close" @click="closeAddPopover">✕</button>
        </div>

        <!-- Tab 1 — new since last fetch -->
        <div v-if="popoverTab === 'new'" class="pop-view">
          <div v-if="newPreviewLoading" class="pop-status">checking server…</div>
          <div v-else-if="newPreviewError" class="pop-status pop-error">{{ newPreviewError }}</div>
          <template v-else-if="newPreview">
            <div v-if="newPreview.total === 0" class="pop-status">
              No new messages since the last fetch.
            </div>
            <template v-else>
              <div class="pop-list">
                <div v-for="(m, i) in newPreview.messages" :key="i" class="pop-msg">
                  <span class="pop-from" :title="senderTitle(m)">{{ senderName(m) }}</span>
                  <span class="pop-subj">{{ m.subject || '(no subject)' }}</span>
                  <span class="pop-date mono">{{ fmtDate(m.date) }}</span>
                </div>
              </div>
              <div v-if="newPreview.more > 0" class="pop-more">
                + {{ fmtInt(newPreview.more) }} more not shown
              </div>
            </template>
          </template>
          <div class="pop-fetch-row">
            <label class="pop-label">
              Messages to fetch:
              <input
                type="text"
                class="pop-input"
                :value="newCountInput"
                @input="(e) => (newCountInput = e.target.value)"
                @change="normaliseNewCount"
                @blur="normaliseNewCount"
              />
            </label>
            <button type="button" class="io-btn" @click="startPopoverProcess('new')">
              Run process ($)
            </button>
          </div>
        </div>

        <!-- Tab 2 — before last fetch -->
        <div v-else class="pop-view">
          <div class="pop-fetch-row">
            <label class="pop-label">
              Messages to preview:
              <input
                type="number"
                min="1"
                max="1000"
                class="pop-input pop-input-num"
                :value="beforeCount"
                @input="(e) => (beforeCount = e.target.value)"
              />
            </label>
            <button
              type="button"
              class="io-btn"
              :disabled="beforePreviewLoading"
              @click="runBeforePreview"
            >
              Preview
            </button>
          </div>
          <div v-if="beforePreviewLoading" class="pop-status">checking server…</div>
          <div v-else-if="beforePreviewError" class="pop-status pop-error">
            {{ beforePreviewError }}
          </div>
          <template v-else-if="beforePreview">
            <div v-if="beforePreview.total === 0" class="pop-status">No messages found.</div>
            <template v-else>
              <div class="pop-list">
                <div v-for="(m, i) in beforePreview.messages" :key="i" class="pop-msg">
                  <span class="pop-from" :title="senderTitle(m)">{{ senderName(m) }}</span>
                  <span class="pop-subj">{{ m.subject || '(no subject)' }}</span>
                  <span class="pop-date mono">{{ fmtDate(m.date) }}</span>
                </div>
              </div>
              <div v-if="beforePreview.more > 0" class="pop-more">
                + {{ fmtInt(beforePreview.more) }} more not shown
              </div>
            </template>
          </template>
          <div class="pop-fetch-row">
            <button
              type="button"
              class="io-btn"
              :disabled="!beforePreviewed"
              @click="startPopoverProcess('before')"
            >
              Run process ($)
            </button>
          </div>
        </div>

        <div class="pop-footer">
          <div class="pop-note">Scoring sends extracted text to the paid Pangram API.</div>
        </div>
      </div>
    </Teleport>

    <!-- staged run modal, teleported to <body> (inside the component) -->
    <RunProcessModal
      :open="processModalOpen"
      :title="processModalTitle"
      :stages="processStages"
      :running="processRunning"
      @close="closeProcessModal"
    />

  </div>
</template>

<style scoped>
/* --- add-and-check popover --- */
.add-popover {
  /* position / top / bottom / left / width are set inline (see computePopoverStyle) */
  position: fixed;
  z-index: 200;
  width: 400px;
  max-width: 92vw;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
  padding: 10px;
  cursor: default;
  font-size: 11px;
  color: var(--text-secondary);
}
.pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
}
.pop-tabs {
  display: inline-flex;
  gap: 6px;
}
.pop-tab {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 1px 3px;
  border: none;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  border-bottom: 2px solid transparent;
}
.pop-tab-on {
  color: var(--text-name);
  border-bottom-color: var(--accent);
}
.pop-close {
  border: none;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
  padding: 0 2px;
}
.pop-list {
  max-height: 200px;
  overflow-y: auto;
  border: 1px solid var(--border-row);
  border-radius: 4px;
  margin-bottom: 6px;
}
.pop-msg {
  display: grid;
  grid-template-columns: 1fr 1.4fr auto;
  gap: 6px;
  align-items: baseline;
  padding: 3px 6px;
  border-bottom: 1px solid var(--border-row);
}
.pop-msg:last-child {
  border-bottom: none;
}
.pop-from {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-name);
}
.pop-subj {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.pop-date {
  font-size: 10px;
  color: var(--text-muted);
  white-space: nowrap;
}
.pop-more {
  font-size: 10px;
  color: var(--text-muted);
  margin-bottom: 6px;
}
.pop-status {
  font-size: 10.5px;
  color: var(--text-muted);
  padding: 3px 0;
}
.pop-error {
  color: var(--danger);
}
.pop-fetch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 0;
}
.pop-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--text-secondary);
}
.pop-input {
  font-size: 11px;
  height: 20px;
  padding: 0 5px;
  border: 1px solid var(--border);
  border-radius: 3px;
  width: 60px;
}
.pop-input-num {
  width: 60px;
}
.pop-footer {
  margin-top: 6px;
}
.pop-note {
  font-size: 10px;
  color: var(--text-muted);
  margin-top: 4px;
}

.list-fetch {
  display: contents;
}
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
</style>
