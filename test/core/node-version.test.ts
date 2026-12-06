import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import {
  MIN_NODE_VERSION,
  checkNodeVersion,
  isNodeVersionSupported,
  parseNodeVersion,
  unsupportedNodeMessage,
} from '../../src/node-version.js'

describe('parseNodeVersion', () => {
  it('parses full, v-prefixed, and partial versions', () => {
    expect(parseNodeVersion('22.13.1')).toEqual([22, 13, 1])
    expect(parseNodeVersion('v20.19.0')).toEqual([20, 19, 0])
    expect(parseNodeVersion('24')).toEqual([24, 0, 0])
    expect(parseNodeVersion('22.13')).toEqual([22, 13, 0])
  })

  it('returns null for garbage', () => {
    expect(parseNodeVersion('')).toBeNull()
    expect(parseNodeVersion('latest')).toBeNull()
  })
})

describe('isNodeVersionSupported', () => {
  it('accepts the floor and anything newer', () => {
    expect(isNodeVersionSupported('22.13.0')).toBe(true)
    expect(isNodeVersionSupported('22.13.1')).toBe(true)
    expect(isNodeVersionSupported('22.20.0')).toBe(true)
    expect(isNodeVersionSupported('24.1.0')).toBe(true)
    expect(isNodeVersionSupported('v30.0.0')).toBe(true)
  })

  it('rejects older versions across major, minor, and patch', () => {
    expect(isNodeVersionSupported('18.20.4')).toBe(false)
    expect(isNodeVersionSupported('20.19.0')).toBe(false)
    expect(isNodeVersionSupported('22.12.9')).toBe(false)
    expect(isNodeVersionSupported('21.99.99')).toBe(false)
  })

  it('compares against a custom minimum patch by patch', () => {
    expect(isNodeVersionSupported('22.13.0', '22.13.1')).toBe(false)
    expect(isNodeVersionSupported('22.13.1', '22.13.1')).toBe(true)
  })

  it('treats an unparseable version as unsupported', () => {
    expect(isNodeVersionSupported('nope')).toBe(false)
  })
})

describe('checkNodeVersion', () => {
  it('stays silent on a supported version', () => {
    const lines: string[] = []
    expect(checkNodeVersion('22.14.0', (l) => lines.push(l))).toBe(true)
    expect(lines).toEqual([])
  })

  it('explains what is wrong on an unsupported version', () => {
    const lines: string[] = []
    expect(checkNodeVersion('v18.19.0', (l) => lines.push(l))).toBe(false)
    const text = lines.join('\n')
    expect(text).toContain('18.19.0')
    expect(text).toContain(MIN_NODE_VERSION)
    expect(text).toContain('nodejs.org')
    expect(text).toBe(unsupportedNodeMessage('v18.19.0'))
  })
})

describe('engines floor', () => {
  it('matches engines.node in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf-8')) as {
      engines: { node: string }
    }
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`)
  })
})
