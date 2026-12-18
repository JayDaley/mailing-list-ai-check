<script setup>
// The scope heading: one line saying what the screen is showing, and its
// figures. "All mail" with nothing selected; otherwise a LIST tag and name, a
// SENDER tag with initials, name and address, or both joined by a large ":"
// ("LIST quic × : DW SENDER Dana Whitfield ×"), followed by a THREAD tag and
// subject when a thread is in scope. Each × takes that part out of the scope
// (taking out the list or the sender also takes out the thread).
//
// The figures for the scope follow on the same line (messages, scored, Mixed,
// AI, and senders / lists / threads as they apply), the list's last sync time
// and its "fetch…" button (the fetch-and-check popover, ListFetch), then the
// scope's detection-mix bar — clicking a segment filters the messages table to
// that label. On the right, "+ list", "+ sender" and "+ thread" add a part the
// scope lacks: the first two open the lists index or the senders table in a
// floating panel, the third focuses the thread panel's search box.
import { computed, ref, watch } from 'vue'

import { fmtInt } from '../lib/format'
import { useFiltersStore } from '../stores/filters'
import { useScopeStore } from '../stores/scope'
import { useUiStore } from '../stores/ui'
import ListFetch from './ListFetch.vue'
import ListsPane from './ListsPane.vue'
import MixBar from './MixBar.vue'
import ScopePopover from './ScopePopover.vue'
import SendersPane from './SendersPane.vue'

const emit = defineEmits(['add-thread'])

const filters = useFiltersStore()
const scope = useScopeStore()
const ui = useUiStore()
const fetcher = ref(null)

const s = computed(() => scope.summary || {})
const dist = computed(() => s.value.label_distribution || {})

const stats = computed(() => {
  if (!scope.summary) return []
  const out = [
    { v: s.value.total, k: 'msgs' },
    { v: s.value.scored, k: 'scored' },
    { v: dist.value.Mixed || 0, k: 'mixed' },
    { v: dist.value.AI || 0, k: 'AI', warm: (dist.value.AI || 0) > 0 },
  ]
  const kind = scope.kind
  const threadCount = { v: scope.threads.length, k: scope.threads.length === 1 ? 'thread' : 'threads' }
  if (filters.thread) {
    if (!ui.anonymous) out.push({ v: s.value.senders, k: 'senders' })
  } else if (kind === 'all') {
    out.push({ v: s.value.lists, k: 'lists' })
    if (!ui.anonymous) out.push({ v: s.value.senders, k: 'senders' })
  } else if (kind === 'list') {
    if (!ui.anonymous) out.push({ v: s.value.senders, k: 'senders' })
    out.push(threadCount)
  } else if (kind === 'sender') {
    out.push({ v: s.value.lists, k: 'lists' })
    out.push(threadCount)
  } else {
    out.push(threadCount)
  }
  return out.filter((x) => x.v != null)
})

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// "17 Dec 18:29" in UTC, like every other date on the dashboard.
const synced = computed(() => {
  const iso = scope.listMeta?.last_synced_at
  if (!iso) return 'never synced'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return `synced ${iso}`
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `synced ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${hh}:${mi} UTC`
})

const emailNote = computed(() => {
  const emails = scope.sender?.emails || []
  if (!emails.length) return ''
  return emails.length > 1 ? `${emails[0]} +${emails.length - 1}` : emails[0]
})

function clearList() {
  filters.patch({ list: '', thread: '' })
}
function clearSender() {
  filters.patch({ person: '', address: '', thread: '' })
}
function clearThread() {
  filters.setFilter('thread', '')
}

// --- "+ list" / "+ sender" pickers ---------------------------------------------
const picker = ref(null) // 'list' | 'sender' | null
const pickerAnchor = ref(null)
function openPicker(which, event) {
  pickerAnchor.value = event.currentTarget.getBoundingClientRect()
  picker.value = picker.value === which ? null : which
}
watch(
  () => [filters.list, filters.person, filters.address],
  () => {
    picker.value = null
  },
)

function onFetched() {
  scope.loadRef()
  scope.refresh()
}
</script>

