import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SIDER_ORDER } from '../../../shared/appConfig'
import { getSiderCardClassName, mergeSiderOrder } from './sider'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const siderDir = path.resolve(__dirname, '../components/sider')
const mainCssPath = path.resolve(__dirname, '../assets/main.css')

describe('sider hover highlight & class helpers', () => {
  it('generates deterministic sider card classes without translucent hover utilities', () => {
    expect(getSiderCardClassName(false, false, false)).toBe('sider-card')
    expect(getSiderCardClassName(true, false, false)).toBe('sider-card bg-primary')
    expect(getSiderCardClassName(false, false, true)).toBe(
      'sider-card scale-[0.95] tap-highlight-transparent'
    )
    expect(getSiderCardClassName(true, true, true)).toBe('sider-card bg-primary')
  })

  it('ensures no sider component uses translucent hover utilities or duplicate nested setNodeRef', () => {
    const files = fs.readdirSync(siderDir).filter((file) => file.endsWith('.tsx'))
    expect(files.length).toBeGreaterThanOrEqual(20)

    for (const file of files) {
      const source = fs.readFileSync(path.join(siderDir, file), 'utf8')
      expect(source, `${file} should not use hover:bg-primary/30`).not.toContain(
        'hover:bg-primary/30'
      )
      expect(source, `${file} should not use hover:bg-primary/10`).not.toContain(
        'hover:bg-primary/10'
      )
      expect(source, `${file} should not re-enable transitions on motion-reduce`).not.toContain(
        'motion-reduce:transition-transform-background'
      )
      expect(source, `${file} should not bind setNodeRef to an inner div`).not.toMatch(
        /<div[^>]*ref=\{setNodeRef\}/
      )
    }
  })

  it('defines opaque srgb hover mixes and explicit background-color transitions in main.css', () => {
    const css = fs.readFileSync(mainCssPath, 'utf8')
    expect(css).toContain(".sider-card:not([data-active='true']):hover")
    expect(css).toContain(".sider-item:not([data-active='true']):hover")
    expect(css).toContain(".sider-header-btn:not([data-active='true'])[data-hover='true']")
    expect(css).toMatch(/color-mix\(\s*in srgb,\s*hsl\(var\(--heroui-primary\)\)/)
    expect(css).toContain('background-color 140ms ease')
  })

  it('places substore directly after usage in DEFAULT_SIDER_ORDER and mergeSiderOrder', () => {
    const usageIdx = DEFAULT_SIDER_ORDER.indexOf('usage')
    const substoreIdx = DEFAULT_SIDER_ORDER.indexOf('substore')
    expect(usageIdx).toBeGreaterThanOrEqual(0)
    expect(substoreIdx).toBe(usageIdx + 1)

    const merged = mergeSiderOrder([])
    expect(merged.indexOf('substore')).toBe(merged.indexOf('usage') + 1)
  })

  it('pairs gateway, sysnet, sbweb, tessera at the top and places appliance at the very bottom', () => {
    expect(DEFAULT_SIDER_ORDER.slice(0, 4)).toEqual(['gateway', 'sysnet', 'sbweb', 'tessera'])
    expect(DEFAULT_SIDER_ORDER[DEFAULT_SIDER_ORDER.length - 1]).toBe('appliance')

    const merged = mergeSiderOrder([])
    expect(merged.slice(0, 4)).toEqual(['gateway', 'sysnet', 'sbweb', 'tessera'])
    expect(merged[merged.length - 1]).toBe('appliance')
  })
})
