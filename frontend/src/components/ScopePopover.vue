<script setup>
// A floating panel anchored under the button that opened it: the scope
// heading's "+ list" / "+ sender" pickers and the chip strip's "+N more" and
// "activity by list". Teleported to <body> so no card clips it; it right- or
// left-aligns to the anchor, stays inside the viewport, and closes on Escape,
// on a press outside it, or when the host clears `open`.
//
// Presses inside the popovers and modals its content opens (each teleported to
// <body> as well) do not count as outside.
import { computed, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  open: { type: Boolean, default: false },
  // The opening button's bounding rect (getBoundingClientRect()).
  anchor: { type: Object, default: null },
  title: { type: String, default: '' },
  width: { type: Number, default: 760 },
  height: { type: Number, default: 420 },
})
const emit = defineEmits(['close'])

const panelEl = ref(null)

// Teleported surfaces opened from inside the panel's content.
const INSIDE = '.add-popover, .rp-overlay, .tlr-tip, .drawer-panel, .drawer-overlay'

const style = computed(() => {
  const r = props.anchor
  const margin = 8
  const w = `min(${props.width}px, calc(100vw - ${2 * margin}px))`
  const h = `min(${props.height}px, calc(100vh - ${(r?.bottom || 0) + 2 * margin}px))`
  if (!r) return { width: w, height: h, top: '80px', left: `${margin}px` }
  // Prefer aligning the panel's right edge with the anchor's right edge.
  const left = `clamp(${margin}px, ${Math.round(r.right - props.width)}px, calc(100vw - ${props.width + margin}px))`
  return { width: w, height: h, top: `${Math.round(r.bottom + 4)}px`, left }
})

function onKey(e) {
  if (e.key === 'Escape') emit('close')
}
function onPress(e) {
  const el = e.target
  if (!panelEl.value || panelEl.value.contains(el)) return
  if (el.closest && el.closest(INSIDE)) return
  emit('close')
}

function bind(on) {
  const fn = on ? document.addEventListener : document.removeEventListener
  fn.call(document, 'keydown', onKey)
  fn.call(document, 'pointerdown', onPress, true)
}
watch(
  () => props.open,
  (open) => bind(open),
)
onBeforeUnmount(() => bind(false))
</script>

<template>
  <Teleport to="body">
    <div v-if="open" ref="panelEl" class="scope-pop" :style="style" role="dialog">
      <div v-if="title" class="scope-pop-head">
        <span class="scope-pop-title">{{ title }}</span>
        <button type="button" class="scope-pop-x" title="Close" @click="emit('close')">✕</button>
      </div>
      <div class="scope-pop-body">
        <slot />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.scope-pop {
  position: fixed;
  z-index: 150;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 10px 30px rgba(15, 18, 22, 0.2);
  overflow: hidden;
}
.scope-pop-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--toolbar);
}
.scope-pop-title {
  font-size: 12px;
  font-weight: 700;
}
.scope-pop-x {
  margin-left: auto;
  border: none;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 12px;
}
.scope-pop-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: auto;
}
/* A pane card dropped into the panel fills it without its own frame. */
.scope-pop-body > :deep(.card) {
  flex: 1;
  min-height: 0;
  border: none;
  border-radius: 0;
  box-shadow: none;
}
</style>
