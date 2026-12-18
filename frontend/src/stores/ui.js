// Small UI-preference store: "anonymous mode" (hides sender-identifying UI),
// the thread panel's height (threadPanelH, set by its drag handle), the table
// row density, and the Senders pane's "Show all" switch. All are persisted to
// localStorage so the choices survive reloads.
//
// The first three are display-only. showAllSenders is the exception: it is a
// preference in the same sense, but the filtering happens server-side (it sets
// GET /api/senders?include_excluded), so changing it must refetch the pane.

import { defineStore } from 'pinia'

const STORAGE_KEY = 'mail-ai:anonymous'
const SHOW_ALL_SENDERS_KEY = 'mail-ai:showAllSenders'
const THREAD_H_KEY = 'mail-ai:threadPanelH'
const DENSITY_KEY = 'mail-ai:density'

// Clamp bounds for the thread panel's scrolling height, in px.
const THREAD_H_MIN = 90
const THREAD_H_MAX = 900

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

function loadBool(key) {
  try {
    return localStorage.getItem(key) === 'true'
  } catch {
    return false
  }
}

function loadNum(key, fallback, min, max) {
  try {
    const raw = localStorage.getItem(key)
    if (raw == null) return fallback
    return clamp(parseFloat(raw), min, max)
  } catch {
    return fallback
  }
}

function loadDensity() {
  try {
    const raw = localStorage.getItem(DENSITY_KEY)
    return raw === 'comfortable' ? 'comfortable' : 'compact'
  } catch {
    return 'compact'
  }
}

function persist(key, value) {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // Persistence is best-effort; ignore failures (private mode, tests).
  }
}

export const useUiStore = defineStore('ui', {
  state: () => ({
    anonymous: loadBool(STORAGE_KEY),
    threadPanelH: loadNum(THREAD_H_KEY, 260, THREAD_H_MIN, THREAD_H_MAX),
    density: loadDensity(),
    // Off by default: senders who can never be scored are hidden until asked for.
    showAllSenders: loadBool(SHOW_ALL_SENDERS_KEY),
  }),

  actions: {
    setAnonymous(value) {
      this.anonymous = !!value
      persist(STORAGE_KEY, this.anonymous)
    },

    setShowAllSenders(value) {
      this.showAllSenders = !!value
      persist(SHOW_ALL_SENDERS_KEY, this.showAllSenders)
    },

    setThreadPanelH(value) {
      this.threadPanelH = clamp(value, THREAD_H_MIN, THREAD_H_MAX)
      persist(THREAD_H_KEY, this.threadPanelH)
    },

    setDensity(value) {
      this.density = value === 'comfortable' ? 'comfortable' : 'compact'
      persist(DENSITY_KEY, this.density)
    },
  },
})
