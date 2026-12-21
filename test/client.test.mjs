/**
 * Browser-half tests for @ybbmm/dsh-session-delete.
 *
 * The bundle is a module-loader side effect, so this test supplies a tiny
 * `window.__ModuleLoader__`, a hook-capable React stand-in and primitive
 * components, then exercises the real registration and dialog code: slot
 * specs, dictionaries, the RPC call shape, error-code localization, the
 * describe-driven mode selection, the confirmation card, the restore and
 * purge follow-ups, the post-delete acknowledgement, and the degraded path
 * where the host ships no UI primitives at all.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const NS = 'ybbmm.dsh-session-delete'
const REQUEST = { sessionId: 'session-a', displayTitle: 'Deploy notes', workspaceId: 'ws-1' }

/** The describe answer of a store that keeps a recoverable trash area. */
const DESCRIBE_TRASH = {
  supported: true,
  mode: 'trash',
  retentionDays: 7,
  canRestore: true,
  canListTrash: true,
  trashCount: 3,
  canLocate: true,
  canDeleteChatFiles: true,
}

/** The describe answer of a store that removes conversations for good. */
const DESCRIBE_PERMANENT = {
  supported: true,
  mode: 'permanent',
  retentionDays: 0,
  canRestore: false,
  canListTrash: false,
  trashCount: 0,
  canLocate: true,
  canDeleteChatFiles: true,
}

/** The describe answer of a store that cannot find a conversation at all. */
const DESCRIBE_UNSUPPORTED = {
  supported: false,
  mode: 'permanent',
  retentionDays: 0,
  canRestore: false,
  canListTrash: false,
  trashCount: 0,
  canLocate: false,
}

/** Every failure code the Host raises, with the copy key it must map to. */
const ERROR_CODES = {
  'client/offline': 'error.offline',
  'session-delete/invalid-request': 'error.invalidRequest',
  'session-delete/not-found': 'error.notFound',
  'session-delete/active': 'error.active',
  'session-delete/unreadable': 'error.unreadable',
  'session-delete/io': 'error.io',
  'session-delete/unsupported-store': 'error.unsupported',
  'session-delete/unsafe-path': 'error.unsafePath',
  'session-delete/trash-unavailable': 'error.trashUnavailable',
  'session-delete/conflict': 'error.conflict',
  'session-delete/files-unsupported': 'error.filesUnsupported',
}

/** The mount whose render is in progress, read by the React stand-in. */
let currentOwner

/** Minimal React stand-in: createElement plus per-mount state and refs. */
function createReact() {
  // React flattens an array passed as a child and hands the children to the
  // component through `props.children`, so the stand-in does both.
  const element = (type, props, ...children) => {
    const merged = { ...(props ?? {}) }
    if (children.length > 0) merged.children = children.length === 1 ? children[0] : children
    return { type, props: merged, children: children.flat() }
  }
  return {
    Fragment: 'Fragment',
    createElement: element,
    useState(initial) {
      const owner = currentOwner
      const index = owner.index
      owner.index += 1
      if (!(index in owner.values)) owner.values[index] = initial
      return [
        owner.values[index],
        (next) => {
          owner.values[index] = typeof next === 'function' ? next(owner.values[index]) : next
          owner.schedule()
        },
      ]
    },
    useRef(initial) {
      const owner = currentOwner
      const index = owner.index
      owner.index += 1
      if (!(index in owner.values)) owner.values[index] = { current: initial }
      return owner.values[index]
    },
    useEffect(effect, deps) {
      const owner = currentOwner
      const index = owner.index
      owner.index += 1
      const previous = owner.values[index]
      const changed =
        previous === undefined ||
        deps === undefined ||
        previous.deps === undefined ||
        deps.length !== previous.deps.length ||
        deps.some((dep, position) => !Object.is(dep, previous.deps[position]))
      owner.values[index] = { deps: deps === undefined ? undefined : [...deps] }
      // Effects run after the render, exactly like the browser does, so the
      // test sees the same order of updates the real dialog has.
      if (changed) owner.effects.push(effect)
    },
  }
}

/**
 * Mount one component function; `tree` reflects the latest render.
 * @param Component - the function component.
 * @param props - its props.
 * @returns the mount handle.
 */
function mount(Component, props) {
  const owner = { index: 0, values: [], tree: undefined, scheduled: false, effects: [] }
  const draw = () => {
    owner.index = 0
    owner.effects = []
    const previous = currentOwner
    currentOwner = owner
    try {
      owner.tree = Component(props)
    } finally {
      currentOwner = previous
    }
    const effects = owner.effects
    owner.effects = []
    for (const effect of effects) effect()
  }
  owner.schedule = () => {
    if (owner.scheduled) return
    owner.scheduled = true
    queueMicrotask(() => {
      owner.scheduled = false
      draw()
    })
  }
  draw()
  return owner
}

let cachedDefinition
let cachedChunkRegistrations = new Map()
let pendingChunkImports = new Map()
const pendingDialogForms = new Set()

/**
 * Load the bundle once (the module loader fires on the first import only).
 * @param options - `primitives: false` loads the bundle without the host's
 *   UI primitives, `primitives: 'partial'` loads it with an incomplete set.
 * @returns the plugin definition plus its React stand-in.
 */
async function loadPlugin(options = {}) {
  if (cachedDefinition === undefined) {
    globalThis.window = {
      __ModuleLoader__: {
        load: (loaded) => {
          if (typeof loaded.chunk === 'string') cachedChunkRegistrations.set(loaded.chunk, loaded)
          else cachedDefinition = loaded
        },
      },
    }
    await import('../client.js')
  }
  assert.ok(cachedDefinition, 'client.js must register itself with the module loader')
  const React = createReact()
  // Primitive components are opaque tags here; the test asserts on elements.
  const primitives = {
    Button: 'Button',
    IconTrashOutlineRegular: 'IconTrashOutlineRegular',
    MenuItemButton: 'MenuItemButton',
    Modal: 'Modal',
    Tooltip: 'Tooltip',
  }
  const chunkRequests = []
  const require = (spec) => {
    if (spec === 'react') return React
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') {
      if (options.primitives === false) throw new Error('dsh-client-ui-primitives is unavailable')
      if (options.primitives === 'partial') return { Button: 'Button' }
      return primitives
    }
    throw new Error(`unexpected require: ${spec}`)
  }
  require.async = async (spec) => {
    chunkRequests.push(spec)
    const chunkFiles = {
      './client.delete-dialog.js': 'client.delete-dialog.js',
      './client.trash-manager.js': 'client.trash-manager.js',
    }
    const fileName = chunkFiles[spec]
    if (fileName === undefined) throw new Error(`unexpected async require: ${spec}`)
    if (options.chunkFailure === true || options.chunkFailure === spec) {
      throw new Error('simulated package-local chunk transport failure: ' + spec)
    }
    if (!cachedChunkRegistrations.has(fileName)) {
      let pending = pendingChunkImports.get(fileName)
      if (pending === undefined) {
        const sourcePath = fileName === 'client.delete-dialog.js'
          ? '../client.delete-dialog.js'
          : '../client.trash-manager.js'
        pending = import(sourcePath).then(() => {
          const registration = cachedChunkRegistrations.get(fileName)
          assert.ok(registration, fileName + ' must register its package-local chunk')
          return registration
        })
        pendingChunkImports.set(fileName, pending)
      }
    }
    const registration = cachedChunkRegistrations.get(fileName) ?? await pendingChunkImports.get(fileName)
    assert.ok(registration, fileName + ' must register its package-local chunk')
    return registration.factory(require)
  }
  return { plugin: cachedDefinition.factory(require), React, chunkRequests }
}

/**
 * Apply the plugin to a fake client context.
 * @param plugin - the plugin object.
 * @param handlers - per-method answers for the fake connection.
 * @returns captured registrations, dictionaries and the fake services.
 */
function applyPlugin(plugin, handlers = {}) {
  const dictionaries = {}
  const registrations = {}
  const generators = {}
  const menuContributions = []
  const services = {
    uiWorkspace: {
      workspaces: {
        list: {
          getSnapshot: () => ({ items: [{ workspaceId: 'ws-1', sessionIds: ['session-a'] }] }),
        },
      },
      startSession: (...args) => {
        services.started = args
      },
    },
    uiSession: { current: { value: { key: 'session-a' } } },
    connection: {
      rpc: {
        call: (...args) => {
          services.rpcCall = args
          services.rpcCalls.push(args)
          const handler = handlers[args[1]]
          if (handler !== undefined) return Promise.resolve(handler(args[2]?.args))
          return Promise.resolve({ ok: true, value: { removed: true, children: [] } })
        },
      },
    },
    rpcCalls: [],
  }
  services.contextMenus = {
    register: (contribution) => {
      menuContributions.push(contribution)
      return () => {
        const index = menuContributions.indexOf(contribution)
        if (index >= 0) menuContributions.splice(index, 1)
      }
    },
  }
  // The shipped client's Session catalog; a restore asks it to re-pull the
  // Host list so the restored summary becomes renderable again.
  services.sessions = {
    refresh: () => {
      services.refreshes += 1
      return Promise.resolve(handlers['sessions/refresh']?.())
    },
  }
  services.refreshes = 0
  const ctx = {
    effect: (run) => run(),
    locale: {
      register: (ns, dicts) => {
        dictionaries[ns] = dicts
        return () => {}
      },
      bind: (ns) => (key) => dictionaries[ns]?.en?.[key] ?? key,
    },
    slots: {
      inject: (name, generator) => {
        generators[name] = generator
      },
      register: (spec, component) => {
        registrations[spec.name] = { spec, component }
        return () => {}
      },
    },
    get: (name) => services[name],
  }
  plugin.apply(ctx)
  for (const [name, generator] of Object.entries(generators)) {
    const iterator = generator()
    const step = iterator.next()
    assert.equal(step.done, false, `${name} must yield its slot registration`)
  }
  return { registrations, dictionaries, services, menuContributions }
}

