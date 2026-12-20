/**
 * Real Harness Web UI end-to-end coverage for Session Delete.
 *
 * This file is copied into apps/web/tests by the repository runner so it uses
 * the pinned Harness checkout's real Web scaffold, Host, Cordis slots, Remote
 * transport, and Chromium client. It is not a synthetic React/DOM fixture.
 */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { chromium, type Browser, type Locator, type Page, type Response } from 'playwright'
import { expect, it } from 'vitest'
import {
  launchWebScaffold,
  seedSession,
  watchConsole,
} from './scaffold.ts'
import {
  newEnglishPage,
  saveFailureShot,
} from './support.ts'

const pluginRoot = process.env.DSH_SESSION_DELETE_ROOT
if (pluginRoot === undefined || pluginRoot.length === 0) {
  throw new Error('Set DSH_SESSION_DELETE_ROOT to the Session Delete checkout.')
}
const sessionSeed = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
const sessionTitle = 'Session Delete real UI'

/** Wait for a browser locator without relying on Playwright's optional expect matchers. */
async function expectVisible(locator: Locator, timeout = 10_000): Promise<void> {
  await locator.waitFor({ state: 'visible', timeout })
}

/** Poll a locator count through Vitest's built-in polling assertion. */
async function expectCount(locator: Locator, count: number, timeout = 10_000): Promise<void> {
  await expect.poll(() => locator.count(), { timeout }).toBe(count)
}

/** The plugin dialog is rendered by the Host Modal when available, or by the local fallback. */
function deleteDialog(page: Page): Locator {
  return page.locator(
    '.dshSessionDelete_modalCard[role="dialog"], .dshSessionDelete_dialog[role="dialog"]',
  )
}

/** Wait until the asynchronous Host capability query has selected the final dialog mode. */
async function expectDialogTitle(dialog: Locator, title: string, timeout = 15_000): Promise<void> {
  await expectVisible(dialog, timeout)
  await expect.poll(
    async () => (await dialog.locator('h2').textContent())?.trim() ?? '',
    { timeout },
  ).toBe(title)
}

/** Capture only dialog and live-region text; never dump the conversation transcript into CI logs. */
async function inspectUi(page: Page): Promise<string> {
  const snapshot = await page.evaluate(() => ({
    title: document.title,
    dialogs: [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].map((element) => ({
      className: element.getAttribute('class') ?? '',
      ariaLabel: element.getAttribute('aria-label'),
      labelledBy: element.getAttribute('aria-labelledby'),
      heading: element.querySelector('h1, h2, h3')?.textContent?.trim() ?? '',
      text: element.innerText.slice(0, 1_000),
    })),
    sessionRows: [...document.querySelectorAll<HTMLElement>('[data-row-key^="session:"]')]
      .slice(0, 30)
      .map((element) => ({
        key: element.getAttribute('data-row-key'),
        text: element.innerText.trim().slice(0, 160),
      })),
    liveRegions: [...document.querySelectorAll<HTMLElement>('[role="alert"], [role="status"]')]
      .map((element) => element.innerText.trim().slice(0, 500)),
  }))
  return JSON.stringify(snapshot, null, 2)
}

/** Record only stable RPC envelope fields, never arguments or result payloads. */
interface RemoteRpcEvidence {
  readonly path: string
  readonly status: number
  readonly ok?: boolean
  readonly errorCode?: string
  readonly envelopeKeys?: readonly string[]
  readonly resultKeys?: readonly string[]
  readonly errorMessage?: string
  readonly detailsKeys?: readonly string[]
  readonly announced?: boolean
  readonly reattached?: boolean
}

