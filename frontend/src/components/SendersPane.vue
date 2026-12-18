<script setup>
// The "Senders" table: one row per person (a linked address group) or per
// unlinked address, searchable and sortable, with infinite scroll and the ⇄
// link-management popover. A `list` filter narrows the table to senders who
// posted to that list (counts and mix bars scoped to it). Shown in the lower
// band of the nothing-selected screen, in the scope heading's "+ sender"
// picker and behind the list chip strip's "+N more". Clicking a name puts that
// sender in scope; the sender's figures, timeline, threads and per-list
// activity then live in the scope heading, the thread panel and the chip strip.
//
// Hidden entirely in anonymous mode.
//
// Data:   GET /api/senders?q&sort&order&page&list  (paged, appended on scroll)
//         GET /api/persons                    (the "add to existing sender" list)
//         GET /api/persons/suggestions        (same-name unlinked-address groups)
//         GET /api/senders/timelines?persons|addresses&list  (per-sender rugs)
// Mutations: POST/PUT/DELETE /api/persons     (link / rename / detach / unlink)
import { ref, computed, watch, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { get, postJson, putJson, del } from '../api'
import { fmtInt } from '../lib/format'
import { TIMELINE_BUCKETS } from '../lib/labels'
import { useFiltersStore } from '../stores/filters'
import { useUiStore } from '../stores/ui'
import MixBar from './MixBar.vue'
import TimelineRug from './TimelineRug.vue'

const filters = useFiltersStore()
const ui = useUiStore()
const route = useRoute()
const router = useRouter()

// --- fetch state ------------------------------------------------------------
const senders = ref([])
const total = ref(0)
const loading = ref(false)
const page = ref(1)

const q = ref('') // committed search term
const sort = ref('count')
const order = ref('desc')

const persons = ref([]) // [{id, canonical_name, ...}]
const suggestions = ref([]) // [{display_name, address_ids, emails}]

let fetchToken = 0
async function fetchPage(pageNo, append) {
  const token = ++fetchToken
  loading.value = true
  try {
    const params = {
      q: q.value || undefined,
      sort: sort.value,
      order: order.value,
      page: pageNo,
      per_page: 60,
      list: filters.list || undefined,
      // Omitted when off, so the default request is unchanged.
      include_excluded: ui.showAllSenders ? 'true' : undefined,
    }
    const data = await get('/senders', params)
    if (token !== fetchToken) return
    senders.value = append ? senders.value.concat(data.senders || []) : data.senders || []
    total.value = data.total || 0
    page.value = pageNo
    loadHistories(data.senders || [], !append)
  } catch {
    if (token === fetchToken && !append) {
      senders.value = []
      total.value = 0
    }
  } finally {
    if (token === fetchToken) loading.value = false
  }
}

function refresh() {
  fetchPage(1, false)
}
function loadMore() {
  if (loading.value || senders.value.length >= total.value) return
  fetchPage(page.value + 1, true)
}

// --- per-sender history rugs ---------------------------------------------------
// GET /api/senders/timelines returns each sender's dated messages as slim
// [id, t, bucket] points plus the scope's full dated extent — the shared
// x-domain, so every rug in the table places a given month at the same
// position. Fetched per loaded page (only for rows not yet covered), and
// scoped to the list filter exactly as the rows' counts are.
const historyPersons = ref({}) // person id (string) -> [{id, t, bucket}]
const historyAddresses = ref({}) // lower-cased email -> [{id, t, bucket}]
const historyStart = ref(null) // shared domain, epoch ms (null → per-rug extent)
const historyEnd = ref(null)

function historyPoints(entry) {
  return (entry?.points || []).map(([id, t, bucket]) => ({
    id,
    t: t * 1000,
    bucket: TIMELINE_BUCKETS[bucket] || 'unscored',
  }))
}

let historyToken = 0
async function loadHistories(entries, reset) {
  if (reset) {
    // The table was rebuilt (new search/sort/list scope): drop stale points —
    // a list change alters what each rug should show.
    historyToken += 1
    historyPersons.value = {}
    historyAddresses.value = {}
    historyStart.value = null
    historyEnd.value = null
  }
  const token = historyToken
  const personIds = entries
    .filter((e) => e.type === 'person')
    .map((e) => String(e.person_id))
    .filter((id) => !(id in historyPersons.value))
  const emails = entries
    .filter((e) => e.type === 'address')
    .map((e) => (e.emails[0] || '').toLowerCase())
    .filter((em) => em && !(em in historyAddresses.value))
  if (!personIds.length && !emails.length) return
  try {
    const data = await get('/senders/timelines', {
      persons: personIds.join(',') || undefined,
      addresses: emails.join(',') || undefined,
      list: filters.list || undefined,
    })
    if (token !== historyToken) return
    historyStart.value = data?.start != null ? data.start * 1000 : null
    historyEnd.value = data?.end != null ? data.end * 1000 : null
    const persons = { ...historyPersons.value }
    for (const [id, entry] of Object.entries(data?.persons || {})) {
      persons[id] = historyPoints(entry)
    }
    historyPersons.value = persons
    const addrs = { ...historyAddresses.value }
    for (const [email, entry] of Object.entries(data?.addresses || {})) {
      addrs[email] = historyPoints(entry)
    }
    historyAddresses.value = addrs
  } catch {
    // The rugs decorate rows the table already shows; a failed fetch just
    // leaves the bars alone.
  }
}

async function loadPersons() {
  try {
    persons.value = (await get('/persons'))?.persons || []
  } catch {
    persons.value = []
  }
}
async function loadSuggestions() {
  try {
    suggestions.value = (await get('/persons/suggestions'))?.suggestions || []
  } catch {
    suggestions.value = []
  }
}

// A list filter narrows the table to that list's senders.
watch(
  () => filters.list,
  () => refresh(),
)

// "Show all" is applied server-side, so flipping it refetches from page 1.
watch(
  () => ui.showAllSenders,
  () => refresh(),
)

onMounted(() => {
  refresh()
  loadPersons()
  loadSuggestions()
})

function openRugMessage(id) {
  router.push({ path: `/messages/${id}`, query: route.query })
}

const paneSub = computed(() =>
  filters.list
    ? `senders on ${filters.list} · manage address links with ⇄`
    : 'by emails sent · manage address links with ⇄',
)

// --- search (debounced) -----------------------------------------------------
const qLocal = ref('')
let qTimer = null
function setQ(e) {
  qLocal.value = e.target.value
  clearTimeout(qTimer)
  const val = e.target.value
  qTimer = setTimeout(() => {
    q.value = val.trim()
    refresh() // resets to page 1
  }, 250)
}

// --- sorting ----------------------------------------------------------------
function sortName() {
  if (sort.value === 'name') order.value = order.value === 'asc' ? 'desc' : 'asc'
  else {
    sort.value = 'name'
    order.value = 'asc'
  }
  refresh()
}
function sortCount() {
  if (sort.value === 'count') order.value = order.value === 'desc' ? 'asc' : 'desc'
  else {
    sort.value = 'count'
    order.value = 'desc'
  }
  refresh()
}
// By the sender's count of AI + Mixed messages (the API's `ai` sort), highest first.
function sortAi() {
  if (sort.value === 'ai') order.value = order.value === 'desc' ? 'asc' : 'desc'
  else {
    sort.value = 'ai'
    order.value = 'desc'
  }
  refresh()
}
const nameInd = computed(() => (sort.value === 'name' ? (order.value === 'asc' ? ' ▲' : ' ▼') : ''))
const countInd = computed(() => (sort.value === 'count' ? (order.value === 'asc' ? ' ▲' : ' ▼') : ''))
const aiInd = computed(() => (sort.value === 'ai' ? (order.value === 'asc' ? ' ▲' : ' ▼') : ''))

// --- popover ----------------------------------------------------------------
const openPop = ref(null) // row key ('p<id>' | 'a<id>') of the open popover
const assignId = ref('') // selected person id in the "add to existing" select

function keyFor(e) {
  return e.type === 'person' ? 'p' + e.person_id : 'a' + e.address_id
}
function togglePop(key) {
  openPop.value = openPop.value === key ? null : key
  assignId.value = ''
}
function closePop() {
  openPop.value = null
  assignId.value = ''
}

// --- rows -------------------------------------------------------------------
const rows = computed(() => {
  const list = senders.value
  return list.map((e, i) => {
    const key = keyFor(e)
    const isPerson = e.type === 'person'
    // Flip the popover above for rows near the end of the loaded set.
    const up = i > list.length - 5 && list.length > 8
    let sib = null
    if (!isPerson) {
      const sug = suggestions.value.find((s) => (s.address_ids || []).includes(e.address_id))
      if (sug) {
        const others = (sug.emails || []).filter((em) => !e.emails.includes(em))
        sib = {
          count: sug.address_ids.length - 1,
          allIds: sug.address_ids,
          emails: others.join(', '),
        }
      }
    }
    return {
      key,
      entry: e,
      isPerson,
      name: e.name,
      personId: e.person_id,
      addressId: e.address_id,
      linkedNote: isPerson ? '⇄ ' + e.emails.length : '',
      emails: e.emails.join(', '),
      count: fmtInt(e.message_count),
      counts: e.label_counts || {},
      tooShort: e.too_short_count || 0,
      // The history rug's points, once its lazy fetch has covered the row.
      history: isPerson
        ? historyPersons.value[String(e.person_id)] || null
        : historyAddresses.value[(e.emails[0] || '').toLowerCase()] || null,
      // Only ever true while "Show all" is on; the server omits these otherwise.
      excluded: !!e.excluded_from_scoring,
      shared: !!e.shared_address,
      // The server decides when an address is named after itself rather than
      // after any one of its From names, and says so in named_by_address; the
      // threshold lives there alone. Explain it, or the label looks arbitrary.
      nameTitle: e.named_by_address
        ? `${e.emails.join(', ')} — sent under ${e.distinct_from_names} different From names, so the address is shown`
        : e.emails.join(', '),
      linkColor: isPerson ? '#2f6feb' : '#8a929b',
      linkTitle: isPerson ? 'Linked sender — manage addresses' : 'Link this address to a sender',
      popTop: up ? 'auto' : '22px',
      popBottom: up ? '22px' : 'auto',
      chips: isPerson
        ? e.emails.map((email, idx) => ({ email, id: e.address_ids[idx] }))
        : [],
      sib,
    }
  })
})

const empty = computed(() => !loading.value && total.value === 0)
const loadedNote = computed(
  () =>
    `${fmtInt(senders.value.length)} of ${fmtInt(total.value)} loaded` +
    (senders.value.length < total.value ? ' · scroll for more' : ''),
)

function onScroll(e) {
  const el = e.target
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) loadMore()
}

