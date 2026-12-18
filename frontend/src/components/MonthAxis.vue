<script setup>
// A month axis over [start, end] (epoch ms), drawn as labels at each shown
// month's first instant. Placed above a TimelineRug (and the thread rows) that
// share the same domain, so a label sits over the columns of its month. Months
// are thinned to every 2nd, 3rd, 6th or 12th as the width demands, keeping the
// labels at least MIN_GAP px apart. Dates are read in UTC, like every other
// date on the dashboard. January (and the first label) carries the year.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

const props = defineProps({
  start: { type: Number, default: null },
  end: { type: Number, default: null },
})

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const MIN_GAP = 52
const STEPS = [1, 2, 3, 6, 12, 24, 60]

const rootEl = ref(null)
const width = ref(0)
let observer = null
onMounted(() => {
  observer = new ResizeObserver((entries) => {
    width.value = entries[0]?.contentRect?.width || 0
  })
  if (rootEl.value) observer.observe(rootEl.value)
})
onBeforeUnmount(() => observer?.disconnect())

const ticks = computed(() => {
  const s = props.start
  const e = props.end
  if (s == null || e == null || !(e > s) || !width.value) return []
  const first = new Date(s)
  let y = first.getUTCFullYear()
  let m = first.getUTCMonth() + 1 // the first whole month inside the domain
  if (m > 11) {
    m = 0
    y += 1
  }
  const months = []
  for (;;) {
    const t = Date.UTC(y, m, 1)
    if (t > e) break
    months.push({ t, y, m })
    m += 1
    if (m > 11) {
      m = 0
      y += 1
    }
  }
  if (!months.length) return []
  const perMonth = (width.value * (30.4 * 86400000)) / (e - s)
  const step = STEPS.find((k) => k * perMonth >= MIN_GAP) || STEPS[STEPS.length - 1]
  const shown = months.filter((mo) => (mo.y * 12 + mo.m) % step === 0)
  return shown.map((mo, i) => ({
    key: mo.t,
    left: ((mo.t - s) / (e - s)) * 100 + '%',
    text:
      mo.m === 0 || i === 0
        ? `${MONTHS[mo.m]} '${String(mo.y).slice(2)}`
        : MONTHS[mo.m],
  }))
})
</script>

<template>
  <div ref="rootEl" class="month-axis" aria-hidden="true">
    <span v-for="t in ticks" :key="t.key" class="month-tick" :style="{ left: t.left }">{{
      t.text
    }}</span>
  </div>
</template>

<style scoped>
.month-axis {
  position: relative;
  height: 14px;
  overflow: hidden;
}
.month-tick {
  position: absolute;
  top: 0;
  padding-left: 3px;
  border-left: 1px solid var(--border);
  font-size: 10px;
  line-height: 14px;
  color: var(--text-secondary);
  font-weight: 400;
  letter-spacing: 0;
  text-transform: none;
  white-space: nowrap;
}
</style>
