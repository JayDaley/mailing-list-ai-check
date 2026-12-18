<script setup>
// The top card: the scope heading over the scope's timeline. With nothing
// selected the timeline is all mail, full width; with a list and/or a sender
// in scope it is the thread panel (the scope's timeline with one row per
// thread beneath it, and the thread list beside).
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { fmtInt } from '../lib/format'
import { useFiltersStore } from '../stores/filters'
import { useScopeStore } from '../stores/scope'
import MonthAxis from './MonthAxis.vue'
import ScopeHeading from './ScopeHeading.vue'
import ThreadPanel from './ThreadPanel.vue'
import TimelineRug from './TimelineRug.vue'

const filters = useFiltersStore()
const scope = useScopeStore()
const route = useRoute()
const router = useRouter()
const panel = ref(null)

function dayMs(iso) {
  if (!iso) return null
  const t = Date.parse(iso.length === 10 ? iso + 'T00:00:00Z' : iso)
  return Number.isFinite(t) ? t : null
}
const winFrom = computed(() => dayMs(filters.date_from))
const winTo = computed(() => dayMs(filters.date_to))
const hasWindow = computed(() => winFrom.value != null || winTo.value != null)

function setWindow(range) {
  filters.patch({ date_from: range.from, date_to: range.to })
}
function openMessage(id) {
  router.push({ path: `/messages/${id}`, query: route.query })
}
</script>

<template>
  <section class="scope-card">
    <ScopeHeading @add-thread="panel?.focusSearch()" />
    <div v-if="scope.kind === 'all'" class="sc-timeline">
      <div class="sc-caption">
        all {{ fmtInt(scope.timeline.points.length) }} messages, oldest → newest · drag to set a
        date window
        <button
          v-if="hasWindow"
          type="button"
          class="sc-link"
          @click="filters.patch({ date_from: '', date_to: '' })"
        >
          clear window
        </button>
        <span v-if="scope.timelineLoading && !scope.timeline.points.length"> · loading…</span>
      </div>
      <MonthAxis :start="scope.domain.start" :end="scope.domain.end" />
      <TimelineRug
        :points="scope.timeline.points"
        :start="scope.domain.start"
        :end="scope.domain.end"
        :height="52"
        brush
        :sel-from="winFrom"
        :sel-to="winTo"
        @open="openMessage"
        @range="setWindow"
        @brush="setWindow"
      />
    </div>
    <ThreadPanel v-else ref="panel" />
  </section>
</template>

<style scoped>
.scope-card {
  flex: none;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 1px 2px rgba(20, 24, 28, 0.05);
  overflow: hidden;
  min-width: 0;
}
.sc-timeline {
  padding: 5px 12px 8px;
}
.sc-caption {
  font-size: 11px;
  color: var(--text-secondary);
  margin-bottom: 2px;
}
.sc-link {
  border: none;
  background: none;
  padding: 0 0 0 4px;
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
</style>