/** Resolve the Session Delete action from the captured-target context menu. */
function deleteMenuAction(menuContributions, sessionId, displayTitle) {
  const contribution = menuContributions.find((entry) => entry.id === 'ybbmm.dsh-session-delete')
  assert.ok(contribution, 'the structured Session context-menu action must be registered')
  const actions = contribution.resolve({ sessionId, displayTitle }, new AbortController().signal)
  const action = actions.find((entry) => entry.id === 'delete')
  assert.ok(action, 'the Session delete action must be available')
  return action
}

/** Locale function backed by the registered dictionaries. */
function makeT(dictionaries, locale) {
  const table = dictionaries[NS][locale]
  return (key, params) => {
    const template = table[key] ?? key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
  }
}

/**
 * Render the dialog for one request.
 * @param options - the request and the callbacks the dialog is given.
 * @returns the inner form's mount and the pending observable.
 */
function renderDialog(registrations, dictionaries, React, locale, options = {}) {
  const injected = registrations['shell.overlay'].spec.inject()
  const pending = injected.hooks.deleteRequest
  const request = Object.prototype.hasOwnProperty.call(options, 'request') ? options.request : REQUEST
  pending.set(request)
  const trashOpen = injected.hooks.trashManagerOpen
  if (options.openTrashManager === true) registrations['sidebar.footer.action'].spec.inject().openTrashManager()
  else trashOpen.set(options.trashManagerOpen === true ? { opener: options.trashOpener } : null)
  const outer = mount(registrations['shell.overlay'].component, {
    // The slot framework turns these injected observables into selector hooks;
    // this is the test adapter, reading the same snapshots.
    useDeleteRequest: (select) => select(pending.getSnapshot()),
    useTrashManagerOpen: (select) => select(trashOpen.getSnapshot()),
    settleDelete: options.settleDelete ?? (() => {}),
    settleTrashManager: options.settleTrashManager ?? (() => {}),
    confirmDelete: options.confirmDelete ?? injected.confirmDelete,
    confirmDeletePermanently: options.confirmDeletePermanently ?? injected.confirmDeletePermanently,
    restoreSession: options.restoreSession ?? injected.restoreSession,
    purgeSession: options.purgeSession ?? injected.purgeSession,
    describeDeletion: options.describeDeletion ?? (async () => DESCRIBE_TRASH),
    listTrash: options.listTrash ?? injected.listTrash,
    updateTrashCount: options.updateTrashCount ?? injected.updateTrashCount,
    t: makeT(dictionaries, locale),
  })
  assert.ok(outer.tree, 'the dialog entry must render a modal or loading state for a pending request')
  // The entry first renders a safe loading dialog while the package-local UI
  // chunk arrives. Resolve the currently selected component lazily so tests
  // observe the same remount boundary as the browser.
  let inner
  let innerType
  const form = {
    get tree() {
      const element = outer.tree
      const componentName = typeof element?.type === 'function' ? element.type.name : undefined
      // Do not mount the temporary HostDialog loading state. Its props must
      // follow the outer owner until the chunk resolves or fails.
      if (componentName === 'DeleteConfirmForm' || componentName === 'TrashManagerDialog') {
        if (inner === undefined || innerType !== element.type) {
          innerType = element.type
          inner = mount(element.type, element.props)
        }
        pendingDialogForms.delete(form)
        return inner.tree
      }
      return element
    },
  }
  pendingDialogForms.add(form)
  return { form, outer, pending, injected }
}

/** Read the body/footer content supplied through the Host Modal's props. */
function trashManagerText(form) {
  return text(form.tree)
}

/**
 * The dialog element the form renders, whatever implementation is in use.
 * @param form - the inner form's mount.
 * @returns the dialog element.
 */
function dialogElement(form) {
  const tree = form.tree
  const rendered = typeof tree.type === 'function' ? mount(tree.type, tree.props).tree : tree
  // The plain overlay nests the dialog element inside its mask; the host
  // Modal carries the role itself and is returned as it is.
  let found
  walk(rendered, (node) => {
    if (found === undefined && node.props?.role === 'dialog') found = node
  })
  return found ?? rendered
}

/** Flatten one footer node into the controls it holds. */
function flattenFooter(node) {
  if (node === undefined || node === null) return []
  if (Array.isArray(node)) return node.flatMap(flattenFooter)
  if (node.type === 'Fragment') return flattenFooter(node.children)
  if (node.props?.className === 'dshSessionDelete_footer' || node.props?.className === 'dshSessionDelete_modalActions') {
    return flattenFooter(node.children)
  }
  if (node.type === 'span') return [node.children[0]]
  return [node]
}

/** The footer controls of the rendered dialog. */
function footerButtons(form) {
  const dialog = dialogElement(form)
  let footer = dialog.props.footer
  if (footer === undefined) {
    let holder
    walk(dialog, (node) => {
      if (holder === undefined && node.props?.className === 'dshSessionDelete_footer') holder = node
    })
    footer = holder
  }
  return flattenFooter(footer)
}

/** Render one element, mounting it when it names a component. */
function renderElement(element) {
  if (typeof element.type === 'function') return mount(element.type, element.props).tree
  return element
}

/** Walk a rendered tree, calling `visit` for every element. */
function walk(node, visit, seen = new Set()) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, seen)
    return
  }
  if (typeof node !== 'object') return
  if (seen.has(node)) return
  seen.add(node)
  visit(node)
  walk(node.children, visit, seen)
  if (node.props && 'children' in node.props) walk(node.props.children, visit, seen)
}

/** The first element with the given ARIA role, or undefined. */
function findByRole(form, role) {
  let found
  walk(form.tree, (node) => {
    if (found === undefined && node.props?.role === role) found = node
  })
  return found
}

/** The first element of the given tag, or undefined. */
function findByType(form, type) {
  let found
  walk(form.tree, (node) => {
    if (found === undefined && node.type === type) found = node
  })
  return found
}

/** The first element with the given id, or undefined. */
function findById(node, id) {
  let found
  walk(node, (element) => {
    if (found === undefined && element.props?.id === id) found = element
  })
  return found
}

/**
 * Drain the async UI boundary introduced by package-local dialog loading.
 *
 * Opening Trash can schedule two independent promise chains: the module
 * loader registers/materializes client.dialogs.js, then the dialog requests
 * its inventory. Each completed chain schedules a React render in the test
 * adapter, so one timer turn is not enough to observe the committed tree.
 */
async function settle() {
  // Effects start their promise chains after the current render microtask.
  await Promise.resolve()
  // Await the module-registration operation itself, not just an arbitrary
  // number of timer turns.
  if (pendingChunkImports.size > 0) await Promise.allSettled([...pendingChunkImports.values()])
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  // The real React renderer mounts the lazy component as soon as the outer
  // owner commits it. The lightweight test adapter needs that mount made
  // explicit; it then runs the component's own effects (describe/listTrash).
  for (const form of [...pendingDialogForms]) {
    void form.tree
    pendingDialogForms.delete(form)
  }
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Type one exact Session id and return the enabled single-item Purge button. */
async function typeExactPurgeSessionId(form, sessionId) {
  let confirmationInput
  let confirmButton
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Type the full session ID to confirm permanent deletion') {
      confirmationInput = node
    }
    if (node.type === 'Button' && text(node) === 'Permanently delete') confirmButton = node
  })
  assert.ok(confirmationInput, 'single-item Purge must ask for the full Session id')
  assert.ok(confirmButton)
  assert.equal(confirmButton.props.disabled, true, 'Purge stays disabled until the exact id is entered')

  confirmationInput.props.onChange({ target: { value: sessionId + '-wrong' } })
  await settle()
  let stillDisabled
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Permanently delete') stillDisabled = node
  })
  assert.equal(stillDisabled?.props.disabled, true, 'a non-matching id must not enable Purge')

  let currentInput
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Type the full session ID to confirm permanent deletion') {
      currentInput = node
    }
  })
  assert.ok(currentInput)
  currentInput.props.onChange({ target: { value: sessionId } })
  await settle()

  let enabledButton
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Permanently delete') enabledButton = node
  })
  assert.ok(enabledButton)
  assert.equal(enabledButton.props.disabled, false, 'the exact full id enables Purge')
  return enabledButton
}

/** Concatenated text children of one rendered element. */
function text(element) {
  if (typeof element === 'string') return element
  if (element === null || element === undefined) return ''
  const children = element.children ?? []
  return children.map(text).join('')
}

test('registers the structured Session context-menu action, hover button and dialog', async () => {
  const { plugin } = await loadPlugin()
  const { registrations, menuContributions } = applyPlugin(plugin)

  assert.deepEqual(Object.keys(registrations).sort(), [
    'contextMenu.icon',
    'shell.overlay',
    'sidebar.footer.action',
    'sidebar.workspaces.session.row.action',
  ])
  assert.equal(menuContributions.length, 1)
  const contribution = menuContributions[0]
  assert.equal(contribution.id, 'ybbmm.dsh-session-delete')
  assert.equal(contribution.target, 'session')
  assert.equal(contribution.order, 700)
  const action = deleteMenuAction(menuContributions, 'session-a', 'Deploy notes')
  assert.equal(action.label, 'Delete chat')
  assert.equal(action.danger, true)
  assert.equal(action.separatorBefore, true)
  assert.equal(action.afterContent, true)
  assert.equal(action.icon.key, '@ybbmm/dsh-session-delete.delete')
  assert.equal(typeof action.run, 'function')
  assert.equal(registrations['contextMenu.icon'].spec.key, '@ybbmm/dsh-session-delete.delete')
  assert.equal(registrations['sidebar.workspaces.session.row.action'].spec.order, 300)
  for (const name of ['sidebar.workspaces.session.row.action', 'sidebar.footer.action', 'shell.overlay']) {
    assert.equal(registrations[name].spec.locale, NS)
  }
  assert.equal(typeof registrations['sidebar.workspaces.session.row.action'].spec.inject().requestDelete, 'function')
  assert.equal(registrations['sidebar.footer.action'].spec.id, 'ybbmm.dsh-session-delete-trash')
  assert.equal(typeof registrations['sidebar.footer.action'].spec.inject().openTrashManager, 'function')
  assert.equal(typeof registrations['sidebar.footer.action'].spec.inject().describeDeletion, 'function')
  const dialog = registrations['shell.overlay'].spec.inject()
  assert.equal(typeof dialog.settleDelete, 'function')
  assert.equal(typeof dialog.confirmDelete, 'function')
  assert.equal(typeof dialog.restoreSession, 'function')
  assert.equal(typeof dialog.purgeSession, 'function')
  assert.equal(typeof dialog.describeDeletion, 'function')
  assert.equal(typeof dialog.listTrash, 'function')
  assert.equal(typeof dialog.settleTrashManager, 'function')
  assert.equal(typeof dialog.hooks.deleteRequest.subscribe, 'function')
  assert.equal(typeof dialog.hooks.trashManagerOpen.subscribe, 'function')
})

