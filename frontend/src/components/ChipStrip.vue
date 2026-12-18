<script setup>
// One line under the timeline and thread panel naming what sits one level
// down from the scope, each as a chip that adds itself to the scope:
//
//   - a list in scope: the list's top senders (GET /api/senders?list=…), so a
//     click gives "List : Sender". Hidden in anonymous mode.
//   - a sender in scope: the lists the sender posted to (GET /api/summary's
//     by_list for the sender alone), so a click gives "List : Sender".
//
// Each chip carries the count and a small detection-mix bar. Chips that do not
// fit the line are counted into the trailing button, which opens the full
// table: the list's senders table (with its search, sorting and ⇄ address
// links) or the sender's per-list activity with its reply rugs.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { get } from '../api'
import { fmtInt } from '../lib/format'
import { useFiltersStore } from '../stores/filters'
import { useScopeStore } from '../stores/scope'
import { useUiStore } from '../stores/ui'
import MixBar from './MixBar.vue'
import ScopePopover from './ScopePopover.vue'
import SenderActivity from './SenderActivity.vue'
import SendersPane from './SendersPane.vue'

const filters = useFiltersStore()
const scope = useScopeStore()
const ui = useUiStore()

const mode = computed(() => {
  if (scope.kind === 'list') return ui.anonymous ? null : 'senders'
  return scope.kind === 'sender' ? 'lists' : null
})

const items = ref([]) // [{key, name, count, counts, tooShort, mono, pick}]
const total = ref(0)
let token = 0
async function load() {
  const mine = ++token
  items.value = []
  total.value = 0
  if (mode.value === 'senders') {
    try {
      const data = await get('/senders', {
        list: filters.list,
        per_page: 30,
        include_excluded: ui.showAllSenders ? 'true' : undefined,
      })
      if (mine !== token) return
      total.value = data?.total || 0
      items.value = (data?.senders || []).map((s) => ({
        key: s.type === 'person' ? 'p' + s.person_id : 'a' + s.address_id,
        name: s.name,
        title: (s.emails || []).join(', '),
        count: s.message_count,
        counts: s.label_counts || {},
        tooShort: s.too_short_count || 0,
        mono: false,
        pick: () =>
          s.type === 'person'
            ? filters.setFilter('person', String(s.person_id))
            : filters.setFilter('address', s.emails[0]),
      }))
    } catch {
      // The strip is a shortcut; the "+ sender" picker still reaches every sender.
    }
  } else if (mode.value === 'lists') {
    const params = filters.person ? { person: filters.person } : { address: filters.address }
    try {
      const data = await get('/summary', params)
      if (mine !== token) return
      total.value = data?.lists || 0
      items.value = (data?.by_list || []).map((r) => ({
        key: r.list,
        name: r.list,
        title: r.list,
        count: r.count,
        counts: r.label_counts || {},
        tooShort: r.too_short_count || 0,
        mono: true,
        pick: () => filters.setFilter('list', r.list),
      }))
    } catch {
      // As above: the "+ list" picker still reaches every list.
    }
  }
  await remeasure()
}

watch(() => JSON.stringify([mode.value, scope.baseParams, ui.showAllSenders]), load)

// --- how many chips fit on the line --------------------------------------------
// Every chip is measured once per load (all rendered); the count that fits is
// then worked out from those widths and the strip's width, so the line can
// grow back when the window widens.
const stripEl = ref(null)
const rowEl = ref(null)
const fit = ref(Infinity)
let widths = []
const GAP = 6
const RESERVE = 120 // the label, the count and the trailing button

async function remeasure() {
  fit.value = Infinity
  await nextTick()
  widths = rowEl.value ? [...rowEl.value.children].map((el) => el.offsetWidth) : []
  measure()
}
function measure() {
  const strip = stripEl.value
  if (!strip) return
  const avail = strip.clientWidth - RESERVE
  let used = 0
  let n = 0
  for (const w of widths) {
    if (used + w > avail) break
    used += w + GAP
    n += 1
  }
  fit.value = n
}
let observer = null
onMounted(() => {
  load()
  observer = new ResizeObserver(measure)
})
watch(stripEl, (el) => {
  observer?.disconnect()
  if (el) observer?.observe(el)
})
onBeforeUnmount(() => observer?.disconnect())

const hiddenCount = computed(() => Math.max(0, total.value - Math.min(fit.value, items.value.length)))
const moreText = computed(() => {
  if (hiddenCount.value > 0) return `+${fmtInt(hiddenCount.value)} more`
  return mode.value === 'senders' ? 'all senders' : 'activity by list'
})

// --- the full table --------------------------------------------------------------
const popOpen = ref(false)
const popAnchor = ref(null)
function openMore(event) {
  popAnchor.value = event.currentTarget.getBoundingClientRect()
  popOpen.value = !popOpen.value
}
// A pick inside the table changes the scope; the panel's job is done.
watch(
  () => [filters.list, filters.person, filters.address],
  () => {
    popOpen.value = false
  },
)
const popTitle = computed(() =>
  mode.value === 'senders'
    ? `Senders on ${filters.list}`
    : `${scope.sender?.name || 'Sender'} — activity by list`,
)
</script>

<template>
  <div v-if="mode && items.length" ref="stripEl" class="strip">
    <span class="strip-label">{{ mode === 'senders' ? 'SENDERS' : 'LISTS' }}</span>
    <span class="strip-count">{{ fmtInt(total) }}</span>
    <div ref="rowEl" class="strip-row">
      <button
        v-for="(c, i) in items"
        :key="c.key"
        type="button"
        class="chip"
        v-show="i < fit"
        :title="`${c.title} — add to the scope`"
        @click="c.pick()"
      >
        <span class="chip-name" :class="{ mono: c.mono }">{{ c.name }}</span>
        <span class="chip-count">{{ fmtInt(c.count) }}</span>
        <MixBar :counts="c.counts" :too-short="c.tooShort" :height="6" width="34px" />
      </button>
    </div>
    <button type="button" class="chip chip-more" @click="openMore">{{ moreText }}</button>
    <ScopePopover
      :open="popOpen"
      :anchor="popAnchor"
      :title="mode === 'senders' ? '' : popTitle"
      :width="mode === 'senders' ? 820 : 760"
      :height="440"
      @close="popOpen = false"
    >
      <SendersPane v-if="mode === 'senders'" />
      <SenderActivity v-else />
    </ScopePopover>
  </div>
</template>

<style scoped>
.strip {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.strip-label {
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
}
.strip-count {
  font-size: 12px;
  color: var(--text-secondary);
  margin-right: 4px;
}
.strip-row {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  gap: 6px;
  overflow: hidden;
}
.chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border-input);
  background: var(--surface);
  border-radius: 12px;
  padding: 1px 9px;
  font: inherit;
  font-size: 12px;
  color: var(--text-name);
  cursor: pointer;
  white-space: nowrap;
}
.chip:hover {
  border-color: var(--accent);
  color: var(--accent-dark);
}
.chip-name.mono {
  font-family: var(--mono);
  font-size: 11.5px;
}
.chip-count {
  color: var(--text-secondary);
}
.chip-more {
  color: var(--accent-dark);
}
</style>
