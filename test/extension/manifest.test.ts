import fs from 'fs'
import path from 'path'
import { describe, it, expect } from 'vitest'

const root = path.resolve(__dirname, '../../apps/extension')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf-8')) as Record<string, any>

describe('manifest', () => {
  it('is Manifest V3 with a service worker', () => {
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.background.service_worker).toBe('background.js')
  })

  it('asks for the minimum permissions', () => {
    expect([...manifest.permissions].sort()).toEqual(['activeTab', 'alarms', 'contextMenus', 'scripting', 'storage'])
    expect(manifest.optional_permissions).toBeUndefined()
  })

  it('can reach only the local machine', () => {
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*', 'http://localhost/*'])
    const everything = JSON.stringify(manifest)
    expect(everything).not.toMatch(/<all_urls>|\*:\/\/\*\/|https:\/\/\*\//)
  })

  it('declares no static content scripts, no external messaging, and no web-accessible resources', () => {
    expect(manifest.content_scripts).toBeUndefined()
    expect(manifest.externally_connectable).toBeUndefined()
    expect(manifest.web_accessible_resources).toBeUndefined()
  })

  it('has a strict extension-page CSP', () => {
    expect(manifest.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'self'")
  })

  it('opens the panel with Alt+Shift+S and offers a quick-save command', () => {
    expect(manifest.commands._execute_action.suggested_key.default).toBe('Alt+Shift+S')
    expect(manifest.commands['quick-save']).toBeDefined()
  })

  it('points at files that exist in the source tree', () => {
    const files = [manifest.action.default_popup, manifest.options_ui.page, ...Object.values(manifest.icons as Record<string, string>)] as string[]
    for (const file of files) expect(fs.existsSync(path.join(root, file)), file).toBe(true)
  })
})

describe('popup and options sources', () => {
  it('never assign untrusted text through innerHTML or similar sinks', () => {
    for (const dir of ['src/popup', 'src/options', 'src/ui']) {
      for (const file of fs.readdirSync(path.join(root, dir))) {
        const source = fs.readFileSync(path.join(root, dir, file), 'utf-8')
        expect(source, `${dir}/${file}`).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML|\beval\(|new Function\(/)
      }
    }
  })
})