test('publishes the sidebar dependency and the linked project documents', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'))
  assert.match(manifest.description, /explicit permanent-delete confirmation/)
  assert.doesNotMatch(manifest.description, /typed permanent-delete confirmation|输入会话 ID 二次确认永久删除/)
  for (const file of ['CONTRIBUTING.md', 'SECURITY.md', 'docs/**']) {
    assert.ok(manifest.files.includes(file), 'the npm package must include ' + file)
  }
})

test('listTrash calls the Host endpoint through the shared API connection', async () => {
  const { plugin } = await loadPlugin()
  const { registrations, services } = applyPlugin(plugin, {
    'sessionDelete/listTrash': () => ({ ok: true, value: { entries: [] } }),
  })
  const injected = registrations['shell.overlay'].spec.inject()
  const result = await injected.listTrash()

  assert.deepEqual(result, { entries: [] })
  assert.deepEqual(services.rpcCall, ['/api', 'sessionDelete/listTrash', { args: {} }])
})

test('registers identical en/zh dictionaries covering every key the code uses', async () => {
  const { plugin } = await loadPlugin()
  const { dictionaries } = applyPlugin(plugin)
  const zh = dictionaries[NS].zh
  const en = dictionaries[NS].en
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.equal(en['trash.search'], 'Search by name or session ID')
  assert.equal(zh['trash.search'], '按会话名称或 ID 搜索')

  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  // Every dictionary key the source mentions, whether it is looked up
  // directly or through one of the mode tables.
  const used = new Set([...source.matchAll(/['"]((?:menu|actions|dialog|error|trash)\.[A-Za-z.]+)['"]/g)].map((match) => match[1]))
  for (const key of Object.values(ERROR_CODES)) used.add(key)
  for (const key of [
    'error.offline',
    'error.active',
    'error.notFound',
    'error.io',
    'error.unsupported',
    'error.unreadable',
    'error.unknown',
    'dialog.title',
    'dialog.description',
    'dialog.confirm',
    'dialog.pending',
    'dialog.done',
  ]) {
    used.add(key)
  }
  assert.ok(used.size > 0)
  for (const key of used) {
    assert.ok(key in zh, `missing zh copy for "${key}"`)
    assert.ok(key in en, `missing en copy for "${key}"`)
  }
})

test('the sidebar Trash action appears only when the Host supports recoverable Trash', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let opened = 0
  const component = registrations['sidebar.footer.action'].component
  const mounted = mount(component, {
    ...registrations['sidebar.footer.action'].spec.inject(),
    wide: true,
    openTrashManager: () => { opened += 1 },
    describeDeletion: async () => ({ ...DESCRIBE_TRASH, trashCount: 3 }),
    updateTrashCount: () => {},
    useTrashCount: (select) => select(3),
    t: makeT(dictionaries, 'en'),
  })
  await settle()

  const button = findByType(mounted, 'button')
  assert.ok(button)
  assert.equal(button.props['aria-label'], 'Open Trash (3)')
  button.props.onClick()
  assert.equal(opened, 1)

  const unsupported = mount(component, {
    ...registrations['sidebar.footer.action'].spec.inject(),
    wide: true,
    openTrashManager: () => { opened += 1 },
    describeDeletion: async () => DESCRIBE_PERMANENT,
    updateTrashCount: () => {},
    useTrashCount: (select) => select(0),
    t: makeT(dictionaries, 'en'),
  })
  await settle()
  assert.equal(unsupported.tree, null, 'permanent-only stores must not show a dead Trash entry')
})

test('the plain Trash manager restores focus to its opener when closed', async () => {
  const { plugin, React } = await loadPlugin({ primitives: false })
  const { registrations, dictionaries } = applyPlugin(plugin)
  const previousDocument = globalThis.document
  let focusRestored = 0
  const opener = { focus: () => { focusRestored += 1 } }
  globalThis.document = { activeElement: opener, body: {} }
  try {
    const { form } = renderDialog(registrations, dictionaries, React, 'en', {
      request: null,
      openTrashManager: true,
      listTrash: async () => ({ entries: [] }),
    })
    await settle()

    assert.equal(typeof form.tree.props.onClose, 'function')
    form.tree.props.onClose()
    assert.equal(focusRestored, 1, 'closing the fallback Trash manager returns focus to its opener')
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('the Trash manager has modal semantics, traps keyboard focus, and closes on Escape', async () => {
  const { plugin, React } = await loadPlugin({ primitives: false })
  const { registrations, dictionaries } = applyPlugin(plugin)
  let closed = 0
  let openerFocused = 0
  const opener = { focus: () => { openerFocused += 1 } }
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    trashOpener: opener,
    settleTrashManager: () => { closed += 1 },
    listTrash: async () => ({ entries: [] }),
  })
  await settle()

  const dialog = findByRole(form, 'dialog')
  assert.ok(dialog)
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-labelledby'], 'dshSessionDelete_trashTitle')
  assert.equal(dialog.props['aria-describedby'], 'dshSessionDelete_trashDescription')
  assert.ok(findById(form.tree, 'dshSessionDelete_trashTitle'))
  assert.ok(findById(form.tree, 'dshSessionDelete_trashDescription'))

  const outside = {}
  let activeElement = outside
  let firstFocused = 0
  let lastFocused = 0
  let rootFocused = 0
  const first = { focus: () => { firstFocused += 1; activeElement = first } }
  const last = { focus: () => { lastFocused += 1; activeElement = last } }
  const root = {
    ownerDocument: { get activeElement() { return activeElement } },
    querySelectorAll: () => [first, last],
    contains: (target) => target === first || target === last,
    focus: () => { rootFocused += 1 },
  }
  dialog.props.ref.current = root

  let forwardPrevented = false
  dialog.props.onKeyDown({
    key: 'Tab',
    shiftKey: false,
    preventDefault: () => { forwardPrevented = true },
  })
  assert.equal(forwardPrevented, true)
  assert.equal(firstFocused, 1, 'Tab from outside the overlay returns focus to its first control')

  let reversePrevented = false
  dialog.props.onKeyDown({
    key: 'Tab',
    shiftKey: true,
    preventDefault: () => { reversePrevented = true },
  })
  assert.equal(reversePrevented, true)
  assert.equal(lastFocused, 1, 'Shift+Tab from the first control wraps to the last control')

  root.querySelectorAll = () => []
  let emptyPrevented = false
  dialog.props.onKeyDown({
    key: 'Tab',
    preventDefault: () => { emptyPrevented = true },
  })
  assert.equal(emptyPrevented, true)
  assert.equal(rootFocused, 1, 'focus stays on the dialog when every control is temporarily disabled')

  let escapePrevented = false
  let escapeStopped = false
  dialog.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => { escapePrevented = true },
    stopPropagation: () => { escapeStopped = true },
  })
  assert.equal(escapePrevented, true)
  assert.equal(escapeStopped, true)
  assert.equal(closed, 1, 'Escape closes the idle Trash manager')
  assert.equal(openerFocused, 1, 'closing returns focus to the sidebar opener')
})

test('Escape cannot close the Trash manager while a Host restore is in flight', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let resolveRestore
  let restored = false
  let closed = 0
  let openerFocused = 0
  const opener = { focus: () => { openerFocused += 1 } }
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    trashOpener: opener,
    settleTrashManager: () => { closed += 1 },
    listTrash: async () => ({
      entries: restored ? [] : [{ trashId: 'trash-a', sessionId: 'session-a' }],
    }),
    restoreSession: () => new Promise((resolve) => {
      resolveRestore = () => {
        restored = true
        resolve({ sessionId: 'session-a', restored: true, reattached: true })
      }
    }),
  })
  await settle()

  let restoreButton
  walk(form.tree, (node) => {
    if (restoreButton === undefined && node.type === 'Button' && text(node) === 'Restore') restoreButton = node
  })
  assert.ok(restoreButton)
  restoreButton.props.onClick()
  await settle()

  const busyDialog = findByRole(form, 'dialog')
  assert.ok(busyDialog)
  let prevented = false
  let stopped = false
  busyDialog.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => { prevented = true },
    stopPropagation: () => { stopped = true },
  })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.equal(closed, 0, 'Escape must not dismiss the manager while the Host mutation is in flight')
  assert.equal(openerFocused, 0)

  resolveRestore()
  await settle()

  const idleDialog = findByRole(form, 'dialog')
  idleDialog.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => {},
    stopPropagation: () => {},
  })
  assert.equal(closed, 1, 'Escape closes the manager after the Host mutation settles')
  assert.equal(openerFocused, 1, 'focus returns to the sidebar opener after the safe close')
})