// --- select / filter --------------------------------------------------------
function showSender(row) {
  if (row.isPerson) filters.setFilter('person', String(row.personId))
  else filters.setFilter('address', row.entry.emails[0])
}

// --- mutations --------------------------------------------------------------
async function afterMutation(closePopover) {
  await Promise.all([loadPersons(), loadSuggestions()])
  await fetchPage(1, false) // reset to page 1, preserving q/sort/order
  if (closePopover) closePop()
}

async function renamePerson(row, ev) {
  const v = ev.target.value.trim()
  if (v && v !== row.name) {
    try {
      await putJson('/persons/' + row.personId, { canonical_name: v })
      await afterMutation(false)
    } catch {
      ev.target.value = row.name
    }
  } else {
    ev.target.value = row.name
  }
}

async function detachAddress(row, addressId) {
  await putJson('/persons/' + row.personId, { remove_address_ids: [addressId] })
  await afterMutation(false)
}

async function unlinkPerson(row) {
  if (!confirm('Unlink this sender? Its addresses become independent again.')) return
  await del('/persons/' + row.personId)
  if (String(filters.person) === String(row.personId)) filters.setFilter('person', '')
  await afterMutation(true)
}

async function linkSiblings(row) {
  await postJson('/persons', { canonical_name: row.name, address_ids: row.sib.allIds })
  await afterMutation(true)
}