/** Reduce an RPC response to transport and machine-readable failure metadata. */
async function inspectRemoteResponse(response: Response): Promise<RemoteRpcEvidence> {
  const evidence: {
    path: string
    status: number
    ok?: boolean
    errorCode?: string
    envelopeKeys?: string[]
    resultKeys?: string[]
    errorMessage?: string
    detailsKeys?: string[]
    announced?: boolean
    reattached?: boolean
  } = { path: new URL(response.url()).pathname, status: response.status() }
  try {
    const body: unknown = await response.json()
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const envelope = body as Record<string, unknown>
      evidence.envelopeKeys = Object.keys(envelope).sort()
      // Connection wraps the RemoteResult in { type, rpcId, result }.
      const result = envelope.result
      if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
        const remoteResult = result as Record<string, unknown>
        evidence.resultKeys = Object.keys(remoteResult).sort()
        if (typeof remoteResult.ok === 'boolean') evidence.ok = remoteResult.ok
        const value = remoteResult.value
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          const restoreOutcome = value as Record<string, unknown>
          if (typeof restoreOutcome.announced === 'boolean') evidence.announced = restoreOutcome.announced
          if (typeof restoreOutcome.reattached === 'boolean') evidence.reattached = restoreOutcome.reattached
        }
        const error = remoteResult.error
        if (error !== null && typeof error === 'object' && !Array.isArray(error)) {
          const remoteFailure = error as Record<string, unknown>
          const code = remoteFailure.code
          if (typeof code === 'string') evidence.errorCode = code
          if (typeof remoteFailure.message === 'string') {
            // Gateway/internal keeps Error.message on the wire. Scrub absolute
            // paths and cap the output so CI evidence cannot leak store paths.
            evidence.errorMessage = remoteFailure.message
              .replace(/(?:[A-Za-z]:[\\/]|\/)(?:[^\s"'<>]+[\\/])*[^\s"'<>]+/g, '[path]')
              .replace(/[\r\n\t]+/g, ' ')
              .slice(0, 240)
          }
          const details = remoteFailure.details
          if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
            evidence.detailsKeys = Object.keys(details as Record<string, unknown>).sort()
          }
        }
      } else {
        // Retain compatibility with a bare RemoteResult carrier in local tests.
        if (typeof envelope.ok === 'boolean') evidence.ok = envelope.ok
        const error = envelope.error
        if (error !== null && typeof error === 'object' && !Array.isArray(error)) {
          const code = (error as Record<string, unknown>).code
          if (typeof code === 'string') evidence.errorCode = code
        }
      }
    }
  } catch {
    // Status and path still distinguish an absent route from an RPC failure.
  }
  return evidence
}