test('the Trash manager lists sessions without exposing filesystem paths', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: [{
        trashId: 'trash-a',
        sessionId: 'session-a',
        displayTitle: 'Deploy notes',
        deletedAt: '2026-11-25T10:00:00.000Z',
        originalPath: 'C:\\private\\workspace\\session-a',
      }],
    }),
  })
  await settle()

  const managerText = trashManagerText(form)
  assert.match(managerText, /Trash/)
  assert.match(managerText, /Deploy notes/)
  assert.doesNotMatch(managerText, /session-a/)
  assert.match(managerText, /Deleted/)
  assert.match(managerText, /Eligible for cleanup:/)
  let expiryElement
  walk(form.tree, (node) => {
    if (expiryElement === undefined && node.props?.className === 'dshSessionDelete_trashExpiry') {
      expiryElement = node
    }
  })
  assert.ok(expiryElement)
  assert.equal(expiryElement.props.dateTime, '2026-12-02T10:00:00.000Z')
  assert.doesNotMatch(managerText, /private.*workspace/)
  assert.match(managerText, /Restore/)
  assert.match(managerText, /Delete permanently/)
})

test('the Trash manager handles retention dates beyond the JavaScript Date range', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    describeDeletion: async () => ({ ...DESCRIBE_TRASH, retentionDays: 1 }),
    listTrash: async () => ({
      entries: [{
        trashId: 'trash-extreme-date',
        sessionId: 'session-extreme-date',
        displayTitle: 'Extreme timestamp',
        deletedAt: '+275760-09-13T00:00:00.000Z',
      }],
    }),
  })
  await settle()
  await settle()

  const managerText = trashManagerText(form)
  assert.match(managerText, /Extreme timestamp/)
  assert.match(managerText, /Cleanup date unavailable/)
  let expiryElement
  walk(form.tree, (node) => {
    if (expiryElement === undefined && node.props?.className === 'dshSessionDelete_trashExpiry') {
      expiryElement = node
    }
  })
  assert.ok(expiryElement)
  assert.equal(expiryElement.props.dateTime, undefined)
})

test('the Trash manager does not announce restore success for an invalid Host outcome', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: [{ trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' }],
    }),
    restoreSession: async () => ({ sessionId: 'session-a', restored: false }),
  })
  await settle()

  let restoreButton
  walk(form.tree, (node) => {
    if (restoreButton === undefined && node.type === 'Button' && text(node) === 'Restore') restoreButton = node
  })
  assert.ok(restoreButton)
  restoreButton.props.onClick()
  await settle()

  const managerText = trashManagerText(form)
  assert.match(managerText, /could not be completed/i)
  assert.doesNotMatch(managerText, /The conversation was restored/)
  assert.match(managerText, /session-a/, 'the entry remains available for a safe retry')
})

test('the Trash manager dispatches Restore only once for rapid repeated clicks', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let attempts = 0
  let resolveRestore
  const pendingRestore = new Promise((resolve) => { resolveRestore = resolve })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: [{ trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' }],
    }),
    restoreSession: () => {
      attempts += 1
      return pendingRestore
    },
  })
  await settle()

  let restoreButton
  walk(form.tree, (node) => {
    if (restoreButton === undefined && node.type === 'Button' && text(node) === 'Restore') restoreButton = node
  })
  assert.ok(restoreButton)
  restoreButton.props.onClick()
  restoreButton.props.onClick()
  await settle()

  assert.equal(attempts, 1, 'the synchronous action lock prevents a second Host request')
  resolveRestore({ sessionId: 'session-a', restored: true, reattached: true })
  await settle()
})

test('the Trash manager restores an entry and reloads its listing', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let listed = true
  const restored = []
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: listed ? [{ trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' }] : [],
    }),
    restoreSession: async (sessionId) => {
      restored.push(sessionId)
      listed = false
      return { sessionId, restored: true, reattached: true }
    },
  })
  await settle()

  let restoreButton
  walk(form.tree, (node) => {
    if (restoreButton === undefined && node.type === 'Button' && text(node) === 'Restore') restoreButton = node
  })
  assert.ok(restoreButton)
  restoreButton.props.onClick()
  await settle()

  assert.deepEqual(restored, ['session-a'])
  assert.match(trashManagerText(form), /The conversation was restored/)
  assert.match(trashManagerText(form), /Trash is empty/)
})


test('the Trash manager restores all selected visible entries in order', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const restored = []
  const entries = [
    { trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' },
    { trashId: 'trash-b', sessionId: 'session-b', deletedAt: '2026-11-25T11:00:00.000Z' },
  ]
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({ entries: entries.filter((entry) => !restored.includes(entry.sessionId)) }),
    restoreSession: async (sessionId) => {
      restored.push(sessionId)
      return { sessionId, restored: true, reattached: true }
    },
  })
  await settle()

  let selectVisible
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Select visible') selectVisible = node
  })
  assert.ok(selectVisible)
  selectVisible.props.onChange({ target: { checked: true } })
  await settle()

  let restoreSelected
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Restore selected (2)') restoreSelected = node
  })
  assert.ok(restoreSelected)
  restoreSelected.props.onClick()
  await settle()

  assert.deepEqual(restored, ['session-a', 'session-b'])
  assert.match(trashManagerText(form), /2 conversations restored/)
  assert.match(trashManagerText(form), /Trash is empty/)
})


test('bulk restore keeps partial reattachments selected so they can be finished', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let restoreAttempts = 0
  let finished = false
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: finished ? [] : [{
        trashId: 'trash-a',
        sessionId: 'session-a',
        restoreState: restoreAttempts > 0 ? 'accounting-pending' : undefined,
      }],
    }),
    restoreSession: async (sessionId) => {
      restoreAttempts += 1
      if (restoreAttempts === 1) {
        return { sessionId, restored: true, reattached: false, needsRestart: true }
      }
      finished = true
      return { sessionId, restored: true, reattached: true }
    },
  })
  await settle()

  let selectVisible
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Select visible') selectVisible = node
  })
  assert.ok(selectVisible)
  selectVisible.props.onChange({ target: { checked: true } })
  await settle()

  let restoreSelected
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Restore selected (1)') restoreSelected = node
  })
  assert.ok(restoreSelected)
  restoreSelected.props.onClick()
  await settle()

  assert.match(trashManagerText(form), /need a Harness restart/)
  assert.match(trashManagerText(form), /1 selected/)

  restoreSelected = undefined
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Restore selected (1)') restoreSelected = node
  })
  assert.ok(restoreSelected, 'partial restore remains selected for a retry')
  restoreSelected.props.onClick()
  await settle()

  assert.equal(restoreAttempts, 2)
  assert.match(trashManagerText(form), /1 conversations restored/)
  assert.match(trashManagerText(form), /Trash is empty/)
})

test('bulk permanent deletion needs a separate final confirmation', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const purged = []
  const entry = { trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' }
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({ entries: purged.length > 0 ? [] : [entry] }),
    purgeSession: async (sessionId) => {
      purged.push(sessionId)
      return { sessionId, purged: true }
    },
  })
  await settle()

  let selectVisible
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Select visible') selectVisible = node
  })
  assert.ok(selectVisible)
  selectVisible.props.onChange({ target: { checked: true } })
  await settle()

  let purgeSelected
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Permanently delete selected (1)') purgeSelected = node
  })
  assert.ok(purgeSelected)
  purgeSelected.props.onClick()
  await settle()

  assert.deepEqual(purged, [], 'the first bulk-delete action only opens the confirmation')
  assert.match(trashManagerText(form), /Permanently delete 1 selected conversations/)
  let confirm
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Permanently delete 1') confirm = node
  })
  assert.ok(confirm)
  confirm.props.onClick()
  await settle()

  assert.deepEqual(purged, ['session-a'])
  assert.match(trashManagerText(form), /1 conversations permanently deleted/)
})


test('bulk permanent deletion excludes accounting-pending entries', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const purged = []
  const entries = [
    { trashId: 'trash-pending', sessionId: 'session-pending', restoreState: 'accounting-pending' },
    { trashId: 'trash-ready', sessionId: 'session-ready' },
  ]
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: entries.filter((entry) => !purged.includes(entry.sessionId)),
    }),
    purgeSession: async (sessionId) => {
      purged.push(sessionId)
      return { sessionId, purged: true }
    },
  })
  await settle()

  let selectVisible
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Select visible') selectVisible = node
  })
  assert.ok(selectVisible)
  selectVisible.props.onChange({ target: { checked: true } })
  await settle()

  let purgeSelected
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Permanently delete selected (1)') purgeSelected = node
  })
  assert.ok(purgeSelected, 'only the entry with completed workspace accounting is eligible')
  purgeSelected.props.onClick()
  await settle()

  let confirm
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Permanently delete 1') confirm = node
  })
  assert.ok(confirm)
  confirm.props.onClick()
  await settle()

  assert.deepEqual(purged, ['session-ready'])
  assert.match(trashManagerText(form), /session-pending/)
  assert.match(trashManagerText(form), /1 selected/)
})