async function newSender(row) {
  await postJson('/persons', { canonical_name: row.name, address_ids: [row.addressId] })
  await afterMutation(true)
}

async function assignToExisting(row) {
  if (!assignId.value) return
  await putJson('/persons/' + assignId.value, { add_address_ids: [row.addressId] })
  await afterMutation(true)
}
</script>

<template>
  <div class="card">
    <div class="pane-header">
      <span class="pane-title">Senders</span>
      <span class="pane-subtitle">{{ paneSub }}</span>
      <label
        class="show-all"
        title="Show senders whose mail is all auto-generated, and so is never scored, and shared addresses that carry many people's mail"
      >
        <input
          type="checkbox"
          class="show-all-input"
          role="switch"
          :checked="ui.showAllSenders"
          :aria-checked="ui.showAllSenders"
          @change="ui.setShowAllSenders($event.target.checked)"
        />
        <span class="switch" aria-hidden="true"><span class="switch-knob"></span></span>
        <span class="show-all-text">Show All</span>
      </label>
      <span style="flex: 1;"></span>
      <input
        type="search"
        placeholder="search senders…"
        :value="qLocal"
        class="senders-search"
        @input="setQ"
      />
    </div>

    <div class="pane-body senders-scroll" @scroll="onScroll">
      <!-- sticky column header -->
      <div class="senders-head">
        <span class="sortable" @click="sortName">Sender{{ nameInd }}</span>
        <span>Address</span>
        <span class="sortable" style="text-align: right;" @click="sortCount">Emails{{ countInd }}</span>
        <span class="sortable" title="Sort by AI + Mixed count" @click="sortAi"
          >Aggregate analysis{{ aiInd }}</span
        >
        <span style="text-align: right;">Link</span>
      </div>

      <div>
        <div v-for="row in rows" :key="row.key" class="senders-row">
          <span
            class="sender-name"
            :title="row.nameTitle"
            @click="showSender(row)"
            >{{ row.name }} <span class="linked-note">{{ row.linkedNote }}</span></span
          >
          <span class="sender-addr mono" :title="row.emails"
            >{{ row.emails }}
            <span
              v-if="row.excluded"
              class="excluded-tag"
              title="All of this sender's mail is auto-generated, so none of it is scored"
              >excluded</span
            ><span
              v-if="row.shared"
              class="excluded-tag"
              title="A shared address that sends mail written by many different people, so its row describes no single sender. Its messages are still scored."
              >shared</span
            ></span
          >
          <span class="sender-count mono">{{ row.count }}</span>
          <span class="agg-cell">
            <TimelineRug
              v-if="row.history && row.history.length"
              :points="row.history"
              :start="historyStart"
              :end="historyEnd"
              :height="12"
              @open="openRugMessage"
            />
            <MixBar :counts="row.counts" :too-short="row.tooShort" :height="9" />
          </span>
          <span style="text-align: right;">
            <button
              class="link-btn"
              :title="row.linkTitle"
              :style="{ color: row.linkColor }"
              @click="togglePop(row.key)"
            >
              ⇄
            </button>
          </span>

          <!-- popover -->
          <div
            v-if="openPop === row.key"
            class="pop"
            :style="{ top: row.popTop, bottom: row.popBottom }"
          >
            <!-- linked person -->
            <template v-if="row.isPerson">
              <div class="pop-caption">Linked sender · {{ row.chips.length }} addresses</div>
              <input
                type="text"
                class="pop-rename"
                :value="row.name"
                title="Rename sender"
                @blur="(e) => renamePerson(row, e)"
              />
              <div class="pop-chips">
                <span v-for="c in row.chips" :key="c.id" class="pop-chip mono">
                  {{ c.email }}
                  <button class="pop-chip-x" title="Detach address" @click="detachAddress(row, c.id)">
                    ×
                  </button>
                </span>
              </div>
              <button class="pop-danger" @click="unlinkPerson(row)">Unlink all addresses</button>
            </template>

            <!-- unlinked address -->
            <template v-else>
              <div class="pop-caption">Link this address</div>
              <div class="pop-email mono">{{ row.emails }}</div>
              <div v-if="row.sib" class="pop-sib">
                <button class="pop-primary" @click="linkSiblings(row)">
                  Link with {{ row.sib.count }} same-name address{{ row.sib.count > 1 ? 'es' : '' }}
                </button>
                <div class="pop-sib-emails mono">{{ row.sib.emails }}</div>
              </div>
              <div v-if="persons.length" class="pop-assign-row">
                <select
                  class="pop-select"
                  :value="assignId"
                  @change="(e) => (assignId = e.target.value)"
                >
                  <option value="">add to existing sender…</option>
                  <option v-for="p in persons" :key="p.id" :value="String(p.id)">
                    {{ p.canonical_name }}
                  </option>
                </select>
                <button class="pop-primary pop-link-btn" :disabled="!assignId" @click="assignToExisting(row)">
                  Link
                </button>
              </div>
              <button class="pop-secondary" @click="newSender(row)">New sender from this address</button>
            </template>
          </div>
        </div>
      </div>

      <div v-if="empty" class="senders-empty">No senders match this search.</div>
    </div>

    <div class="senders-footer">{{ loadedNote }}</div>

    <!-- click-catcher closes the open popover -->
    <div v-if="openPop" class="pop-catcher" @click="closePop"></div>
  </div>
