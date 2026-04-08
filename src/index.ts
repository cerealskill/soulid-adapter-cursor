import type { SoulDocument } from '@soulid/core'
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs'
import { join } from 'path'

export interface CursorAdapterOptions {
  projectPath?: string
  namespace?: string
  overrides?: Partial<SoulDocument>
}

export interface CursorWorkspace {
  /** .cursorrules — legacy global rules (deprecated but still used) */
  cursorRules?: string
  /** .cursor/rules/*.mdc — new per-rule MDC files (Cursor 0.43+) */
  mdcRules: Record<string, { frontmatter: Record<string, unknown>, body: string }>
}

function parseMdcFrontmatter(content: string): { frontmatter: Record<string, unknown>, body: string } {
  if (!content.startsWith('---')) return { frontmatter: {}, body: content }
  const end = content.indexOf('\n---', 3)
  if (end === -1) return { frontmatter: {}, body: content }
  const fm: Record<string, unknown> = {}
  const fmText = content.slice(3, end)
  for (const line of fmText.split('\n')) {
    const m = line.match(/^(\w[\w-]*):\s*(.+)/)
    if (m) fm[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  return { frontmatter: fm, body: content.slice(end + 4).trimStart() }
}

export function readWorkspace(opts: CursorAdapterOptions = {}): CursorWorkspace {
  const cwd = opts.projectPath ?? process.cwd()
  const r = (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : undefined

  const mdcRules: CursorWorkspace['mdcRules'] = {}
  const rulesDir = join(cwd, '.cursor', 'rules')
  if (existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir)) {
      if (f.endsWith('.mdc') || f.endsWith('.md')) {
        const content = readFileSync(join(rulesDir, f), 'utf8')
        mdcRules[f] = parseMdcFrontmatter(content)
      }
    }
  }

  return {
    cursorRules: r(join(cwd, '.cursorrules')),
    mdcRules,
  }
}

function slugify(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function extractBullets(text: string): string[] {
  return [...text.matchAll(/^\s*[-*]\s+(.+)/gm)]
    .map(m => m[1].replace(/\*\*/g, '').trim()).filter(Boolean)
}

const CAP_KEYWORDS: Record<string, string[]> = {
  web_search:  ['web search', 'browse', 'tavily', '@web'],
  code:        ['bash', 'terminal', 'run', 'exec', '@terminal'],
  github:      ['github', 'pull request', 'git', '@github'],
  testing:     ['test', 'jest', 'vitest', 'pytest'],
  typescript:  ['typescript', '.ts', 'tsconfig'],
  python:      ['python', 'pip', '.py'],
  database:    ['postgres', 'mysql', 'sqlite', 'database', '@database'],
  docker:      ['docker', 'container'],
}

function inferCapabilities(ws: CursorWorkspace): string[] {
  const allText = [
    ws.cursorRules,
    ...Object.values(ws.mdcRules).map(r => r.body),
  ].join('\n').toLowerCase()
  return Object.entries(CAP_KEYWORDS)
    .filter(([, kws]) => kws.some(k => allText.includes(k)))
    .map(([cap]) => cap)
}

export function fromWorkspace(opts: CursorAdapterOptions = {}): Partial<SoulDocument> {
  const ns = opts.namespace ?? 'soulid'
  const ws = readWorkspace(opts)

  // Primary text: .cursorrules or merge of all MDC bodies
  const primaryText = ws.cursorRules ??
    Object.values(ws.mdcRules).map(r => r.body).join('\n\n')

  // Name: from MDC "description" frontmatter, H1, or project dir
  const mdcDescriptions = Object.values(ws.mdcRules)
    .map(r => r.frontmatter.description as string | undefined)
    .filter(Boolean) as string[]
  const h1 = primaryText.match(/^#\s+(.+)/m)?.[1]?.trim()
  const projName = (opts.projectPath ?? process.cwd()).split('/').pop() ?? 'cursor-agent'
  const name = h1 ?? mdcDescriptions[0] ?? projName

  // Purpose
  const purpose = primaryText.replace(/^#.*$/mg, '').replace(/\n+/g, ' ')
    .match(/[A-Z][^.!?]{10,}[.!?]/)?.[0]?.trim() ?? `${name} — Cursor AI agent`

  // Values from rules
  const valSection = primaryText.match(
    /## (?:Values?|Principles?|Rules?|Guidelines?|Style)[^\n]*\n([\s\S]*?)(?=\n##|$)/i
  )?.[1] ?? ''
  const values = extractBullets(valSection)
    .map(v => slugify(v.split('.')[0].split(' ').slice(0, 3).join(' '))).filter(Boolean)

  // MDC rule types (alwaysApply, auto, manual, agentRequested)
  const mdcTypes = Object.values(ws.mdcRules)
    .map(r => r.frontmatter.alwaysApply === 'true' || r.frontmatter.alwaysApply === true
      ? 'always' : String(r.frontmatter.type ?? 'auto'))

  const mdcFileList = Object.keys(ws.mdcRules)

  return {
    soul_id:   `${ns}:${slugify(name)}:v1:001` as any,
    name,
    archetype: 'assistant',
    purpose,
    values: values.length ? values : ['clean-code', 'best-practices', 'context-aware'],
    capabilities: inferCapabilities(ws),
    memory: {
      type: 'ephemeral',
      strategy: 'cursor-context',
      note: 'Cursor manages context via @-mentions and codebase indexing',
    } as any,
    lineage: {
      origin: `${ns}:${slugify(name)}:v1`,
      created_at: new Date().toISOString().split('T')[0],
      source: opts.projectPath ?? process.cwd(),
    } as any,
    runtime_hints: {
      preferred_runtime: 'cursor',
      soul_file: '.cursorrules',
      identity_file: '.cursor/rules/',
      memory_strategy: 'cursor-context',
      capabilities_source: '.cursor/rules/*.mdc',
      mdc_rules: mdcFileList,
      lifecycle_hooks: {
        on_session_start: 'load alwaysApply MDC rules + .cursorrules',
        on_session_end:   'no persistence — cursor manages codebase index',
        on_migration:     'export soul.json via soulid CLI',
      },
    } as any,
    ...opts.overrides,
  }
}

export function toWorkspace(doc: Partial<SoulDocument>, opts: CursorAdapterOptions = {}): void {
  const base = opts.projectPath ?? process.cwd()

  // Write as alwaysApply MDC rule
  const rulesDir = join(base, '.cursor', 'rules')
  if (!existsSync(rulesDir)) mkdirSync(rulesDir, { recursive: true })
  const path = join(rulesDir, 'soul-id.mdc')

  const content = [
    '---',
    'description: SOUL ID identity block',
    'alwaysApply: true',
    '---',
    '',
    `<!-- soul_id: ${doc.soul_id ?? ''} -->`,
    `<!-- adapter: cursor | soulid.io -->`,
    '',
    `## Identity`,
    `- **Name:** ${doc.name ?? ''}`,
    `- **Soul ID:** \`${doc.soul_id ?? ''}\``,
    `- **Purpose:** ${doc.purpose ?? ''}`,
    `- **Values:** ${(doc.values as string[] | undefined)?.join(', ') ?? ''}`,
    '',
  ].join('\n')

  writeFileSync(path, content)

  // Also update .cursorrules if it exists
  const crPath = join(base, '.cursorrules')
  if (existsSync(crPath)) {
    const existing = readFileSync(crPath, 'utf8')
    const stripped = existing.replace(/<!-- soul:start -->[\s\S]*?<!-- soul:end -->\n*/m, '').trimStart()
    const block = `<!-- soul:start -->\n<!-- soul_id: ${doc.soul_id ?? ''} -->\n<!-- soul:end -->\n\n`
    writeFileSync(crPath, block + stripped)
  }
}

export { type SoulDocument } from '@soulid/core'