test('bulk actions stop after the current Host operation and retain unprocessed entries', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const restored = []
  let resolveFirst
  const firstRestore = new Promise((resolve) => { resolveFirst = resolve })
  const entries = [
    { trashId: 'trash-a', sessionId: 'session-a' },
    { trashId: 'trash-b', sessionId: 'session-b' },
  ]
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: entries.filter((entry) => !restored.includes(entry.sessionId)),
    }),
    restoreSession: (sessionId) => {
      restored.push(sessionId)
      return sessionId === 'session-a'
        ? firstRestore.then(() => ({ sessionId, restored: true, reattached: true }))
        : Promise.resolve({ sessionId, restored: true, reattached: true })
    },
  })
  await settle()

  let selectVisible
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Select visible') selectVisible = node
  })
  assert.ok(selectVisible)
  selectVisible.props.onChange({ target: { checked: true } })
  await settle()

  let restoreSelected
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Restore selected (2)') restoreSelected = node
  })
  assert.ok(restoreSelected)
  restoreSelected.props.onClick()
  await settle()
  assert.deepEqual(restored, ['session-a'])

  let searchInput
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props.type === 'search') searchInput = node
  })
  assert.ok(searchInput)
  assert.equal(searchInput.props.disabled, true, 'search cannot clear retry selections during a running batch')

  let cancelButton
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Stop after current item') cancelButton = node
  })
  assert.ok(cancelButton)
  cancelButton.props.onClick()
  await settle()
  assert.match(trashManagerText(form), /Stopping after the current item/)

  resolveFirst()
  await settle()

  assert.deepEqual(restored, ['session-a'], 'the second Host operation is never dispatched after cancellation')
  assert.match(trashManagerText(form), /Stopped after 1 successful items; 1 remain selected/)
  assert.match(trashManagerText(form), /session-b/)
  assert.match(trashManagerText(form), /1 selected/)
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props.type === 'search') searchInput = node
  })
  assert.equal(searchInput.props.disabled, false, 'search becomes available again after the batch settles')
})

test('bulk restore does not issue duplicate Host mutations for rapid repeated clicks', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let attempts = 0
  let resolveRestore
  const pendingRestore = new Promise((resolve) => { resolveRestore = resolve })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({ entries: [
      { trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' },
    ] }),
    restoreSession: () => {
      attempts += 1
      return pendingRestore
    },
  })
  await settle()

  let selectVisible
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props['aria-label'] === 'Select visible') selectVisible = node
  })
  assert.ok(selectVisible)
  selectVisible.props.onChange({ target: { checked: true } })
  await settle()

  let restoreSelected
  walk(form.tree, (node) => {
    if (node.type === 'Button' && text(node) === 'Restore selected (1)') restoreSelected = node
  })
  assert.ok(restoreSelected)
  restoreSelected.props.onClick()
  restoreSelected.props.onClick()
  await settle()
  assert.equal(attempts, 1)

  resolveRestore({ sessionId: 'session-a', restored: true, reattached: true })
  await settle()
})

test('single-item permanent purge requires the exact full Session id', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const purged = []
  let listed = true
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: listed ? [{
        trashId: 'trash-a',
        sessionId: 'session-to-purge',
        displayTitle: 'Conversation to remove',
        deletedAt: '2026-11-25T10:00:00.000Z',
      }] : [],
    }),
    purgeSession: async (sessionId) => {
      purged.push(sessionId)
      listed = false
      return { sessionId, purged: true }
    },
  })
  await settle()

  let purgeButton
  walk(form.tree, (node) => {
    if (purgeButton === undefined && node.type === 'Button' && text(node) === 'Delete permanently') purgeButton = node
  })
  assert.ok(purgeButton)
  purgeButton.props.onClick()
  await settle()

  assert.match(trashManagerText(form), /Type this full session ID exactly/)
  const confirmButton = await typeExactPurgeSessionId(form, 'session-to-purge')
  confirmButton.props.onClick()
  await settle()

  assert.deepEqual(purged, ['session-to-purge'])
  assert.match(trashManagerText(form), /permanently deleted/i)
})

test('the Trash manager dispatches Purge only once for rapid repeated confirmations', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let attempts = 0
  let resolvePurge
  const pendingPurge = new Promise((resolve) => { resolvePurge = resolve })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: [{ trashId: 'trash-a', sessionId: 'session-to-purge', deletedAt: '2026-11-25T10:00:00.000Z' }],
    }),
    purgeSession: () => {
      attempts += 1
      return pendingPurge
    },
  })
  await settle()

  let purgeButton
  walk(form.tree, (node) => {
    if (purgeButton === undefined && node.type === 'Button' && text(node) === 'Delete permanently') purgeButton = node
  })
  assert.ok(purgeButton)
  purgeButton.props.onClick()
  await settle()

  const confirmButton = await typeExactPurgeSessionId(form, 'session-to-purge')
  confirmButton.props.onClick()
  confirmButton.props.onClick()
  await settle()

  assert.equal(attempts, 1, 'the synchronous action lock prevents duplicate permanent deletion')
  resolvePurge({ sessionId: 'session-to-purge', purged: true })
  await settle()
})

test('the Trash manager does not announce purge success for an invalid Host outcome', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: [{ trashId: 'trash-a', sessionId: 'session-to-purge', deletedAt: '2026-11-25T10:00:00.000Z' }],
    }),
    purgeSession: async () => ({ sessionId: 'session-to-purge', purged: false }),
  })
  await settle()

  let purgeButton
  walk(form.tree, (node) => {
    if (purgeButton === undefined && node.type === 'Button' && text(node) === 'Delete permanently') purgeButton = node
  })
  assert.ok(purgeButton)
  purgeButton.props.onClick()
  await settle()

  const confirmButton = await typeExactPurgeSessionId(form, 'session-to-purge')
  confirmButton.props.onClick()
  await settle()

  const managerText = trashManagerText(form)
  assert.match(managerText, /could not be completed/i)
  assert.doesNotMatch(managerText, /The conversation was permanently deleted/)
  assert.match(managerText, /session-to-purge/, 'the record remains available for verification or retry')
})

test('a failed Trash listing is reported instead of shown as empty', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => { throw new Error('permission denied') },
  })
  await settle()

  const managerText = trashManagerText(form)
  assert.match(managerText, /could not be loaded/i)
  assert.doesNotMatch(managerText, /Trash is empty/)
})

test('a failed Trash refresh clears stale mutations without replacing the last known count', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let reads = 0
  let count = -1
  let failRefresh
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    updateTrashCount: (next) => { count = next },
    listTrash: async () => {
      reads += 1
      if (reads === 2) return new Promise((_, reject) => { failRefresh = reject })
      return { entries: [{ trashId: 'trash-a', sessionId: 'session-a' }] }
    },
  })
  const find = (predicate) => {
    let match
    walk(form.tree, (node) => { if (predicate(node)) match = node })
    return match
  }
  await settle()
  find((node) => node.type === 'input' && node.props['aria-label'] === 'Select visible')
    .props.onChange({ target: { checked: true } })
  await settle()
  assert.match(trashManagerText(form), /Restore selected/)
  const refresh = find((node) => node.type === 'Button' && text(node) === 'Refresh')
  refresh.props.onClick()
  refresh.props.onClick()
  await settle()
  assert.equal(reads, 2)
  failRefresh(new Error('permission denied'))
  await settle()
  assert.match(trashManagerText(form), /could not be loaded/i)
  assert.doesNotMatch(trashManagerText(form), /Restore selected|Delete permanently|Trash is empty/)
  assert.equal(count, 1)
  find((node) => node.type === 'Button' && text(node) === 'Refresh').props.onClick()
  await settle()
  assert.match(trashManagerText(form), /session-a/)
  assert.doesNotMatch(trashManagerText(form), /Restore selected/)
})

test('accounting-pending Trash entries can be finished but not purged', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    listTrash: async () => ({
      entries: [{
        trashId: 'trash-pending',
        sessionId: 'session-pending',
        deletedAt: '2026-11-25T10:00:00.000Z',
        restoreState: 'accounting-pending',
      }],
    }),
  })
  await settle()

  const managerText = trashManagerText(form)
  assert.match(managerText, /finish the workspace reattachment/i)
  assert.match(managerText, /Finish restore/)
  assert.doesNotMatch(managerText, /Delete permanently/)
})

test('a restore refresh updates the sidebar Trash count', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let count = -1
  let listed = true
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    trashManagerOpen: true,
    updateTrashCount: (next) => { count = next },
    listTrash: async () => ({
      entries: listed ? [{ trashId: 'trash-a', sessionId: 'session-a', deletedAt: '2026-11-25T10:00:00.000Z' }] : [],
    }),
    restoreSession: async () => {
      listed = false
      return { restored: true, reattached: true }
    },
  })
  await settle()
  assert.equal(count, 1)

  let restoreButton
  walk(form.tree, (node) => {
    if (restoreButton === undefined && node.type === 'Button' && text(node) === 'Restore') restoreButton = node
  })
  assert.ok(restoreButton)
  restoreButton.props.onClick()
  await settle()
  assert.equal(count, 0)
})

test('the structured Session context-menu action opens confirmation for its captured target', async () => {
  const { plugin } = await loadPlugin()
  const { registrations, menuContributions } = applyPlugin(plugin)
  const action = deleteMenuAction(menuContributions, 'session-a', 'Deploy notes')

  await action.run()
  const pending = registrations['shell.overlay'].spec.inject().hooks.deleteRequest.getSnapshot()
  assert.equal(pending.sessionId, 'session-a')
  assert.equal(pending.displayTitle, 'Deploy notes')
})

test('the hover button is a named, keyboard reachable button', async () => {
  const { plugin } = await loadPlugin()
  const { registrations } = applyPlugin(plugin)
  const requested = []
  const tree = registrations['sidebar.workspaces.session.row.action'].component({
    ...registrations['sidebar.workspaces.session.row.action'].spec.inject(),
    sessionId: 'session-a',
    displayTitle: 'Deploy notes',
    requestDelete: (...args) => requested.push(args),
    t: (key) => key,
  })
  assert.equal(tree.type, 'Tooltip')
  const button = tree.children[0]
  assert.equal(button.type, 'button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props['aria-label'], 'menu.delete')
  assert.notEqual(button.props.tabIndex, -1, 'the hover button must stay keyboard reachable')
  button.props.onClick()
  assert.deepEqual(requested, [['session-a', 'Deploy notes']])
})

test('the dialog asks the host for the deletion mode exactly once', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries, services } = applyPlugin(plugin, {
    'sessionDelete/describe': () => ({ ok: true, value: DESCRIBE_TRASH }),
  })
  const calls = []
  renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async (sessionId) => {
      calls.push(['describe', sessionId])
      return DESCRIBE_TRASH
    },
  })
  await settle()
  assert.deepEqual(calls, [['describe', REQUEST.sessionId]])
  assert.deepEqual(services.rpcCall, undefined, 'the stubbed describe never reaches the host')
})

