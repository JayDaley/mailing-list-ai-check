<script setup>
// The single-screen dashboard. One column below the 40px header that adapts to
// the scope (a list, a sender, both, and optionally a thread — see the scope
// store), top to bottom:
//
//   1. ScopeCard — the one-line scope heading with its figures, over the
//      scope's timeline: all mail full width with nothing selected, otherwise
//      the timeline-and-thread panel (user-resizable height).
//   2. With nothing selected: a short band holding the Lists and Senders tables
//      side by side (Lists alone in anonymous mode). With a list or a sender
//      alone: the chip strip one level down (the list's senders or the
//      sender's lists).
//   3. MessagesPane — the messages table, full width, taking the remaining
//      height.
//
// The drawer is driven by the route: `/messages/:id` opens it on that message.
import { computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { useScopeStore } from '../stores/scope'
import { useUiStore } from '../stores/ui'
import ChipStrip from '../components/ChipStrip.vue'
import DetailDrawer from '../components/DetailDrawer.vue'
import ListsPane from '../components/ListsPane.vue'
import MessagesPane from '../components/MessagesPane.vue'
import ScopeCard from '../components/ScopeCard.vue'
import SendersPane from '../components/SendersPane.vue'

const ui = useUiStore()
const scope = useScopeStore()
const route = useRoute()
const router = useRouter()

onMounted(() => scope.start())

// --- drawer wiring ---
const drawerId = computed(() => {
  const raw = route.params.id
  if (raw == null) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
})

function openMessage(id) {
  router.push({ path: `/messages/${id}`, query: route.query })
}

function closeDrawer() {
  router.push({ path: '/', query: route.query })
}
</script>

<template>
  <div class="dashboard-root">
    <div class="dashboard-content">
      <ScopeCard />

      <div v-if="scope.kind === 'all'" class="dashboard-band">
        <div class="band-slot"><ListsPane /></div>
        <div v-if="!ui.anonymous" class="band-slot"><SendersPane /></div>
      </div>
      <ChipStrip v-else-if="scope.kind === 'list' || scope.kind === 'sender'" />

      <div class="messages-slot">
        <MessagesPane @open="openMessage" />
      </div>
    </div>

    <DetailDrawer v-if="drawerId" :message-id="drawerId" @close="closeDrawer" />
  </div>
</template>

<style scoped>
.dashboard-root {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.dashboard-content {
  flex: 1;
  min-height: 0;
  padding: 8px 16px 12px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* The nothing-selected band: compact Lists and Senders tables, each scrolling. */
.dashboard-band {
  flex: none;
  height: 230px;
  display: flex;
  gap: 8px;
}
.band-slot {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
}
/* The messages table takes the rest of the height and never less than enough
   for its header, filter row and a few rows. */
.messages-slot {
  flex: 1;
  min-height: 180px;
  display: flex;
  min-width: 0;
}
</style>
