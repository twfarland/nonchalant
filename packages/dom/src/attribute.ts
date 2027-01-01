// Attribute writes: plain values, properties, bindings, and handlers, with the
// attribute-level injection routes closed (javascript: URLs dropped, including
// through an SVG animation's values; srcdoc refused; on* takes only
// functions). Names are compared lowercased, since an HTML element's
// setAttribute lowercases them. Writes are skipped when the DOM already holds
// the value, so a binding that re-runs costs a read, not a write.

import { binding, rebind, unbind } from '@nonchalant/core'
import type { VNode } from '@nonchalant/core'
import type { ElItem } from './element.ts'
import { setHandler } from './events.ts'
import { lint, warn } from './report.ts'

const HTML_NS = 'http://www.w3.org/1999/xhtml'

export const SPECIAL_ATTRS = new Set(['key', 'exit', 'ns'])
// interactive state lives on the property, not the attribute, and is applied
// after children: a <select>'s value can only match options that already exist
export const PROP_ATTRS = new Set(['value', 'checked', 'selected'])
// navigating to a javascript: URL runs it
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href'])
// <animate attributeName="href" to="javascript:…"> writes the URL after the
// href check; attributeName may arrive later or be rebound, so these are
// checked whatever it names (a javascript: URL is never a valid animated value
// of anything else)
const ANIMATION_TAGS = new Set(['animate', 'set'])
const ANIMATION_VALUES = new Set(['to', 'from', 'by', 'values'])

// browsers strip whitespace and control characters before reading the scheme
const IGNORED_IN_SCHEME = /[\0-\x20]/g
const JAVASCRIPT_SCHEME = /^javascript:/i

/** Whether navigating to `v` would run script, read the way a browser reads the scheme. */
export const isJavascriptUrl = (v: unknown): boolean =>
  JAVASCRIPT_SCHEME.test(String(v).replace(IGNORED_IN_SCHEME, ''))

/** The attribute text for a value; null means absent. */
export function attrText(name: string, v: unknown): string | null {
  // aria-* takes enumerated strings, not HTML boolean presence: aria-pressed
  // must read "false", and an absent one means "not a toggle" instead
  if (typeof v === 'boolean' && name.startsWith('aria-')) return String(v)
  return v === null || v === undefined || v === false ? null : v === true ? '' : String(v)
}

/** Whether `v` in attribute `lower` (lowercased) of `el` would be a javascript: URL. */
function scriptUrl(el: Element, lower: string, v: unknown): boolean {
  if (URL_ATTRS.has(lower)) return isJavascriptUrl(v)
  if (!ANIMATION_VALUES.has(lower) || !ANIMATION_TAGS.has(el.localName)) return false
  return lower === 'values' ? String(v).split(';').some(isJavascriptUrl) : isJavascriptUrl(v)
}

function setProp(el: Element, name: string, v: unknown): void {
  const props = el as unknown as Record<string, unknown>
  const cur = props[name]
  if (v === null || v === undefined) {
    // input.value = undefined would read "undefined"; progress.value = undefined throws
    if (typeof cur === 'string') v = ''
    else if (typeof cur === 'boolean') v = false
    else {
      if (el.hasAttribute(name)) el.removeAttribute(name)
      return
    }
  } else if (typeof cur === 'string') v = String(v)
  if (cur !== v) props[name] = v
}

export function setAttrValue(el: Element, name: string, v: unknown): void {
  const lower = name.toLowerCase()
  // SVG and MathML attribute names are case-sensitive (viewBox); HTML's are not
  if (el.namespaceURI === HTML_NS) name = lower
  if (PROP_ATTRS.has(name) && name in el) return setProp(el, name, v)
  if (lower === 'srcdoc' && v !== null && v !== undefined && v !== false) {
    lint('blocked srcdoc: the browser parses it as markup')
    v = null
  } else if (scriptUrl(el, lower, v)) {
    lint(`blocked a javascript: URL in ${name}`)
    v = null
  }
  if (typeof v === 'object' && v !== null) lint(`${name} was given an object, not a string`)
  const s = attrText(name, v)
  if (s === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name)
  } else if (el.getAttribute(name) !== s) el.setAttribute(name, s)
}

/** setAttrValue, with a write the DOM rejects (an invalid name, a typed property) reported instead of thrown. */
function writeAttr(el: Element, name: string, v: unknown): void {
  try {
    setAttrValue(el, name, v)
  } catch (e) {
    warn(`attribute "${name}" could not be written`, e)
  }
}

const attrBody = (el: Element, name: string, read: () => unknown) => (): void => {
  let value: unknown
  try {
    value = read()
  } catch (e) {
    warn(`attribute "${name}" threw; keeping previous content`, e)
    return
  }
  writeAttr(el, name, value)
}

/**
 * Apply one attribute value, replacing whatever was bound under that name. A
 * binding replaced by another binding keeps its effect and never passes
 * through null: the new body's first value lands over the old one, and only
 * if it differs.
 */
export function applyAttr(item: ElItem, name: string, v: unknown): void {
  if (SPECIAL_ATTRS.has(name)) return
  const el = item.el
  const on = name.toLowerCase().startsWith('on')
  const bound = item.fx.get(name)
  if (!on && typeof v === 'function') {
    // reactive binding: thunk or process — same shape, same handling
    const body = attrBody(el, name, v as () => unknown)
    if (bound !== undefined) rebind(bound, body)
    else item.fx.set(name, binding(body))
    return
  }
  if (bound !== undefined) {
    unbind(bound)
    item.fx.delete(name)
  }
  if (on) setHandler(el, name, v)
  else writeAttr(el, name, v)
}

/**
 * One pass of an attribute diff over either the property attributes or the
 * rest: names gone from `next` are cleared, names whose value is a different
 * reference are re-applied, and the same reference (the same binding function
 * included) is left alone.
 */
export function patchAttrs(item: ElItem, prev: VNode['attrs'], next: VNode['attrs'], props: boolean): void {
  for (const name of Object.keys(prev)) {
    if (PROP_ATTRS.has(name.toLowerCase()) === props && !(name in next)) applyAttr(item, name, null)
  }
  for (const name of Object.keys(next)) {
    if (PROP_ATTRS.has(name.toLowerCase()) === props && next[name] !== prev[name]) applyAttr(item, name, next[name])
  }
}