test('describeDeletion asks the host for the store description', async () => {
  const { plugin } = await loadPlugin()
  const { registrations, services } = applyPlugin(plugin, {
    'sessionDelete/describe': () => ({ ok: true, value: DESCRIBE_TRASH }),
  })
  const info = await registrations['shell.overlay'].spec.inject().describeDeletion('session-capability-target')
  assert.deepEqual(services.rpcCall, [
    '/api',
    'sessionDelete/describe',
    { args: { sessionId: 'session-capability-target' } },
  ])
  assert.equal(info.mode, 'trash')
})

test('trash mode offers a reversible action and names the retention window', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
  })
  await settle()

  const dialog = dialogElement(form)
  assert.match(dialog.props.title, /Trash/)
  assert.match(text(dialog.props.description), /7 days/)
  assert.match(text(findByType(form, 'label')), /Also delete files uploaded or generated in this chat/i)
  const [cancel, confirm, deleteChat] = footerButtons(form)
  assert.equal(text(cancel), 'Cancel')
  assert.equal(text(confirm), 'Move to Trash')
  assert.equal(confirm.props.disabled, false)
  assert.match(confirm.props.className, /trashButton/)
  assert.equal(text(deleteChat), 'Delete chat')
  assert.match(deleteChat.props.className, /deleteChatButton/)
  assert.equal(cancel.props['data-modal-autofocus'], 'true', 'the cancel control receives initial focus')
  assert.equal(cancel.props['data-session-delete-autofocus'], 'true', 'the plain dialog focuses the cancel control')
})

test('the red Delete chat action runs a direct permanent deletion beside Move to Trash', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const calls = []
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDeletePermanently: async (request, deleteFiles) => {
      calls.push({ request, deleteFiles })
      return { removed: true, mode: 'permanent', purged: true, trashed: false, children: [], childrenCount: 0 }
    },
  })
  await settle()

  const [, moveToTrash, deleteChat] = footerButtons(form)
  assert.equal(text(moveToTrash), 'Move to Trash')
  assert.equal(text(deleteChat), 'Delete chat')
  assert.match(deleteChat.props.className, /deleteChatButton/)
  deleteChat.props.onClick()
  await settle()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.sessionId, REQUEST.sessionId)
  assert.equal(calls[0].deleteFiles, false)
  assert.match(text(findByRole(form, 'status')), /Deleted permanently/)
})

test('deletion keeps chat files and does not require an unsupported cleanup toggle', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const calls = []
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => ({ ...DESCRIBE_TRASH, canDeleteChatFiles: false }),
    confirmDelete: async () => {
      calls.push('delete')
      return { removed: true, mode: 'trash', trashed: true, purged: false, children: [] }
    },
  })
  await settle()

  const checkboxes = []
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props?.type === 'checkbox') checkboxes.push(node)
  })
  assert.equal(checkboxes.length, 0, 'unsupported file cleanup must not be offered')
  const retentionNote = findByRole(form, 'note')
  assert.ok(retentionNote, 'the file-retention explanation must be visible')
  assert.equal(retentionNote.props.className, 'dshSessionDelete_fileWarning')
  assert.equal(
    dictionaries[NS].en['dialog.filesRetained'],
    'Uploaded/generated attachments will be kept. This Host cannot safely attribute and delete attachments or workspace files.',
  )

  footerButtons(form)[1].props.onClick()
  await settle()
  assert.deepEqual(calls, ['delete'], 'chat deletion proceeds with file cleanup disabled')
})

test('permanent mode matches the one-step reference confirmation card', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => ({ ...DESCRIBE_PERMANENT, canDeleteChatFiles: false }),
  })
  await settle()

  const dialog = dialogElement(form)
  assert.equal(dialog.props.title, 'Delete chat?')
  assert.match(text(dialog.props.description), /This action cannot be undone/)
  const retentionNote = findByRole(form, 'note')
  assert.ok(retentionNote, 'the file-retention explanation must be visible')
  assert.equal(
    dictionaries[NS].en['dialog.filesRetained'],
    'Uploaded/generated attachments will be kept. This Host cannot safely attribute and delete attachments or workspace files.',
  )
  const [cancel, confirm] = footerButtons(form)
  assert.equal(text(cancel), 'Cancel')
  assert.equal(text(confirm), 'Delete chat')
  assert.equal(confirm.props.disabled, false, 'the final confirmation is a single explicit click')
  const cleanupCheckboxes = []
  walk(form.tree, (node) => {
    if (node.type === 'input' && node.props?.type === 'checkbox') cleanupCheckboxes.push(node)
  })
  assert.equal(cleanupCheckboxes.length, 0, 'the unsupported cleanup control is not rendered')
  assert.match(dialog.props.className, /dshSessionDelete_modalCard/)
})

test('safe file cleanup is localized and opt-in when the Host advertises support', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'zh', {
    describeDeletion: async () => ({ ...DESCRIBE_PERMANENT, canDeleteChatFiles: true }),
  })
  await settle()

  const checkbox = findByType(form, 'input')
  assert.equal(checkbox.props.type, 'checkbox')
  assert.equal(checkbox.props.checked, false, 'file cleanup must be opt-in')
  assert.match(text(findByType(form, 'label')), /同时删除此聊天上传或生成的文件/)
  checkbox.props.onChange({ target: { checked: true } })
  await settle()
  assert.equal(findByType(form, 'input').props.checked, true)
})

test('a trashed conversation is acknowledged and offers restore and purge', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'zh', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({
      sessionId: 'session-a',
      removed: true,
      mode: 'trash',
      trashed: true,
      purged: false,
      children: [],
      childrenCount: 0,
    }),
  })
  await settle()

  footerButtons(form)[1].props.onClick()
  await settle()

  const status = findByRole(form, 'status')
  assert.equal(text(status), '已移入回收站，该对话已从侧栏移除。')
  const labels = footerButtons(form).map((button) => text(button))
  assert.deepEqual(labels, ['关闭', '恢复', '永久删除'])
})

test('restore calls the host and reports the outcome inline', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries, services } = applyPlugin(plugin, {
    'sessionDelete/restore': () => ({ ok: true, value: { sessionId: 'session-a', restored: true, mode: 'trash' } }),
  })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({ mode: 'trash', trashed: true, children: [], childrenCount: 0 }),
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  const restore = footerButtons(form).find((button) => text(button) === 'Restore')
  assert.ok(restore, 'a trashed conversation can be restored')
  restore.props.onClick()
  await settle()

  assert.deepEqual(services.rpcCall, ['/api', 'sessionDelete/restore', { args: { sessionId: 'session-a' } }])
  const statuses = []
  walk(form.tree, (node) => {
    if (node.props?.role === 'status') statuses.push(text(node))
  })
  assert.ok(statuses.includes('The conversation was restored.'))
  const labels = footerButtons(form).map((button) => text(button))
  assert.deepEqual(labels, ['Close'], 'a restored conversation offers nothing but Close')
})

test('restore waits for the session catalog refresh and treats an older host as a full success', async () => {
  const { plugin, React } = await loadPlugin()
  let finishRefresh
  const refreshGate = new Promise((resolve) => { finishRefresh = resolve })
  const { registrations, dictionaries, services } = applyPlugin(plugin, {
    // A host older than 0.4.0 knows nothing about reattachment and says so by
    // leaving the field out; that must read as a completed restore.
    'sessionDelete/restore': () => ({ ok: true, value: { sessionId: 'session-a', restored: true, mode: 'trash' } }),
    'sessions/refresh': () => refreshGate,
  })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({ mode: 'trash', trashed: true, children: [], childrenCount: 0 }),
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  footerButtons(form)
    .find((button) => text(button) === 'Restore')
    .props.onClick()
  await settle()
  await settle()

  assert.equal(services.refreshes, 1, 'the session catalog must be re-pulled after a restore')
  const pendingStatuses = []
  walk(form.tree, (node) => {
    if (node.props?.role === 'status') pendingStatuses.push(text(node))
  })
  assert.equal(pendingStatuses.includes('The conversation was restored.'), false,
    'Restore must remain pending until the catalog refresh settles')
  finishRefresh()
  await settle()
  await settle()
  const statuses = []
  walk(form.tree, (node) => {
    if (node.props?.role === 'status') statuses.push(text(node))
  })
  assert.ok(statuses.includes('The conversation was restored.'))
  assert.equal(findByRole(form, 'alert'), undefined, 'an older host must not be reported as partial')
})

test('a partial restore reports the missing workspace and asks for a restart', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries, services } = applyPlugin(plugin, {
    'sessionDelete/restore': () => ({
      ok: true,
      value: {
        sessionId: 'session-a',
        restored: true,
        mode: 'trash',
        reattached: false,
        needsRestart: true,
        reattachFailures: ['workspace'],
      },
    }),
  })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({ mode: 'trash', trashed: true, children: [], childrenCount: 0 }),
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  footerButtons(form)
    .find((button) => text(button) === 'Restore')
    .props.onClick()
  await settle()
  await settle()

  const alert = findByRole(form, 'alert')
  assert.ok(alert, 'a partial restore must be reported, not silently accepted')
  assert.match(text(alert), /could not be put back in its workspace/)
  assert.match(text(alert), /Restart the Harness/)
  assert.equal(services.refreshes, 1, 'the catalog refresh still runs; only the membership is missing')
  assert.deepEqual(
    footerButtons(form).map((button) => text(button)),
    ['Close'],
    'a partially restored conversation offers nothing but Close',
  )
})