<template>
  <div class="sh">
    <span class="sh-ident">
      <span v-if="scope.kind === 'all'" class="sh-all">All mail</span>
      <template v-if="scope.hasList">
        <span class="tag">LIST</span>
        <span class="sh-list" :title="filters.list">{{ filters.list }}</span>
        <button type="button" class="x" title="Remove the list from the scope" @click="clearList">×</button>
      </template>
      <span v-if="scope.hasList && scope.hasSender" class="sh-sep" aria-hidden="true">:</span>
      <template v-if="scope.hasSender">
        <span class="avatar" aria-hidden="true">{{ scope.sender?.initials }}</span>
        <span class="tag">SENDER</span>
        <span class="sh-name" :title="(scope.sender?.emails || []).join(', ')">{{ scope.sender?.name }}</span>
        <button type="button" class="x" title="Remove the sender from the scope" @click="clearSender">×</button>
        <span v-if="!scope.hasList" class="sh-email">{{ emailNote }}</span>
      </template>
      <template v-if="filters.thread">
        <span class="sh-sep sh-sep-sm" aria-hidden="true">:</span>
        <span class="tag tag-thread">THREAD</span>
        <span class="sh-thread" :title="scope.threadName">{{ scope.threadName }}</span>
        <button type="button" class="x" title="Remove the thread from the scope" @click="clearThread">×</button>
      </template>
    </span>

    <span class="sh-stats">
      <template v-for="(x, i) in stats" :key="x.k">
        <span v-if="i > 0" class="sh-dot" aria-hidden="true">·</span>
        <span :class="{ warm: x.warm }"><b>{{ fmtInt(x.v) }}</b> {{ x.k }}</span>
      </template>
    </span>
    <template v-if="scope.hasList">
      <span class="sh-synced">{{ synced }}</span>
      <button
        type="button"
        class="link-btn row-add-btn"
        title="Fetch and check more of this list’s messages"
        @click.stop="fetcher?.toggle(filters.list, $event)"
      >
        fetch…
      </button>
    </template>
    <MixBar
      v-if="scope.summary"
      :counts="dist"
      :too-short="s.too_short || 0"
      :height="8"
      width="150px"
      :clickable="true"
      @select="(l) => filters.setFilter('label', l)"
    />
    <span class="sh-spacer"></span>
    <button v-if="!scope.hasList" type="button" class="add" @click="openPicker('list', $event)">
      + list
    </button>
    <button
      v-if="!scope.hasSender && !ui.anonymous"
      type="button"
      class="add"
      @click="openPicker('sender', $event)"
    >
      + sender
    </button>
    <button
      v-if="scope.kind !== 'all' && !filters.thread"
      type="button"
      class="add"
      @click="emit('add-thread')"
    >
      + thread
    </button>

    <ScopePopover
      :open="!!picker"
      :anchor="pickerAnchor"
      :width="picker === 'list' ? 760 : 820"
      :height="440"
      @close="picker = null"
    >
      <ListsPane v-if="picker === 'list'" />
      <SendersPane v-else-if="picker === 'sender'" />
    </ScopePopover>
    <ListFetch ref="fetcher" @finished="onFetched" />
  </div>
</template>

<style scoped>
.sh {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  min-width: 0;
}
.sh-ident {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 0 1 auto;
}
.sh-all {
  font-size: 20px;
  font-weight: 700;
  white-space: nowrap;
}
.tag {
  flex: none;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: #ffffff;
  background: var(--accent);
  border-radius: 3px;
  padding: 1px 6px;
}
.tag-thread {
  background: #5b6670;
}
.sh-list {
  font-family: var(--mono);
  font-size: 20px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 260px;
}
.sh-name {
  font-size: 20px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 280px;
}
.sh-thread {
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 340px;
  min-width: 60px;
}
.sh-email {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
}
.sh-sep {
  font-size: 22px;
  font-weight: 700;
  color: var(--accent-dark);
  margin: 0 2px;
  line-height: 1;
}
.sh-sep-sm {
  font-size: 18px;
}
.avatar {
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 15px;
  background: #e9f0fd;
  color: var(--accent-dark);
  font-weight: 700;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.x {
  flex: none;
  border: 1px solid var(--border-input);
  background: var(--surface);
  color: var(--text-secondary);
  border-radius: 10px;
  width: 20px;
  height: 20px;
  cursor: pointer;
  font-size: 13px;
  line-height: 17px;
  padding: 0;
}
.x:hover {
  border-color: var(--accent);
  color: var(--accent-dark);
}
.sh-stats {
  display: flex;
  gap: 6px;
  align-items: baseline;
  font-size: 13px;
  color: var(--text-secondary);
  white-space: nowrap;
}
.sh-stats b {
  color: var(--text);
}
.sh-stats .warm {
  color: #9a3a26;
}
.sh-synced {
  font-size: 11.5px;
  color: var(--text-secondary);
  white-space: nowrap;
}
.link-btn {
  border: none;
  background: none;
  padding: 0;
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.sh-spacer {
  flex: 1;
}
.add {
  flex: none;
  border: 1px dashed #9db8ee;
  background: transparent;
  color: var(--accent-dark);
  border-radius: 12px;
  padding: 1px 10px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.add:hover {
  background: #f3f7ff;
}
</style>
