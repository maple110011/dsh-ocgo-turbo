import test from 'node:test'
import assert from 'node:assert/strict'

const React = {
  createElement: () => null,
  Fragment: Symbol('Fragment'),
  useCallback: fn => fn,
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
}

async function loadClientPlugin() {
  let definition
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(value) { definition = value } } }
  try {
    await import(`../client.js?client-locale-test=${Date.now()}`)
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
  assert.ok(definition?.factory, 'client module registered its factory')
  return definition.factory(name => {
    assert.equal(name, 'react')
    return React
  })
}

function createLocale() {
  const namespaces = new Map()
  return {
    namespaces,
    register(namespace, dictionaries) {
      let locales = namespaces.get(namespace)
      if (locales === undefined) {
        locales = new Map()
        namespaces.set(namespace, locales)
      }
      for (const locale of Object.keys(dictionaries)) {
        if (locales.has(locale)) throw new Error(`locale namespace "${namespace}" already has locale "${locale}"`)
      }
      for (const [locale, entries] of Object.entries(dictionaries)) locales.set(locale, entries)
      return () => {
        for (const [locale, entries] of Object.entries(dictionaries)) {
          if (locales.get(locale) === entries) locales.delete(locale)
        }
      }
    },
    bind() { return key => key },
  }
}

function createContext(locale) {
  const cleanups = []
  return {
    cleanups,
    locale,
    slots: {
      inject(_name, callback) { callback() },
      register() { return () => {} },
    },
    effect(callback) {
      const cleanup = callback()
      cleanups.push(cleanup)
      return cleanup
    },
  }
}

test('客户端 locale 注册随 effect 释放，重复 apply 不再报 already has locale', async () => {
  const plugin = await loadClientPlugin()
  const locale = createLocale()
  const first = createContext(locale)
  plugin.apply(first)
  assert.equal(locale.namespaces.get('ocgo-turbo')?.has('zh'), true)
  assert.equal(locale.namespaces.get('ocgo-turbo')?.has('en'), true)
  for (const cleanup of first.cleanups) cleanup()
  assert.equal(locale.namespaces.get('ocgo-turbo')?.has('zh'), false)
  // 模拟 HMR 卸载后重新 apply：旧字典已释放，不应再抛出重复注册。
  const second = createContext(locale)
  assert.doesNotThrow(() => plugin.apply(second))
  assert.equal(locale.namespaces.get('ocgo-turbo')?.has('zh'), true)
  // 兼容旧版本遗留的未释放字典：复用旧字典继续渲染，而不是让插件页报错。
  const third = createContext(locale)
  assert.doesNotThrow(() => plugin.apply(third))
})