test('a failed restore keeps the conversation trashed and says so', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({ mode: 'trash', trashed: true, children: [], childrenCount: 0 }),
    restoreSession: async () => {
      throw new Error('nope')
    },
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  const restore = footerButtons(form).find((button) => text(button) === 'Restore')
  restore.props.onClick()
  await settle()

  assert.equal(text(findByRole(form, 'alert')), 'The conversation could not be restored.')
  assert.ok(
    footerButtons(form).some((button) => text(button) === 'Restore'),
    'a failed restore stays retryable',
  )
})

test('purge calls the host and reports the outcome inline', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries, services } = applyPlugin(plugin, {
    'sessionDelete/purge': () => ({ ok: true, value: { sessionId: 'session-a', purged: true } }),
  })
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({ mode: 'trash', trashed: true, children: [], childrenCount: 0 }),
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  const purge = footerButtons(form).find((button) => text(button) === 'Delete permanently')
  assert.ok(purge, 'a trashed conversation can be purged for good')
  purge.props.onClick()
  await settle()

  assert.deepEqual(services.rpcCall, ['/api', 'sessionDelete/purge', { args: { sessionId: 'session-a' } }])
  const statuses = []
  walk(form.tree, (node) => {
    if (node.props?.role === 'status') statuses.push(text(node))
  })
  assert.ok(statuses.includes('The conversation was deleted permanently.'))
  assert.deepEqual(
    footerButtons(form).map((button) => text(button)),
    ['Close'],
    'a purged conversation offers nothing but Close',
  )
})

test('the children note counts the forks the host really has', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({
      mode: 'trash',
      trashed: true,
      // The host caps the list it sends; the count beside it is the true one.
      children: ['child-1', 'child-2'],
      childrenCount: 7,
    }),
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  const notes = []
  walk(form.tree, (node) => {
    if (node.props?.className === 'dshSessionDelete_note') notes.push(text(node))
  })
  assert.ok(
    notes.some((note) => note.includes('7 conversation(s)') && !note.includes('2 conversation(s)')),
    `the note must use childrenCount, got ${JSON.stringify(notes)}`,
  )
})

test('a permanently deleted conversation is reported as permanent', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_PERMANENT,
    confirmDelete: async () => ({ mode: 'permanent', trashed: false, purged: true, children: [], childrenCount: 0 }),
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  const statuses = []
  walk(form.tree, (node) => {
    if (node.props?.role === 'status') statuses.push(text(node))
  })
  assert.ok(statuses.includes('Deleted permanently. The conversation is gone from this device.'))
  assert.deepEqual(
    footerButtons(form).map((button) => text(button)),
    ['Close'],
    'a permanent deletion has nothing left to restore or purge',
  )
})

test('a failed capability query fails closed and never calls the delete endpoint', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let deleteCalls = 0
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => {
      throw new Error('Host temporarily unavailable')
    },
    confirmDelete: async () => {
      deleteCalls += 1
      return { mode: 'permanent', trashed: false, purged: true }
    },
  })
  await settle()

  const dialog = dialogElement(form)
  assert.equal(dialog.props.title, 'Could not verify deletion')
  assert.match(text(dialog.props.description), /Reconnect and try again/)
  assert.deepEqual(footerButtons(form).map((button) => text(button)), ['Close'])
  assert.equal(findByType(form, 'input'), undefined)
  assert.equal(deleteCalls, 0, 'a failed capability query never dispatches a destructive request')
})

test('a supported store without a safe locator is also read-only', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let deleteCalls = 0
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => ({ ...DESCRIBE_PERMANENT, canLocate: false }),
    confirmDelete: async () => {
      deleteCalls += 1
      return { mode: 'permanent', trashed: false, purged: true }
    },
  })
  await settle()

  const dialog = dialogElement(form)
  assert.equal(dialog.props.title, 'Delete chat unavailable')
  assert.match(text(dialog.props.description), /cannot verify a safe deletion path/)
  assert.deepEqual(footerButtons(form).map((button) => text(button)), ['Close'])
  assert.equal(deleteCalls, 0)
})

test('an unsupported store offers no destructive action at all', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_UNSUPPORTED,
  })
  await settle()

  const dialog = dialogElement(form)
  assert.equal(dialog.props.title, 'Delete chat unavailable')
  assert.match(text(dialog.props.description), /cannot verify a safe deletion path/)
  assert.deepEqual(footerButtons(form).map((button) => text(button)), ['Close'])
})

test('every host failure code is localized in both locales', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  for (const locale of ['en', 'zh']) {
    for (const [code, key] of Object.entries(ERROR_CODES)) {
      const failure = new Error(`diagnostic text for ${code}`)
      failure.code = code
      const { form } = renderDialog(registrations, dictionaries, React, locale, {
        describeDeletion: async () => DESCRIBE_TRASH,
        confirmDelete: async () => {
          throw failure
        },
      })
      await settle()
      footerButtons(form)[1].props.onClick()
      await settle()

      const alert = findByRole(form, 'alert')
      assert.ok(alert, `${code} must be reported in an alert region`)
      assert.equal(text(alert), dictionaries[NS][locale][key], `${code} must map onto ${key}`)
      assert.notEqual(text(alert), failure.message, 'the host diagnostic must not be user-facing copy')
    }
  }
})

test('a coded failure shows localized copy instead of the host diagnostic', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const failure = new Error('sessionDelete: removing the log of session "x" failed: EBUSY')
  failure.code = 'session-delete/io'
  const { form } = renderDialog(registrations, dictionaries, React, 'zh', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => {
      throw failure
    },
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()

  const alert = findByRole(form, 'alert')
  assert.equal(alert.props.role, 'alert')
  assert.equal(text(alert), '无法从磁盘移除该对话，本次未删除任何内容，请重试。')
  assert.equal(footerButtons(form).length, 3, 'Cancel, Move to Trash and Delete chat remain available for retry')
})

test('an unknown failure falls back to the host message', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  const failure = new Error('carrier exploded')
  failure.code = 'gateway/internal'
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => {
      throw failure
    },
  })
  await settle()
  footerButtons(form)[1].props.onClick()
  await settle()
  assert.equal(text(findByRole(form, 'alert')), 'carrier exploded')
})

test('ESC is swallowed while a deletion is in flight and cancels otherwise', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let settled = 0
  let release
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    settleDelete: () => {
      settled += 1
    },
    confirmDelete: () =>
      new Promise((resolve) => {
        release = resolve
      }),
  })
  await settle()

  footerButtons(form)[1].props.onClick()
  await settle()

  // The dialog is read again: the ESC guard depends on the state the dialog
  // was in when the key arrived.
  const dialog = dialogElement(form)
  let prevented = false
  let stopped = false
  dialog.props.onKeyDownCapture({
    key: 'Escape',
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {
      stopped = true
    },
  })
  assert.equal(prevented, true, 'ESC must not close the dialog mid-deletion')
  assert.equal(stopped, true)
  assert.equal(settled, 0)

  release({ mode: 'trash', trashed: true, children: [], childrenCount: 0 })
  await settle()
  dialogElement(form).props.onClose()
  assert.equal(settled, 1, 'ESC outside a request closes the dialog')
})

test('the Host Modal receives an accessible name and description relationship', async () => {
  const previousDocument = globalThis.document
  const attributes = new Map()
  const heading = { id: '' }
  const dialog = {
    querySelector: (selector) => {
      assert.equal(selector, 'h2')
      return heading
    },
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: (name) => attributes.delete(name),
  }
  globalThis.document = {
    // The bundle checks for its stylesheet at module initialization.
    // Pretend the style tag already exists; this test only exercises ARIA.
    querySelector: () => ({}),
    querySelectorAll: (selector) => {
      assert.equal(selector, '.dshSessionDelete_modalCard[role="dialog"]')
      return [dialog]
    },
  }
  try {
    const { plugin, React } = await loadPlugin()
    const { registrations, dictionaries } = applyPlugin(plugin)
    const { form } = renderDialog(registrations, dictionaries, React, 'en', {
      describeDeletion: async () => DESCRIBE_TRASH,
    })
    await settle()
    const renderedDialog = dialogElement(form)

    assert.equal(heading.id, form.tree.props.titleId)
    assert.equal(attributes.get('aria-labelledby'), form.tree.props.titleId)
    assert.equal(attributes.get('aria-describedby'), form.tree.props.descriptionId)
    assert.equal(attributes.has('aria-busy'), false)
    assert.equal(text(renderedDialog.props.description), 'This will move “Deploy notes” to Trash. You can restore it for the next 7 days.')
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('the focus goes back to the control that opened the dialog', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let refocused = 0
  const opener = { focus: () => (refocused += 1) }
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: { ...REQUEST, opener },
    describeDeletion: async () => DESCRIBE_TRASH,
  })
  await settle()

  footerButtons(form)[0].props.onClick()
  assert.equal(refocused, 1, 'closing the dialog returns the focus to its opener')
})

test('the module and structured menu action still work without the host primitives', async () => {
  const { plugin, React } = await loadPlugin({ primitives: false })
  const { registrations, dictionaries, menuContributions } = applyPlugin(plugin)
  const action = deleteMenuAction(menuContributions, 'session-a', 'Deploy notes')
  assert.equal(action.label, 'Delete chat')
  await action.run()
  assert.equal(registrations['shell.overlay'].spec.inject().hooks.deleteRequest.getSnapshot().sessionId, 'session-a')

  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: async () => ({ mode: 'trash', trashed: true, children: [], childrenCount: 0 }),
  })
  await settle()

  const dialog = dialogElement(form)
  assert.equal(dialog.type, 'div', 'without the host Modal the plugin draws its own overlay')
  assert.equal(dialog.props.role, 'dialog')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-labelledby'], form.tree.props.titleId)
  assert.match(dialog.props['aria-describedby'], /-description$/)

  // The id the dialog points at has to exist, or the wiring resolves to
  // nothing and the description is never read out.
  const description = findById(dialog, form.tree.props.descriptionId)
  assert.ok(description, 'the plain overlay renders the description it describes itself with')
  assert.match(text(description), /Trash/)

  const buttons = footerButtons(form)
  assert.equal(renderElement(buttons[0]).type, 'button', 'the plain fallback renders a real button')
  assert.equal(renderElement(buttons[1]).type, 'button')
  assert.equal(renderElement(buttons[1]).props.type, 'button')
  buttons[1].props.onClick()
  await settle()
  assert.ok(findByRole(form, 'status'), 'the plain overlay reports the outcome as well')
})