it('deletes from the real session menu, then restores through the real Trash manager', async () => {
  // Each Web scaffold owns a temporary Session Store. The default sibling
  // Trash root would otherwise be shared by every scaffold under os.tmpdir(),
  // including the preceding two-process integration test.
  const trashSandbox = await mkdtemp(join(tmpdir(), 'dsh-session-delete-real-ui-'))
  const trashPatchPath = join(trashSandbox, 'trash-root.patch.yml')
  const trashRoot = join(trashSandbox, '.trash')
  await writeFile(trashPatchPath, [
    '- id: ybbmm-dsh-session-delete',
    '  config:',
    `    trashRoot: ${JSON.stringify(trashRoot)}`,
    '',
  ].join('\n'))
  let scaffold: Awaited<ReturnType<typeof launchWebScaffold>> | undefined
  try {
    scaffold = await launchWebScaffold({
      extraOverlayPath: trashPatchPath,
      // extraInstallAnchors only makes a package resolvable; it does not start
      // the bundle. Enable the local package in the actual profile so its Host
      // half is mounted from cordis.patch.yml during the real Web composition.
      profile: { packages: [{ dir: pluginRoot, enabled: true }] },
    })
  } catch (error) {
    await rm(trashSandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    throw error
  }
  if (scaffold === undefined) throw new Error('The real Harness Web scaffold did not start.')
  let browser: Browser | undefined
  let clientEntryId: string | undefined
  let page: Page | undefined
  let stage = 'creating the test workspace'
  let tripwire: ReturnType<typeof watchConsole> | undefined
  const remoteResponses: RemoteRpcEvidence[] = []
  const remoteResponseTasks: Promise<void>[] = []
  try {
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    const sessionId = await seedSession(
      scaffold,
      await readFile(sessionSeed, 'utf8'),
      'session-delete-e2e-' + Date.now(),
    )
    await workspace.attachSession(sessionId)
    await scaffold.ctx.sessionController.rename({ sessionId, title: sessionTitle })

    // Query the plugin through the real Gateway: Session Delete is registered
    // in its profile scope and therefore is intentionally absent from root ctx.get().
    const bindingResponse = await scaffold.hostFetch('/api/sessionDelete/describe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'session-delete-binding-diagnostics',
        method: 'sessionDelete/describe',
        payload: { args: {} },
      }),
    })
    expect(bindingResponse.ok).toBe(true)
    const bindingEnvelope = await bindingResponse.json() as {
      result?: {
        ok?: boolean
        value?: {
          bindingDiagnostics?: {
            rootContextPresent?: boolean
            rootServicePresent?: boolean
            injectedServicePresent?: boolean
            sameController?: boolean
            rootAgentControllerPresent?: boolean
            injectedAgentControllerPresent?: boolean
            rootRegistryPresent?: boolean
            injectedRegistryPresent?: boolean
            boundRegistryPresent?: boolean
            sameRootAndInjectedRegistry?: boolean
            sameBoundRegistryAsRoot?: boolean
            sameBoundRegistryAsInjected?: boolean
            trackerWrapped?: string[]
            trackedSessionIds?: string[]
          }
        }
      }
    }
    expect(bindingEnvelope.result?.ok).toBe(true)
    const bindingDebug = bindingEnvelope.result.value?.bindingDiagnostics
    console.info('[Session Delete E2E] AgentRegistry binding via Gateway:', JSON.stringify(bindingDebug))
    expect(bindingDebug?.rootContextPresent).toBe(true)
    expect(bindingDebug?.rootServicePresent).toBe(true)
    expect(bindingDebug?.rootRegistryPresent).toBe(true)
    expect(bindingDebug?.boundRegistryPresent).toBe(true)
    expect(bindingDebug?.sameBoundRegistryAsRoot).toBe(true)
    expect(bindingDebug?.trackerWrapped).toContain('resume')
    expect(bindingDebug?.trackedSessionIds).toContain(sessionId)

    // Resolve the cold Session into a live, idle Agent. The Host delete action
    // must release it through the exact public AgentHandle returned by resume().
    const resolved = await scaffold.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    const trackedSessionIds = bindingDebug?.trackedSessionIds ?? []
    console.info('[Session Delete E2E] AgentHandle tracker after resolve:', JSON.stringify({
      captured: trackedSessionIds.includes(sessionId),
      trackedIds: trackedSessionIds,
      agentId: resolved.agent.id,
      sameRegistryTarget: bindingDebug?.sameBoundRegistryAsRoot === true,
    }))
    expect(trackedSessionIds).toContain(sessionId)
    expect(scaffold.ctx.agents.get(sessionId)).toBe(resolved.agent)
    expect(scaffold.ctx.sessions.get(sessionId)).toBe(resolved.agent.session)

    // Create one real workspace file through the Harness FileSystem with the
    // calling Session identity, and one real streamed upload that remains in
    // FileUploads' staged-receipt store. The delete option must remove both.
    const generatedPath = join(scaffold.workspaceCwd, 'session-delete-generated-' + sessionId + '.md')
    const generatedTarget = await scaffold.ctx.fs.resolve(generatedPath)
    const sandboxPolicy = {
      mode: 'workspace-write',
      workspaceRoot: scaffold.workspaceCwd,
      sessionId,
    } as const
    const written = await scaffold.ctx.fs.writeText(
      generatedTarget,
      '# Generated by Session Delete E2E\n',
      { kind: 'createIfAbsent' },
      undefined,
      sandboxPolicy,
    )
    expect(written.operation).toBe('create')
    const uploadedBytes = new TextEncoder().encode('uploaded by Session Delete E2E\n')
    async function* uploadedChunks(): AsyncGenerator<Uint8Array> {
      yield uploadedBytes
    }
    const uploaded = await scaffold.ctx.fileUploads.uploadStream({
      sessionId,
      data: uploadedChunks(),
      name: 'session-delete-upload-' + sessionId + '.txt',
    })
    expect(uploaded.file.attachmentId).toMatch(/^sha256:/u)
    const uploadedPath = scaffold.ctx.attachments.fileHostPath(uploaded.file)
    expect((await stat(uploadedPath)).isFile()).toBe(true)

    // The real profile mounts the Host half from cordis.patch.yml. Loading the
    // client entry below makes the published browser bundle join the actual
    // sidebar/menu/footer slots in this Host instance.
    clientEntryId = await scaffold.ctx.loader.create({ name: '@ybbmm/dsh-session-delete' })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    page.on('response', (response) => {
      if (!new URL(response.url()).pathname.includes('/api/sessionDelete/')) return
      const task = inspectRemoteResponse(response).then((item) => { remoteResponses.push(item) })
      remoteResponseTasks.push(task)
    })

    stage = 'loading the real Harness Web UI'
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[class*="frame"]').waitFor({ timeout: 30_000 })
    const row = page.locator('[data-row-key="session:' + sessionId + '"]')
    stage = 'waiting for the seeded conversation in the sidebar'
    await expectVisible(row, 20_000)
    await expectVisible(row.getByText(sessionTitle, { exact: true }), 20_000)

    // First entry point: the dedicated hover action. Cancel must leave both
    // the durable Session and its workspace membership untouched.
    await row.hover()
    const hoverDelete = row.getByRole('button', { name: 'Delete chat', exact: true })
    await expectVisible(hoverDelete)
    stage = 'opening the confirmation from the hover action'
    await hoverDelete.click()

    let dialog = deleteDialog(page)
    await expectDialogTitle(dialog, 'Move chat to Trash?')
    const initialFileCheckboxes = dialog.getByRole('checkbox')
    const initialCleanupOptionCount = await initialFileCheckboxes.count()
    expect([0, 1]).toContain(initialCleanupOptionCount)
    if (initialCleanupOptionCount === 1) {
      expect(await initialFileCheckboxes.isChecked()).toBe(false)
      expect(await dialog.locator('label').textContent()).toContain(
        'Also delete files uploaded or generated in this chat',
      )
    } else {
      // A different live Session may still publish a reference while this
      // confirmation is open. The Host must not advertise unsafe cleanup.
      expect(await dialog.locator('[role="note"]').allTextContents()).toContain(
        'Uploaded/generated attachments will be kept. This Host cannot safely attribute and delete attachments or workspace files.',
      )
    }
    expect(await dialog.getAttribute('aria-modal')).toBe('true')
    const labelledBy = await dialog.getAttribute('aria-labelledby')
    const describedBy = (await dialog.getAttribute('aria-describedby'))?.split(/\s+/).filter(Boolean) ?? []
    expect(labelledBy).toBeTruthy()
    expect(describedBy.length).toBeGreaterThan(0)
    expect(await page.locator('[id="' + labelledBy + '"]').textContent()).toBe('Move chat to Trash?')
    const descriptionText = (await Promise.all(
      describedBy.map(id => page.locator('[id="' + id + '"]').textContent()),
    )).join('\n')
    expect(descriptionText).toContain('7 days')
    if (initialCleanupOptionCount === 1) {
      expect(descriptionText).not.toContain('will be kept')
    } else {
      expect(await dialog.locator('[role="note"]').textContent()).toContain('will be kept')
    }
    stage = 'verifying that cancelling leaves the session untouched'
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expectCount(dialog, 0)
    expect((await scaffold.ctx.sessionPersistence.stat(sessionId))?.header?.id).toBe(sessionId)
    expect(workspace.record.sessionIds).toContain(sessionId)

    // Second entry point: the Session's native actions menu. Confirming must
    // move the artifact, release workspace accounting, and update the sidebar.
    await row.hover()
    const actions = row.getByRole('button', { name: 'Session actions for ' + sessionTitle })
    await actions.click()
    const menu = page.getByRole('menu')
    stage = 'opening the confirmation from the native session menu'
    await menu.getByRole('menuitem', { name: 'Delete chat', exact: true }).click()

    dialog = deleteDialog(page)
    await expectDialogTitle(dialog, 'Move chat to Trash?')
    const fileCheckboxes = dialog.getByRole('checkbox')
    const cleanupOptionCountBeforeTrash = await fileCheckboxes.count()
    expect([0, 1]).toContain(cleanupOptionCountBeforeTrash)
    if (cleanupOptionCountBeforeTrash === 1) {
      expect(await fileCheckboxes.isChecked()).toBe(false)
    } else {
      expect(await dialog.locator('[role="note"]').allTextContents()).toContain(
        'Uploaded/generated attachments will be kept. This Host cannot safely attribute and delete attachments or workspace files.',
      )
    }
    // Leaving the option unchecked (or unavailable while another Session is
    // active) must retain both the staged upload and workspace file in Trash.
    stage = 'moving the conversation into Trash while retaining uploaded files'
    await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click()
    await expectVisible(dialog.getByRole('status').filter({
      hasText: 'Moved to Trash. The conversation is out of the sidebar.',
    }), 15_000)
    await expect.poll(async () => {
      const stored = await scaffold.ctx.sessionPersistence.stat(sessionId)
      return stored?.header?.id
    }, { timeout: 15_000 }).toBeUndefined()
    await expect.poll(() => workspace.record.sessionIds.includes(sessionId)).toBe(false)
    expect(scaffold.ctx.agents.get(sessionId)).toBeUndefined()
    expect(scaffold.ctx.sessions.get(sessionId)).toBeUndefined()
    expect((await stat(uploadedPath)).isFile()).toBe(true, 'unavailable or unchecked file cleanup must retain uploaded bytes')
    expect((await scaffold.ctx.fs.stat(generatedTarget))?.version).toBe(written.version)
    await expectCount(row, 0, 15_000)

    // The real sidebar footer action opens the Host-backed Trash index. Restore
    // must put the log and its workspace membership back, not just hide a row.
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click()
    await expectCount(dialog, 0)
    stage = 'opening the Trash manager'
    const openTrash = page.getByRole('button', { name: /Open Trash/ })
    await expectVisible(openTrash)
    await openTrash.click()

    const trashPage = page.getByRole('dialog', { name: 'Trash', exact: true })
    await expectVisible(trashPage)
    const trashRow = trashPage.getByRole('listitem').filter({ hasText: sessionTitle })
    await expectVisible(trashRow)
    await expectCount(trashPage.getByRole('listitem'), 1, 15_000)
    stage = 'restoring the trashed conversation'
    await trashRow.getByRole('button', { name: 'Restore', exact: true }).click()
    await expectCount(trashRow, 0, 15_000)
    await expectCount(trashPage.getByRole('listitem'), 0, 15_000)
    await expect.poll(async () => {
      const stored = await scaffold.ctx.sessionPersistence.stat(sessionId)
      return stored?.header?.id
    }, { timeout: 15_000 }).toBe(sessionId)
    await expect.poll(() => workspace.record.sessionIds.includes(sessionId)).toBe(true)
    await expectCount(row, 1, 20_000)
    await expectVisible(row.getByText(sessionTitle, { exact: true }), 20_000)
    // The Trash manager is a full-screen modal; close it before interacting
    // with the restored sidebar row beneath its overlay.
    await trashPage.getByRole('button', { name: 'Close', exact: true }).click()
    await expectCount(trashPage, 0)

    // After restoring, ask the same UI whether cleanup is still safe.
    // A live unrelated Session must keep the option hidden; when the Host can
    // prove the inventory idle, opt-in cleanup must remove both owned files.
    await row.hover()
    const finalActions = row.getByRole('button', { name: 'Session actions for ' + sessionTitle })
    await finalActions.click()
    const finalMenu = page.getByRole('menu')
    await finalMenu.getByRole('menuitem', { name: 'Delete chat', exact: true }).click()
    dialog = deleteDialog(page)
    await expectDialogTitle(dialog, 'Move chat to Trash?')
    const finalCheckbox = dialog.getByRole('checkbox')
    const cleanupOptionCount = await finalCheckbox.count()
    expect([0, 1]).toContain(cleanupOptionCount)
    if (cleanupOptionCount === 1) {
      // The Host advertises safe file cleanup only after checking the empty
      // Trash and the target-aware live-Agent inventory. The action repeats
      // its complete check under the operation lock.
      await finalCheckbox.check()
      await expectDialogTitle(dialog, 'Delete chat?')
      const moveButton = dialog.getByRole('button', { name: 'Move to Trash', exact: true })
      expect(await moveButton.isDisabled()).toBe(true)
      const deleteFilesButton = dialog.getByRole('button', { name: 'Delete chat and files', exact: true })
      await expectVisible(deleteFilesButton)
      stage = 'permanently deleting the conversation and its uploaded/generated files'
      await deleteFilesButton.click()
    } else {
      // When another Session is active, the Host must not offer a file-cleanup
      // option that its complete reference scan will have to refuse. Permanent
      // chat deletion still works, while uploaded/generated files are retained.
      expect(cleanupOptionCount).toBe(0)
      expect(await dialog.locator('[role="note"]').allTextContents()).toContain(
        'Uploaded/generated attachments will be kept. This Host cannot safely attribute and delete attachments or workspace files.',
      )
      stage = 'permanently deleting the conversation while retaining its files'
      await dialog.getByRole('button', { name: 'Delete chat', exact: true }).click()
    }
    await expectVisible(dialog.getByRole('status').filter({ hasText: 'Deleted permanently' }), 15_000)
    await expect.poll(async () => (await scaffold.ctx.sessionPersistence.stat(sessionId))?.header?.id).toBeUndefined()
    await expect.poll(() => workspace.record.sessionIds.includes(sessionId)).toBe(false)
    expect(scaffold.ctx.agents.get(sessionId)).toBeUndefined()
    expect(scaffold.ctx.sessions.get(sessionId)).toBeUndefined()
    if (cleanupOptionCount === 1) {
      await expect.poll(async () => scaffold.ctx.fs.stat(generatedTarget)).toBeUndefined()
      await expect.poll(async () => stat(uploadedPath).then(() => true, () => false)).toBe(false)
    } else {
      await expect.poll(async () => scaffold.ctx.fs.stat(generatedTarget)).toBeDefined()
      await expect.poll(async () => stat(uploadedPath).then(() => true, () => false)).toBe(true)
    }
    await expectCount(row, 0, 15_000)

    const restoreResponse = remoteResponses.find((item) => item.path.endsWith('/api/sessionDelete/restore'))
    expect(restoreResponse?.ok).toBe(true)
    expect(restoreResponse?.announced).toBe(true)

    expect(remoteResponses.some((item) => item.path.endsWith('/api/sessionDelete/describe'))).toBe(true)
    expect(remoteResponses.find((item) => item.path.endsWith('/api/sessionDelete/describe'))?.ok).toBe(true)
    expect(tripwire?.pageErrors ?? []).toEqual([])
    expect(tripwire?.warnings ?? []).toEqual([])
  } catch (error) {
    // Capture while Chromium is still alive. Vitest failure hooks run after
    // this test's finally block, when the page has already been closed.
    let evidence = 'Browser evidence unavailable.'
    await Promise.allSettled(remoteResponseTasks)
    if (page !== undefined && !page.isClosed()) {
      await saveFailureShot(page, 'session-delete-real-ui')
      try {
        evidence = await inspectUi(page)
      } catch (inspectionError) {
        evidence = `Could not inspect the page: ${inspectionError instanceof Error ? inspectionError.message : String(inspectionError)}`
      }
    }
    const consoleEvidence = tripwire === undefined
      ? ''
      : `\nConsole evidence: ${JSON.stringify({
        pageErrors: tripwire.pageErrors,
        warnings: tripwire.warnings,
      })}`
    const failure = error instanceof Error ? error.stack ?? error.message : String(error)
    throw new Error(
      `Real Harness UI E2E failed during "${stage}".\n${failure}\nDialog/live-region evidence:\n${evidence}\nRemote RPC evidence:\n${JSON.stringify(remoteResponses)}${consoleEvidence}`,
      { cause: error },
    )
  } finally {
    try {
      await browser?.close()
    } finally {
      try {
        if (clientEntryId !== undefined) scaffold.ctx.loader.remove(clientEntryId)
        await scaffold.close()
      } finally {
        await rm(trashSandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  }
})
