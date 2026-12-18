<script setup>
// The sender in scope, list by list: messages, detection mix, and two reply
// rugs per list — "Replied to" (the messages this sender's replies on that
// list point at) and "Reply from" (other senders' replies to this sender's
// messages there). Opened from the sender chip strip; clicking a row puts that
// list in scope beside the sender.
//
// Data: GET /api/summary?person|address        (by_list: counts and mixes)
//       GET /api/senders/reply-rugs?person|address (the two rugs per list)
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { get } from '../api'
import { fmtInt } from '../lib/format'
import { rugBucket } from '../lib/labels'
import { useFiltersStore } from '../stores/filters'
import MixBar from './MixBar.vue'
import TimelineRug from './TimelineRug.vue'

const filters = useFiltersStore()
const route = useRoute()
const router = useRouter()

const params = computed(() =>
  filters.person ? { person: filters.person } : filters.address ? { address: filters.address } : null,
)

const summary = ref(null)
const replyRugs = ref({}) // list name -> {repliedTo: [point], replyFrom: [point]}
const loading = ref(false)
const error = ref('')

// One timeline point per message: its prediction bucket — or the too-short
// gate — at the message's place on the time axis.
function rugPoint(m) {
  return {
    id: m.id,
    t: Date.parse(m.date),
    bucket: rugBucket(m.prediction_short || m.label || null, m.extraction_status === 'too_short'),
    subject: m.subject || '(no subject)',
  }
}

let token = 0
async function load() {
  const p = params.value
  if (!p) return
  const mine = ++token
  loading.value = true
  error.value = ''
  try {
    const [s, rugs] = await Promise.all([get('/summary', p), get('/senders/reply-rugs', p)])
    if (mine !== token) return
    summary.value = s
    const byList = {}
    for (const entry of rugs?.by_list || []) {
      byList[entry.list] = {
        repliedTo: (entry.replied_to || []).map(rugPoint),
        replyFrom: (entry.reply_from || []).map(rugPoint),
      }
    }
    replyRugs.value = byList
  } catch (err) {
    if (mine === token) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (mine === token) loading.value = false
  }
}

onMounted(load)
watch(() => JSON.stringify(params.value), load)

const rows = computed(() =>
  (summary.value?.by_list || []).map((r) => ({
    list: r.list,
    count: fmtInt(r.count),
    counts: r.label_counts || {},
    tooShort: r.too_short_count || 0,
    repliedTo: replyRugs.value[r.list]?.repliedTo || [],
    replyFrom: replyRugs.value[r.list]?.replyFrom || [],
  })),
)

function openMessage(id) {
  router.push({ path: `/messages/${id}`, query: route.query })
}

// A binned rug column: that list and the bin's date span (the sender stays).
function applyRange(list, range) {
  filters.patch({ list, date_from: range.from, date_to: range.to })
}
</script>

<template>
  <div class="sa">
    <div v-if="loading && !summary" class="sa-status">loading…</div>
    <div v-else-if="error" class="sa-status sa-error">{{ error }}</div>
    <template v-else>
      <div class="sa-head">
        <span>List</span>
        <span style="text-align: right;">Msgs</span>
        <span>Analysis</span>
        <span>Replied to</span>
        <span>Reply from</span>
      </div>
      <div
        v-for="r in rows"
        :key="r.list"
        class="sa-row"
        title="Add this list to the scope"
        @click="filters.setFilter('list', r.list)"
      >
        <span class="sa-name">{{ r.list }}</span>
        <span class="sa-count">{{ r.count }}</span>
        <MixBar :counts="r.counts" :too-short="r.tooShort" :height="9" />
        <span v-if="!r.repliedTo.length" class="sa-none">—</span>
        <TimelineRug
          v-else
          :points="r.repliedTo"
          :height="14"
          @open="openMessage"
          @range="(rg) => applyRange(r.list, rg)"
        />
        <span v-if="!r.replyFrom.length" class="sa-none">—</span>
        <TimelineRug
          v-else
          :points="r.replyFrom"
          :height="14"
          @open="openMessage"
          @range="(rg) => applyRange(r.list, rg)"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.sa {
  padding: 4px 12px 8px;
}
.sa-status {
  font-size: 11.5px;
  color: var(--text-muted);
  padding: 6px 0;
}
.sa-error {
  color: var(--danger);
}
.sa-head,
.sa-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px 120px minmax(120px, 1.2fr) minmax(120px, 1.2fr);
  gap: 10px;
  align-items: center;
}
.sa-head {
  position: sticky;
  top: 0;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  padding: 2px 0;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}
.sa-row {
  border-bottom: 1px solid var(--border-row);
  cursor: pointer;
  padding: 3px 0;
  font-size: 11.5px;
}
.sa-row:hover {
  background: var(--hover-row);
}
.sa-name {
  font-family: var(--mono);
  font-weight: 500;
  color: var(--text-name);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sa-row:hover .sa-name {
  color: var(--accent);
}
.sa-count {
  text-align: right;
  font-family: var(--mono);
  color: var(--text-secondary);
}
.sa-none {
  color: var(--text-muted);
  font-family: var(--mono);
}
</style>