test('delete confirmation ignores rapid duplicate clicks and cannot close while the Host request is pending', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let calls = 0
  let settled = 0
  let release
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    settleDelete: () => {
      settled += 1
    },
    confirmDelete: () => {
      calls += 1
      return new Promise((resolve) => {
        release = resolve
      })
    },
  })
  await settle()

  const buttons = footerButtons(form)
  buttons[1].props.onClick()
  buttons[1].props.onClick()
  await settle()

  assert.equal(calls, 1, 'two clicks in the same render only start one Host request')
  footerButtons(form)[0].props.onClick()
  assert.equal(settled, 0, 'the dialog cannot close before the Host answers')

  release({ mode: 'trash', trashed: true, children: [], childrenCount: 0 })
  await settle()
  assert.ok(findByRole(form, 'status'), 'the completed request reports its outcome')
  footerButtons(form)[0].props.onClick()
  assert.equal(settled, 1, 'the dialog can close after the Host answers')
})

test('a synchronous Host adapter failure is shown and leaves deletion retryable', async () => {
  const { plugin, React } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  let attempts = 0
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    confirmDelete: () => {
      attempts += 1
      if (attempts === 1) throw new Error('synchronous adapter failure')
      return { mode: 'trash', trashed: true, children: [], childrenCount: 0 }
    },
  })
  await settle()

  footerButtons(form)[1].props.onClick()
  await settle()
  assert.equal(text(findByRole(form, 'alert')), 'synchronous adapter failure')

  footerButtons(form)[1].props.onClick()
  await settle()
  assert.equal(attempts, 2, 'a failed synchronous call does not leave the action locked')
  assert.ok(findByRole(form, 'status'))
})

test('the plain overlay cancels on ESC and traps the focus', async () => {
  const { plugin, React } = await loadPlugin({ primitives: false })
  const { registrations, dictionaries } = applyPlugin(plugin)
  let settled = 0
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    settleDelete: () => {
      settled += 1
    },
  })
  await settle()

  const dialog = dialogElement(form)
  let prevented = false
  dialog.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {},
  })
  assert.equal(prevented, true)
  assert.equal(settled, 1, 'ESC cancels the plain overlay')
})

test('the plain dialog traps forward and reverse Tab when focus is outside its subtree', async () => {
  const { plugin, React } = await loadPlugin({ primitives: false })
  const { registrations, dictionaries } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
  })
  await settle()

  const dialog = dialogElement(form)
  let firstFocused = 0
  let lastFocused = 0
  const first = { focus: () => { firstFocused += 1 } }
  const last = { focus: () => { lastFocused += 1 } }
  const outside = {}
  const root = {
    ownerDocument: { activeElement: outside },
    querySelectorAll: () => [first, last],
    contains: (target) => target === first || target === last,
  }
  dialog.props.ref.current = root

  let forwardPrevented = false
  dialog.props.onKeyDown({
    key: 'Tab',
    shiftKey: false,
    preventDefault: () => { forwardPrevented = true },
  })
  assert.equal(forwardPrevented, true)
  assert.equal(firstFocused, 1, 'forward Tab returns focus to the first control')

  let reversePrevented = false
  dialog.props.onKeyDown({
    key: 'Tab',
    shiftKey: true,
    preventDefault: () => { reversePrevented = true },
  })
  assert.equal(reversePrevented, true)
  assert.equal(lastFocused, 1, 'reverse Tab returns focus to the last control')
})

test('the plain dialog only dismisses when the backdrop itself is clicked', async () => {
  const { plugin, React } = await loadPlugin({ primitives: false })
  const { registrations, dictionaries } = applyPlugin(plugin)
  let settled = 0
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
    settleDelete: () => {
      settled += 1
    },
  })
  await settle()

  const overlay = renderElement(form.tree)
  const dialog = overlay.children[0]
  assert.equal(overlay.props.className, 'dshSessionDelete_overlay')
  assert.equal(dialog.props.className, 'dshSessionDelete_dialog')

  overlay.props.onMouseDown({ target: dialog, currentTarget: overlay })
  assert.equal(settled, 0, 'clicks inside the modal must not dismiss it')

  overlay.props.onMouseDown({ target: overlay, currentTarget: overlay })
  assert.equal(settled, 1, 'clicking the backdrop itself still dismisses the modal')
})

test('a partial primitives module still leaves the structured delete action available', async () => {
  const { plugin, React } = await loadPlugin({ primitives: 'partial' })
  const { registrations, dictionaries, menuContributions } = applyPlugin(plugin)
  const action = deleteMenuAction(menuContributions, 'session-a', 'Deploy notes')
  assert.equal(action.label, 'Delete chat')
  assert.equal(registrations['contextMenu.icon'].spec.key, '@ybbmm/dsh-session-delete.delete')
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    describeDeletion: async () => DESCRIBE_TRASH,
  })
  await settle()
  assert.equal(dialogElement(form).type, 'div', 'a missing Modal falls back to the plain overlay')
})

test('a failing composition does not throw', async () => {
  const { plugin } = await loadPlugin()
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    assert.doesNotThrow(() => {
      plugin.apply({
        effect: () => {
          throw new Error('the host is not ready')
        },
        locale: { register: () => () => {} },
        slots: { inject: () => {}, register: () => () => {} },
        get: () => undefined,
      })
    })
  } finally {
    console.warn = original
  }
  assert.ok(
    warnings.some((line) => line.includes('could not install the delete action')),
    'the failure is reported through the plugin logging',
  )
})

test('confirmDelete calls the endpoint with the session id and replaces the open conversation', async () => {
  const { plugin } = await loadPlugin()
  const { registrations, services, menuContributions } = applyPlugin(plugin)
  await deleteMenuAction(menuContributions, 'session-a', 'Deploy notes').run()
  assert.equal(services.rpcCall, undefined, 'opening the dialog must not call the host')

  const outcome = await registrations['shell.overlay'].spec.inject().confirmDelete({ ...REQUEST }, false)

  assert.deepEqual(services.rpcCall, [
    '/api',
    'sessionDelete/delete',
    { args: { sessionId: 'session-a', displayTitle: 'Deploy notes', deleteFiles: false } },
  ])
  assert.deepEqual(outcome, { removed: true, children: [] })
  assert.deepEqual(services.started, ['ws-1'], 'the open conversation is replaced in the same workspace')
})

test('confirmDelete leaves a different conversation open', async () => {
  const { plugin } = await loadPlugin()
  const { registrations, services } = applyPlugin(plugin)
  services.uiSession = { current: { value: { key: 'session-other' } } }
  await registrations['shell.overlay'].spec.inject().confirmDelete({ ...REQUEST })
  assert.equal(services.started, undefined)
})


test('the dialog UI loads from a package-local chunk on demand', async () => {
  const { plugin, React, chunkRequests } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  assert.deepEqual(chunkRequests, [])
  const { form } = renderDialog(registrations, dictionaries, React, 'en')
  await settle()
  assert.deepEqual(chunkRequests, ['./client.delete-dialog.js'])
  const dialogTree = form.tree
  assert.equal(dialogTree.type?.name, 'HostDialog')
  assert.match(dialogTree.props.titleId, /session-a-title$/)
  assert.ok(footerButtons(form).length > 0)
})

test('a failed dialog chunk load never exposes a destructive action', async () => {
  const { plugin, React } = await loadPlugin({ chunkFailure: './client.delete-dialog.js' })
  const { registrations, dictionaries, services } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en')
  await settle()
  assert.equal(
    form.tree.props.description,
    'The confirmation interface could not be loaded. No deletion was attempted.',
  )
  assert.ok(findByRole(form, 'alert'))
  assert.equal(services.rpcCalls.length, 0, 'a UI chunk failure must not issue a Host mutation')
  const buttons = footerButtons(form)
  assert.deepEqual(buttons.map(text), ['Close', 'Refresh'])
})


test('the Trash manager loads its own package-local chunk only when opened', async () => {
  const { plugin, React, chunkRequests } = await loadPlugin()
  const { registrations, dictionaries } = applyPlugin(plugin)
  assert.deepEqual(chunkRequests, [])
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    openTrashManager: true,
    listTrash: async () => ({ entries: [] }),
  })
  await settle()
  assert.deepEqual(chunkRequests, ['./client.trash-manager.js'])
  assert.match(text(form.tree), /Trash is empty/)
})

test('a failed Trash chunk load never exposes a Trash mutation action', async () => {
  const { plugin, React } = await loadPlugin({ chunkFailure: './client.trash-manager.js' })
  const { registrations, dictionaries, services } = applyPlugin(plugin)
  const { form } = renderDialog(registrations, dictionaries, React, 'en', {
    request: null,
    openTrashManager: true,
    listTrash: async () => ({ entries: [] }),
  })
  await settle()
  assert.equal(
    form.tree.props.description,
    'The Trash interface could not be loaded. No Trash action was attempted.',
  )
  assert.ok(findByRole(form, 'alert'))
  assert.equal(services.rpcCalls.length, 0, 'a Trash UI chunk failure must not issue a Host mutation')
  assert.deepEqual(footerButtons(form).map(text), ['Close', 'Refresh'])
})