</template>

<style scoped>
.mono {
  font-family: var(--mono);
}

/* --- "Show All" toggle switch: identical to the Lists pane's control --- */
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
/* Marks a sender none of whose mail is ever scored, or a shared address (only
   visible with "Show all"). */
.excluded-tag {
  margin-left: 5px;
  padding: 0 4px;
  border: 1px solid var(--border);
  border-radius: 3px;
  font-family: var(--font);
  font-size: 9px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.02em;
  color: var(--text-muted);
  vertical-align: middle;
}
.senders-search {
  font-size: 11px;
  height: 21px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 3px;
  width: 150px;
  box-sizing: border-box;
}
.senders-scroll {
  padding: 0 12px 10px;
}

/* --- sticky column header --- */
.senders-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) 58px 150px 34px;
  gap: 6px;
  border-bottom: 1px solid var(--border);
  padding: 8px 0 2px;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  position: sticky;
  top: 0;
  z-index: 5;
  background: var(--surface);
}
.senders-head .sortable {
  cursor: pointer;
}
.senders-head .sortable:hover {
  color: var(--accent);
}

/* --- rows --- */
.senders-row {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) 58px 150px 34px;
  gap: 6px;
  align-items: center;
  border-bottom: 1px solid var(--border-row);
  padding: 3px 0;
  font-size: 11.5px;
}
.senders-row:hover {
  background: var(--hover-row);
}
.sender-name {
  font-weight: 500;
  color: var(--text-name);
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sender-name:hover {
  color: var(--accent);
}
.linked-note {
  color: var(--text-muted);
  font-weight: 400;
  font-size: 10px;
}
.sender-addr {
  color: var(--text-secondary);
  font-size: 10.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sender-count {
  text-align: right;
  color: var(--text-secondary);
}
/* The sender's history rug above the mix bar (the Aggregate analysis cell).
   The rug appears once its lazy fetch covers the row. */
.agg-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.link-btn {
  border: 1px solid var(--border);
  background: var(--surface);
  cursor: pointer;
  font-size: 11px;
  line-height: 1;
  border-radius: 3px;
  padding: 2px 5px;
}
.link-btn:hover {
  border-color: var(--accent);
  color: var(--accent) !important;
}

/* --- popover --- */
.pop {
  position: absolute;
  right: 28px;
  z-index: 30;
  width: 300px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(15, 18, 22, 0.16);
  padding: 9px 10px;
  cursor: default;
}
.pop-caption {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  margin-bottom: 5px;
}
.pop-rename {
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 5px;
  border: 1px solid var(--border);
  border-radius: 3px;
  width: 100%;
  margin-bottom: 6px;
  box-sizing: border-box;
}
.pop-rename:focus {
  border-color: var(--accent);
  outline: none;
}
.pop-chips {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 8px;
}
.pop-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  background: var(--tile);
  border: 1px solid var(--border);
  border-radius: 3px;
  padding: 1px 3px 1px 6px;
  font-size: 10px;
}
.pop-chip-x {
  border: none;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 11px;
  line-height: 1;
  padding: 0 2px;
}
.pop-chip-x:hover {
  color: var(--danger);
}
.pop-danger {
  border: 1px solid #e3c2c2;
  background: none;
  color: var(--danger);
  cursor: pointer;
  font-size: 10px;
  font-weight: 700;
  border-radius: 3px;
  padding: 3px 8px;
}
.pop-email {
  font-size: 10.5px;
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.pop-sib {
  margin-bottom: 8px;
}
.pop-primary {
  font-size: 10.5px;
  font-weight: 700;
  padding: 3px 8px;
  border: none;
  border-radius: 3px;
  background: var(--accent);
  color: #ffffff;
  cursor: pointer;
}
.pop-sib .pop-primary {
  width: 100%;
}
.pop-sib-emails {
  font-size: 10px;
  color: var(--text-muted);
  margin-top: 3px;
}
.pop-assign-row {
  display: flex;
  gap: 5px;
  align-items: center;
  margin-bottom: 6px;
}
.pop-select {
  font-size: 11px;
  height: 24px;
  padding: 0 2px;
  border: 1px solid var(--border-input);
  border-radius: 3px;
  background: var(--surface);
  color: var(--text);
  flex: 1;
  min-width: 0;
}
.pop-link-btn {
  height: 24px;
  padding: 0 8px;
  flex: none;
}
.pop-primary:disabled {
  opacity: 0.5;
  cursor: default;
}
.pop-secondary {
  font-size: 10.5px;
  font-weight: 600;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 3px;
  background: var(--surface);
  cursor: pointer;
}

/* --- empty / footer / catcher --- */
.senders-empty {
  font-size: 10.5px;
  color: var(--text-muted);
  padding: 4px 0;
}
.senders-footer {
  flex: none;
  padding: 3px 12px;
  border-top: 1px solid var(--border);
  background: var(--toolbar);
  font-size: 10.5px;
  color: var(--text-muted);
  font-family: var(--mono);
}
.pop-catcher {
  position: fixed;
  inset: 0;
  z-index: 29;
}
</style>
