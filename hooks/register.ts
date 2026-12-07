import type { Register } from 'claude-code'

// ============================================================================
// econome: passive token savings.
//  1. Reply style: a short, cached system-prompt section asking for terse
//     replies (output tokens cost the most).
//  2. Thinking: on simple prompts, the request's effort is lowered to 'low'.
//  3. Context: tool output is cleaned and trimmed; a reminder repeated word
//     for word on every prompt is kept in full only once.
//  4. Memory: one-line facts kept outside the context, attached on demand.
//  5. Measure: real token usage per request, grouped by style, for /eco.
//  6. Tools: tools unused for `jours` days wait behind ToolSearch, so their
//     schemas are not re-sent with every request.
//  7. Subagents: general ones run on Sonnet, searches on Haiku, when the
//     main model is Opus and the call names no model.
//  8. Budget meter: weighted cost per turn (output, cache writes, cache
//     reads, subagents), to check the savings.
// ============================================================================

// --- Config -----------------------------------------------------------------

type Style = 'off' | 'court' | 'ultra'
type EffortMode = 'auto' | 'off'
type CompactMode = 'journal' | 'off'
type OnOff = 'auto' | 'off'
type Cfg = {
  style: Style
  effort: EffortMode
  dedup: boolean
  // Journal compaction: past `seuil` thousand tokens of context, older
  // exchanges are replaced by a one-line-per-exchange journal; the last
  // `garder` exchanges stay whole. No summarizer model call.
  compact: CompactMode
  seuil: number
  garder: number
  // Defer tools unused for `jours` days (new thread or /clear).
  outils: OnOff
  jours: number
  // Cheaper models for subagents that name none.
  agents: OnOff
  // Past `echanges` exchanges in a session, ask the model to hand searches,
  // multi-file reads and checks to cheaper subagents.
  deleguer: OnOff
  echanges: number
}
const DEFAULT_CFG: Cfg = {
  style: 'ultra',
  effort: 'auto',
  dedup: true,
  compact: 'journal',
  seuil: 30,
  garder: 2,
  outils: 'auto',
  jours: 7,
  agents: 'auto',
  deleguer: 'auto',
  echanges: 15,
}

const STYLE_BASE = `econome reply style (saves tokens; every fact stays):
- Answer first. No greeting, preamble, restating the request, recap or closing offer.
- Shortest wording that stays clear. Lists over paragraphs. No decorative tables or emoji.
- Code: show only changed lines plus 1-2 lines of context, unless the file is new or the user asks for all of it.
- Never paste back tool output or file contents; cite path:line instead.
- Between tool calls write nothing, except a warning.
- Every tool call re-sends the whole context: batch independent calls in one message, chain shell commands in one call, read only the lines needed.
- Do not repeat what this conversation already said. Think briefly; do not re-derive settled facts.
- Security warnings, irreversible actions and questions to the user stay in full sentences.`
const STYLE_ULTRA = `
econome ultra (maximum compression; code, commands, paths, numbers, errors stay exact):
- Reply = direct answer to what was asked, nothing more. Default 1-3 lines. No background, reasons, context or side notes unless the user asks for details ("pourquoi", "détaille", "explique"). Then give everything, still terse. Never drop a needed fact, step, command or warning.
- Telegraphic: drop articles, filler, hedges, transitions, politeness. Fragments fine. Keep every not/never/no/only.
- No headings, bold, tables or emoji. Bullets only for 3+ items, one short line each.
- After tool work: one line per change (path:line) plus what was verified. No walkthrough of the steps taken.
- Never restate the question, announce what you will do, list alternatives not asked for, recap, or offer more help.
- Unknown or unverified: say so in a few words.
- A question to the user: one short full sentence, last line.
- Thinking: decide fast, do not draft the reply in thinking, do not re-check settled facts.`

// --- Tool output ------------------------------------------------------------

// A tool result longer than MAX characters keeps its first HEAD and last TAIL.
const MAX = 4000
const HEAD = 1600
const TAIL = 1000
// Tools whose exact output the model needs to edit files: never touched.
const NO_TRIM = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g

function cleanText(s: string): { text: string; saved: number } {
  let t = s.replace(ANSI, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n')
  if (t.length > MAX) {
    const cut = t.length - HEAD - TAIL
    t = `${t.slice(0, HEAD)}\n…[econome: ${cut} caractères coupés au milieu]…\n${t.slice(-TAIL)}`
  }
  return { text: t, saved: Math.max(0, s.length - t.length) }
}

// --- Simple-prompt detection (for the effort cap) ----------------------------

const HEAVY =
  /```|[\\/][\w.-]+\.\w{1,5}\b|\b(code|coder|corrige|fix|bug|debug|implemente|cree|ecris|refactor|analyse|compare|plan|architecture|teste|test|erreur|error|plugin|script|fonction|projet|deploie|build|installe)\w*/i
const EFFORT_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 }

function isSimple(text: string): boolean {
  const plain = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  return plain.trim().split(/\s+/).length <= 20 && !HEAVY.test(plain)
}

// --- Memory -------------------------------------------------------------------

type Mem = { id: string; text: string; keys: string[]; ts: number; hits: number }

const STOP = new Set(
  'les des une pour avec dans sur est sont que qui pas plus tout cette ces mais the and for with that this are you your'.split(' '),
)

function words(s: string): string[] {
  const all = s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .match(/[a-z0-9_.\-/]{3,}/g)
  return [...new Set((all ?? []).filter(w => !STOP.has(w)))]
}

function score(m: Mem, q: string[]): number {
  const own = new Set([...m.keys, ...words(m.text)])
  return q.reduce((n, w) => n + (own.has(w) ? 1 : 0), 0)
}

function best(mems: Mem[], query: string, n: number, min: number): Mem[] {
  const q = words(query)
  return mems
    .map(m => ({ m, s: score(m, q) }))
    .filter(x => x.s >= min)
    .sort((a, b) => b.s - a.s || b.m.hits - a.m.hits)
    .slice(0, n)
    .map(x => x.m)
}

// --- Journal compaction ---------------------------------------------------------

// One message of the conversation as session.compact hands it (SessionMessage).
type Msg = {
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly { tool: string; input: Record<string, unknown>; isError?: true }[]
  toolResults?: readonly unknown[]
  handle?: string
}

// Plugin hook context (recall, reminders) longer than this is cut.
const CTX_CAP = 1200
// Tool-name prefixes hidden by default (add your own with /eco hide).
const DEFAULT_HIDDEN: string[] = []
const JOURNAL_TAG = '[econome journal]'
const JOURNAL_MAX = 6000
// Journal lines kept in the context; older ones go to the archive in the
// store, where mem_find and the prompt-time recall find them.
const JOURNAL_LINES = 10
const ARCHIVE_MAX = 3000
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])

function oneLine(s: string, max: number): string {
  const t = s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

function shortPath(p: unknown): string {
  const parts = String(p ?? '').split(/[\\/]/).filter(Boolean)
  return parts.slice(-2).join('/')
}

// A prompt the person typed: a user message with text and no tool results.
function isPrompt(m: Msg): boolean {
  return m.role === 'user' && m.text.trim() !== '' && !m.toolResults?.length && !m.text.startsWith(JOURNAL_TAG)
}

type TurnDigest = { ask: string; reads: Set<string>; edits: Set<string>; shell: number; other: Map<string, number>; errors: number; answer: string }

function digestLine(t: TurnDigest): string {
  const did: string[] = []
  if (t.reads.size) did.push(`lu ${[...t.reads].slice(0, 6).join(', ')}`)
  if (t.edits.size) did.push(`modifié ${[...t.edits].slice(0, 8).join(', ')}`)
  if (t.shell) did.push(`shell ×${t.shell}`)
  const other = [...t.other].sort((a, b) => b[1] - a[1]).slice(0, 3)
  if (other.length) did.push(other.map(([n, c]) => `${n.split('__').pop()}×${c}`).join(', '))
  if (t.errors) did.push(`${t.errors} erreur(s)`)
  return `- Q: ${oneLine(t.ask, 160)}${did.length ? ` | Fait: ${did.join('; ')}` : ''}${t.answer ? ` | R: ${oneLine(t.answer, 240)}` : ''}`
}

// active-memory checkpoints (appended at the end of a reply, or pasted back by
// the user) carry no new fact once compacted: drop them from journal lines.
const CHECKPOINT_RE = /^[ \t>*#_-]*Checkpoint\b[^\n]*(sant[ée]|health)[\s\S]*$/im
const HANDOFF_NAG_RE = /La conversation dépasse \d+ échanges[^.]*\/amhandoff[^.]*\.\s*,?\s*/g
function stripCheckpoint(t: string): string {
  return t.replace(CHECKPOINT_RE, '').replace(HANDOFF_NAG_RE, '').trim()
}

// Builds the compacted conversation: a journal message for everything before
// the last `keep` prompts, then those messages whole (kept by handle).
// Returns null when there is nothing old enough to fold.
function buildJournal(msgs: readonly Msg[], keep: number): { msgs: Msg[]; archived: string[] } | null {
  const prompts = msgs.flatMap((m, i) => (isPrompt(m) ? [i] : []))
  if (prompts.length <= keep) return null
  const cut = prompts[prompts.length - keep]
  if (cut === undefined || cut <= 0) return null

  const older = msgs.slice(0, cut)
  const lines: string[] = []
  let turn: TurnDigest | undefined
  const flush = () => {
    if (turn) lines.push(digestLine(turn))
    turn = undefined
  }
  let archivedBefore = 0
  for (const m of older) {
    if (m.role === 'user' && m.text.startsWith(JOURNAL_TAG)) {
      // An earlier journal: keep its lines as they are, count its archive note.
      flush()
      for (const l of m.text.split('\n').slice(1)) {
        const note = /^- \((\d+) échanges/.exec(l)
        if (note) archivedBefore += Number(note[1])
        else if (l.trim()) lines.push(l)
      }
      continue
    }
    if (isPrompt(m)) {
      flush()
      turn = { ask: stripCheckpoint(m.text), reads: new Set(), edits: new Set(), shell: 0, other: new Map(), errors: 0, answer: '' }
      continue
    }
    if (!turn) {
      // Text before any prompt (a summary from an earlier compaction).
      if (m.text.trim()) lines.push(`- Résumé antérieur: ${oneLine(m.text, 3000)}`)
      continue
    }
    if (m.role === 'assistant') {
      if (m.text.trim()) turn.answer = stripCheckpoint(m.text)
      for (const u of m.toolUses) {
        if (u.isError) turn.errors++
        if (u.tool === 'Read') turn.reads.add(shortPath(u.input.file_path))
        else if (EDIT_TOOLS.has(u.tool)) turn.edits.add(shortPath(u.input.file_path ?? u.input.notebook_path))
        else if (SHELL_TOOLS.has(u.tool)) turn.shell++
        else turn.other.set(u.tool, (turn.other.get(u.tool) ?? 0) + 1)
      }
    }
  }
  flush()

  // Keep the newest lines within budget; the rest goes to the archive.
  let body = lines.slice(-JOURNAL_LINES)
  while (body.join('\n').length > JOURNAL_MAX && body.length > 1) body = body.slice(1)
  const archived = lines.slice(0, lines.length - body.length)
  const total = archivedBefore + archived.length
  const header = `${JOURNAL_TAG} Échanges plus anciens, une ligne chacun (détail retiré: relire un fichier si besoin).`
  const note = total ? `- (${total} échanges plus anciens archivés: mem_find <mots-clés> les retrouve; les liés au message sont joints d'office)` : ''
  const text = [header, note, ...body].filter(Boolean).join('\n')
  return { msgs: [{ role: 'user', text, toolUses: [] }, ...msgs.slice(cut)], archived }
}

// --- Stats ------------------------------------------------------------------

type Stats = {
  cuts: number
  cutChars: number
  dedups: number
  dedupChars: number
  effortCaps: number
  compactions: number
  compactSavedTok: number
  agentsCheap: number
  delegNotices: number
  reuseTok: number
}
type UsageRow = { steps: number; out: number; ctx: number }
const EMPTY_STATS: Stats = {
  cuts: 0,
  cutChars: 0,
  dedups: 0,
  dedupChars: 0,
  effortCaps: 0,
  compactions: 0,
  compactSavedTok: 0,
  agentsCheap: 0,
  delegNotices: 0,
  reuseTok: 0,
}
// Weighted cost, in Opus input-token units: input 1, cache read 0.1, cache
// write 2 (1-hour cache), output 5; Sonnet 0.6x, Haiku 0.2x. An estimate.
type Meter = { turns: number; reqs: number; inp: number; cr: number; cw: number; out: number; sub: number }
const EMPTY_METER: Meter = { turns: 0, reqs: 0, inp: 0, cr: 0, cw: 0, out: 0, sub: 0 }
const DAY = 86_400_000
let MEASURE: Meter = { turns: 0, reqs: 0, inp: 0, cr: 0, cw: 0, out: 0, sub: 0 }
// Kept in the prompt's list whatever their use: the core of every task.
const KEEP_TOOLS = new Set([
  'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Agent', 'Skill', 'ToolSearch',
  'AskUserQuestion', 'mcp__ccd_turn__update_plan',
])
// Agent types that inherit the parent's model unless told: general work on
// Sonnet, read-only search on Haiku. Plugin agents keep their own model.
const AGENT_MODEL: Record<string, string> = {
  'general-purpose': 'sonnet',
  claude: 'sonnet',
  Explore: 'haiku',
}

function modelWeight(model: string): number {
  return /haiku/i.test(model) ? 0.2 : /sonnet/i.test(model) ? 0.6 : 1
}

// Data carried over from the first copy of this mod: loaded once into an
// empty store.
const SEED: { mems: Mem[]; toolUse: Record<string, number> } = { mems: [], toolUse: {} }

// --- Module state (starts over on a reload) ---------------------------------

let cfg: Cfg = DEFAULT_CFG
let isReady = false
let lastSections: { id: string; chars: number }[] = []
// Whether the latest prompt of the main conversation looked simple.
let lastSimple = false
// Exchanges in this session, and whether the delegation note is in context.
let exchanges = 0
let delegShown = false
const DELEG_NOTE = `econome délégation (session longue: chaque appel d'outil ici renvoie tout le contexte):
- Recherches, lectures de plusieurs fichiers, pages web, vérifications et revues de 3+ appels: confie-les à un sous-agent (Agent, subagent_type Explore pour chercher, general-purpose sinon), sans paramètre model: econome le passe sur un modèle moins cher.
- Brief précis et autonome (fichiers, but, forme du rapport court); demande un rapport de conclusions, pas de contenus bruts.
- Garde ici: éditions délicates, décisions, tâches de 1-2 appels, ce qui dépend de cette conversation.`
// Reminder texts already kept in full, per conversation loop.
const seenContext = new Map<string, Set<string>>()
// Memory ids already attached in this session.
const attached = new Set<string>()
let isCompacting = false
// Tools already described in this thread, and those this mod deferred.
const described = new Set<string>()
const deferredNow = new Set<string>()

// --- Helpers that take $: top-level function declarations, as the engine requires.

async function getStats($: any): Promise<Stats> {
  return { ...EMPTY_STATS, ...(((await $.store.get('stats')) as Partial<Stats> | undefined) ?? {}) }
}

async function bumpStats($: any, add: Partial<Stats>): Promise<void> {
  const st = await getStats($)
  for (const k of Object.keys(add) as (keyof Stats)[]) st[k] += add[k] ?? 0
  await $.store.set('stats', st)
  await showStatus($)
}

async function getUsage($: any): Promise<Record<string, UsageRow>> {
  return ((await $.store.get('usage')) as Record<string, UsageRow> | undefined) ?? {}
}

async function addUsage($: any, key: string, out: number, ctx: number): Promise<void> {
  const u = await getUsage($)
  const row = u[key] ?? { steps: 0, out: 0, ctx: 0 }
  u[key] = { steps: row.steps + 1, out: row.out + out, ctx: row.ctx + ctx }
  await $.store.set('usage', u)
}

// Prompts of the main conversation since the last journal compaction: in the
// store, so a reload of the module does not start the count over.
async function getSince($: any): Promise<number> {
  return Number((await $.store.get('sinceCompact')) ?? 0)
}

async function getMeter($: any): Promise<Meter> {
  return { ...EMPTY_METER, ...(((await $.store.get('meter')) as Partial<Meter> | undefined) ?? {}) }
}

async function addMeter($: any, add: Partial<Meter>): Promise<void> {
  const m = await getMeter($)
  for (const k of Object.keys(add) as (keyof Meter)[]) m[k] += add[k] ?? 0
  await $.store.set('meter', m)
}

async function getToolUse($: any): Promise<Record<string, number>> {
  return ((await $.store.get('toolUse')) as Record<string, number> | undefined) ?? {}
}

async function markToolUse($: any, tool: string): Promise<void> {
  const u = await getToolUse($)
  u[tool] = Date.now()
  await $.store.set('toolUse', u)
}

async function getMems($: any): Promise<Mem[]> {
  return ((await $.store.get('mems')) as Mem[] | undefined) ?? []
}

// Journal lines folded out of the context, oldest first, across sessions.
async function getArchive($: any): Promise<Mem[]> {
  return ((await $.store.get('archive')) as Mem[] | undefined) ?? []
}

async function addArchive($: any, lines: string[]): Promise<void> {
  if (!lines.length) return
  const arch = await getArchive($)
  const seen = new Set(arch.map(m => m.text.slice(11)))
  const day = new Date().toISOString().slice(0, 10)
  let n = 0
  for (const l of lines) {
    const body = l.replace(/^- /, '')
    if (seen.has(body)) continue
    seen.add(body)
    arch.push({ id: `j${(Date.now() + n++).toString(36)}`, text: `${day} ${body}`, keys: [], ts: Date.now(), hits: 0 })
  }
  await $.store.set('archive', arch.slice(-ARCHIVE_MAX))
}

async function getHidden($: any): Promise<string[]> {
  return ((await $.store.get('hidden')) as string[] | undefined) ?? DEFAULT_HIDDEN
}

async function saveCfg($: any, next: Cfg): Promise<void> {
  cfg = next
  await $.store.set('cfg', next)
}

async function showStatus($: any): Promise<void> {
  const st = await getStats($)
  // Every request after a compaction no longer re-sends what it removed.
  const tok = (st.cutChars + st.dedupChars) / 4 + st.reuseTok
  const fmt = tok >= 1e6 ? `${(tok / 1e6).toFixed(1)}M` : `${(tok / 1000).toFixed(1)}k`
  // Average output tokens per request under the current style.
  const u = await getUsage($)
  let steps = 0
  let out = 0
  for (const [k, row] of Object.entries(u) as [string, any][])
    if (k.split('+')[0] === cfg.style) {
      steps += row.steps
      out += row.out
    }
  const avg = steps ? ` · sortie ~${Math.round(out / steps)}/req` : ''
  $.ui.status(`econome ${cfg.style}: ${tok ? `~${fmt} évités` : 'actif'}${avg}`)
}

// Starts a compaction by the first way this host accepts: the plugin call
// (terminal), else the /compact command, else a queued /compact prompt
// (desktop app and SDK, where compaction runs as a turn). Returns the way.
async function runCompact($: any): Promise<string> {
  const errors: string[] = []
  try {
    const r: any = await $.session.compact()
    return r?.skip ? `refusée: ${r.skip}` : 'session.compact'
  } catch (err) {
    errors.push(String(err))
  }
  try {
    await $.command.run({ command: 'compact', args: '' })
    return 'command.run'
  } catch (err) {
    errors.push(String(err))
  }
  try {
    await $.prompt.submit({ text: '/compact', asUser: true })
    return 'prompt.submit'
  } catch (err) {
    errors.push(String(err))
  }
  throw new Error(errors.join(' | '))
}

// Between turns: past the threshold, compacts (session.compact below folds
// the older exchanges into the journal). Failures are kept for /eco.
async function autoCompact($: any): Promise<void> {
  if (isCompacting || cfg.compact === 'off') return
  isCompacting = true
  try {
    const { context } = await $.session.usage()
    if ((context?.tokens ?? 0) < cfg.seuil * 1000) return
    const how = await runCompact($)
    await $.store.set('lastCompact', `auto via ${how}`)
  } catch (err) {
    await $.store.set('lastError', `econome compaction: ${String(err)}`).catch(() => {})
  } finally {
    isCompacting = false
  }
}

// /eco compacte: compacts now, whatever the threshold.
async function forceCompact($: any): Promise<void> {
  try {
    const how = await runCompact($)
    await $.store.set('lastCompact', `manuel via ${how}`)
    $.ui.toast(`econome: compaction lancée (${how}).`)
  } catch (err) {
    $.ui.toast(`econome: compaction échouée: ${String(err)}`)
  }
}

// Registers the command and tools once per module load. Called from
// session.start, turn.start and every prompt, since a mod loaded mid-session
// may not see session.start. A failure is kept in the store for /eco.
async function ensure($: any): Promise<void> {
  if (isReady) return
  try {
    cfg = { ...DEFAULT_CFG, ...(((await $.store.get('cfg')) as Partial<Cfg> | undefined) ?? {}) }
    // v0.4: old default threshold 50k -> 30k; default hidden connectors added once.
    if (!(await $.store.get('migr4'))) {
      if (cfg.seuil === 50) await $.store.set('cfg', { ...cfg, seuil: (cfg.seuil = 30) })
      const h = (await $.store.get('hidden')) as string[] | undefined
      if (h) await $.store.set('hidden', [...new Set([...h, ...DEFAULT_HIDDEN])])
      await $.store.set('migr4', true)
    }
    if (!(await $.store.get('seeded'))) {
      if (!(await getMems($)).length) await $.store.set('mems', SEED.mems)
      await $.store.set('toolUse', { ...SEED.toolUse, ...(await getToolUse($)) })
      await $.store.set('seeded', true)
    }
    // v4: ultra becomes the default style; move users still on court once.
    if (!(await $.store.get('styleV4'))) {
      if (cfg.style === 'court') await saveCfg($, { ...cfg, style: 'ultra' })
      await $.store.set('styleV4', true)
    }
    await $.command.register({
      name: 'eco',
      description: 'econome: stats | style | effort | dedup | outils | jours | agents | deleguer | echanges | compact | seuil | garder | compacte | audit | hide | show | mem | reset',
      argumentHint: 'stats|style|effort|outils|agents|audit|mem|reset',
    })
    await $.tool.register({
      name: 'mem_save',
      description:
        'Save one durable fact (user preference, decision, path, convention) as one short line. Not for chat-only details.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The fact, one line.' },
          keys: { type: 'array', items: { type: 'string' }, description: 'Search keywords.' },
        },
        required: ['text'],
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'mem_find',
      description: 'Search saved facts and archived earlier exchanges (this and past conversations) by keywords. Use before asking the user something they may have told before, or to recall an older part of the conversation.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      isDeferred: false,
      isReadOnly: true,
    })
    await $.tool.register({
      name: 'mem_forget',
      description: 'Delete a saved fact by id (wrong or outdated).',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      isDeferred: false,
    })
    isReady = true
    await $.store.set('lastError', null)
    await showStatus($)
  } catch (err) {
    const msg = `econome setup failed: ${String(err)}`
    await $.store.set('lastError', msg).catch(() => {})
    $.ui.toast(msg)
  }
}

function fmtMeter(m: Meter): string[] {
  if (!m.turns) return ['Budget: pas encore de tour mesuré.']
  const total = m.inp + m.cr + m.cw + m.out + m.sub
  const pct = (n: number) => `${Math.round((n / total) * 100)}%`
  return [
    `Budget (estimation, ${m.turns} tours): ~${Math.round(total / m.turns / 1000)}k unités/tour, ${(m.reqs / m.turns).toFixed(1)} requêtes/tour`,
    `  sortie+réflexion ${pct(m.out)}, écriture cache ${pct(m.cw)}, relecture contexte ${pct(m.cr)}, entrée ${pct(m.inp)}, sous-agents ${pct(m.sub)}`,
  ]
}

function fmtUsage(u: Record<string, UsageRow>): string[] {
  const rows = Object.entries(u)
  if (!rows.length) return ['Usage: pas encore de requête mesurée.']
  return [
    'Usage réel par requête (moyenne):',
    ...rows.map(
      ([k, r]) =>
        `  ${k}: ${r.steps} requêtes, sortie ~${Math.round(r.out / r.steps)} tok, contexte ~${Math.round(r.ctx / r.steps)} tok`,
    ),
  ]
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    described.clear()
    deferredNow.clear()
    await ensure($)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    await ensure($)
    return next(e)
  })

  // 1. Reply style + memory index, in the system prompt (cached once per thread).
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    lastSections = r.sections.map(s => ({ id: s.id, chars: s.text.length }))
    const extra: { id: string; text: string; scope: 'session' }[] = []
    if (cfg.style !== 'off') {
      extra.push({
        id: 'econome:style',
        text: STYLE_BASE + (cfg.style === 'ultra' ? STYLE_ULTRA : ''),
        scope: 'session',
      })
    }
    const mems = await getMems($)
    const top = [...mems].sort((a, b) => b.hits - a.hits || b.ts - a.ts).slice(0, 8)
    extra.push({
      id: 'econome:memory',
      text: [
        'econome memory: save durable facts with mem_save (one line); search with mem_find before asking the user again or to recall older exchanges folded out of the context. Relevant facts and archived exchanges are attached to prompts.',
        top.length ? `Most used facts:\n${top.map(m => `- ${m.text}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      scope: 'session',
    })
    return { sections: [...r.sections, ...extra] }
  })

  // 2. Thinking: cap effort on simple prompts; 5. measure every request.
  on('turn.step', async function* ($, e, next) {
    let input = e
    const rank = typeof e.effort === 'string' ? EFFORT_RANK[e.effort] : undefined
    if (!e.agentId && cfg.effort === 'auto' && lastSimple && rank !== undefined && rank > 0) {
      input = { ...e, effort: 'low' as const }
      await bumpStats($, { effortCaps: 1 })
    }
    const r = yield* next(input)
    const u = r?.usage
    if (u) {
      const key = `${cfg.style}${input.effort === 'low' && lastSimple ? '+low' : ''}`
      const ctx = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      await addUsage($, key, u.output_tokens, ctx).catch(() => {})
      const w = modelWeight(input.model)
      const part = {
        inp: u.input_tokens * w,
        cr: u.cache_read_input_tokens * 0.1 * w,
        cw: u.cache_creation_input_tokens * 2 * w,
        out: u.output_tokens * 5 * w,
      }
      await addMeter(
        $,
        e.agentId ? { sub: part.inp + part.cr + part.cw + part.out } : { reqs: 1, ...part },
      ).catch(() => {})
      const inForce = e.agentId ? 0 : Number((await $.store.get('compactInForce')) ?? 0)
      if (inForce) await bumpStats($, { reuseTok: inForce }).catch(() => {})
    }
    return r
  })

  // 3a. Clean and trim tool results before they are stored and sent.
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    const origin = e.origin as any
    const tool = origin?.kind === 'tool' ? String(origin.tool) : ''
    if (tool) await markToolUse($, tool).catch(() => {})
    if (NO_TRIM.has(tool) || tool.startsWith('mcp__econome__')) return next(e)
    const content = e.message.content
    if (!Array.isArray(content)) return next(e)

    let saved = 0
    let trimmed = 0
    const fix = (block: any): any => {
      if (block?.type === 'text' && typeof block.text === 'string') {
        const r = cleanText(block.text)
        saved += r.saved
        if (r.text.length < block.text.length - 1000) trimmed++
        return r.saved ? { ...block, text: r.text } : block
      }
      if (block?.type === 'tool_result') {
        if (typeof block.content === 'string') {
          const r = cleanText(block.content)
          saved += r.saved
          if (r.text.length < block.content.length - 1000) trimmed++
          return r.saved ? { ...block, content: r.text } : block
        }
        if (Array.isArray(block.content)) return { ...block, content: block.content.map(fix) }
      }
      return block
    }
    const newContent = content.map(fix)
    if (!saved) return next(e)
    await bumpStats($, { cuts: trimmed, cutChars: saved })
    return next({ ...e, message: { ...e.message, content: newContent } } as typeof e)
  }).catch(($, e, next) => next(e))

  // 3b. Keep a reminder repeated word for word on every prompt in full only once.
  on('session.append', { door: 'hook-context' }, async ($, e, next) => {
    if (!cfg.dedup) return next(e)
    const key = e.agentId ?? 'main'
    const seen = seenContext.get(key) ?? new Set<string>()
    seenContext.set(key, seen)

    let saved = 0
    const fixText = (t: string): string => {
      if (t.length < 150) return t
      if (!seen.has(t)) {
        seen.add(t)
        if (t.length <= CTX_CAP) return t
        const cut = `${t.slice(0, CTX_CAP)}
[econome: rappel coupé, ${t.length - CTX_CAP} car. retirés]`
        saved += t.length - cut.length
        return cut
      }
      const short = `[econome: même rappel que plus haut: «${t.replace(/\s+/g, ' ').slice(0, 60)}…»]`
      saved += t.length - short.length
      return short
    }
    const content = e.message.content as any
    let newContent: any = content
    if (typeof content === 'string') newContent = fixText(content)
    else if (Array.isArray(content))
      newContent = content.map((b: any) =>
        b?.type === 'text' && typeof b.text === 'string' ? { ...b, text: fixText(b.text) } : b,
      )
    if (!saved) return next(e)
    await bumpStats($, { dedups: 1, dedupChars: saved })
    return next({ ...e, message: { ...e.message, content: newContent } } as typeof e)
  }).catch(($, e, next) => next(e))

  // 6. Journal compaction. At the end of a main-conversation turn, check the
  // context size once the turn has finished (compact rejects during a turn).
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) {
      await addMeter($, { turns: 1 }).catch(() => {})
      await showStatus($).catch(() => {})
    }
    if (!e.agentId && cfg.compact === 'journal' && (await getSince($)) > cfg.garder) {
      $.clock.after(1500, () => {
        void autoCompact($)
      })
    }
    return r
  }).catch(($, e, next) => next(e))

  // Compactions of the main conversation are answered here, with no
  // summarizer call: older exchanges become journal lines, the last `garder`
  // exchanges stay whole. `/compact <instructions>` keeps core's summary.
  on('session.compact', async ($, e, next) => {
    if (e.agentId || cfg.compact !== 'journal' || e.trigger === 'precompute') return next(e)
    // A /compact with instructions asks for core's summary: leave it to core.
    if (e.trigger === 'manual' && e.instructions?.trim()) return next(e)
    const built = buildJournal(e.messages as readonly Msg[], cfg.garder)
    if (!built) return next(e)
    await addArchive($, built.archived)
    const before = e.messages.reduce((n, m) => n + m.text.length + JSON.stringify(m.toolUses).length, 0)
    const after = built.msgs.reduce((n, m) => n + m.text.length + JSON.stringify(m.toolUses).length, 0)
    await $.store.set('sinceCompact', 0)
    seenContext.delete('main')
    attached.clear()
    delegShown = false
    const removed = Math.max(0, Math.round((before - after) / 4))
    await $.store.set('compactInForce', removed)
    await bumpStats($, { compactions: 1, compactSavedTok: removed })
    return { messages: built.msgs as any }
  }).catch(($, e, next) => next(e))

  // After a compaction the first copies may be gone: keep the next ones in full.
  on('session.append', { door: 'compaction' }, async ($, e, next) => {
    seenContext.delete(e.agentId ?? 'main')
    attached.clear()
    return next(e)
  }).catch(($, e, next) => next(e))

  // 3c. Hide tool families the user turned off with /eco hide.
  on('tool.list', async ($, e, next) => {
    const listed = await next(e)
    const hidden = await getHidden($)
    if (listed.value === undefined || !hidden.length) return listed
    return { value: listed.value.filter(t => !hidden.some(p => t.name.startsWith(p))) }
  }).catch(($, e, next) => next(e))

  // 6. Tools unused for `jours` days wait behind ToolSearch: their schemas
  // leave every request. Placement applies from the next thread or /clear.
  on('tool.describe', async ($, e, next) => {
    const r = await next(e)
    if (cfg.outils !== 'auto' || e.isDeferred || r.isDeferred === true) return r
    if (KEEP_TOOLS.has(e.tool) || e.tool.startsWith('mcp__econome__')) return r
    // Described again after a compaction: keep the same placement.
    if (deferredNow.has(e.tool)) return { ...r, isDeferred: true }
    // Any other later firing (a load through ToolSearch): leave it.
    if (described.has(e.tool)) return r
    described.add(e.tool)
    const used = (await getToolUse($))[e.tool] ?? 0
    if (Date.now() - used < cfg.jours * DAY) return r
    deferredNow.add(e.tool)
    return { ...r, isDeferred: true }
  }).catch(($, e, next) => next(e))

  // 7. Subagents that name no model: general ones on Sonnet, search on Haiku,
  // when the main model is Opus or Fable. Forks always inherit.
  on('agent.spawn', async ($, e, next) => {
    const model = AGENT_MODEL[e.subagentType]
    if (cfg.agents !== 'auto' || e.fork || e.model || !model || !/opus|fable/i.test(e.parentModel)) return next(e)
    await bumpStats($, { agentsCheap: 1 })
    return next({ ...e, model })
  }).catch(($, e, next) => next(e))

  // 2 + 4. Classify the prompt; attach matching facts not attached yet.
  on('prompt.submit', async ($, e, next) => {
    await ensure($)
    if (e.command || !e.text) return next(e)
    lastSimple = isSimple(e.text)
    exchanges++
    if (cfg.deleguer === 'auto' && !delegShown && exchanges >= cfg.echanges) {
      delegShown = true
      await bumpStats($, { delegNotices: 1 })
      e = { ...e, context: [...(e.context ?? []), DELEG_NOTE] }
    }
    await $.store.set('sinceCompact', (await getSince($)) + 1)
    const mems = await getMems($)
    const hits = best(mems, e.text, 3, 2).filter(m => !attached.has(m.id))
    const past = best(await getArchive($), e.text, 4, 3).filter(m => !attached.has(m.id)).slice(0, 2)
    for (const m of past) attached.add(m.id)
    const pastCtx = past.length ? `econome, échanges archivés liés:\n${past.map(m => `- ${m.text}`).join('\n')}` : ''
    if (!hits.length) return next(pastCtx ? { ...e, context: [...(e.context ?? []), pastCtx] } : e)
    for (const m of hits) attached.add(m.id)
    const ids = new Set(hits.map(m => m.id))
    await $.store.set(
      'mems',
      mems.map(m => (ids.has(m.id) ? { ...m, hits: m.hits + 1 } : m)),
    )
    const ctx = `econome, faits mémorisés liés:\n${hits.map(m => `- [${m.id}] ${m.text}`).join('\n')}`
    return next({ ...e, context: [...(e.context ?? []), ctx, ...(pastCtx ? [pastCtx] : [])] })
  }).catch(($, e, next) => next(e))

  // 4. Memory tools.
  on('tool.call', { tool: 'mcp__econome__mem_save' }, async ($, e) => {
    const input = (e as any).input ?? e
    const text = String(input.text ?? '').trim().slice(0, 300)
    if (!text) return { deny: 'text is empty' }
    const mems = await getMems($)
    const dup = best(mems, text, 1, Math.max(3, Math.ceil(words(text).length * 0.8)))[0]
    if (dup) return { result: `Already saved as [${dup.id}]: ${dup.text}` }
    const id = Date.now().toString(36)
    const keys = [...new Set([...(input.keys ?? []).map(String), ...words(text)])].slice(0, 12)
    await $.store.set('mems', [...mems, { id, text, keys, ts: Date.now(), hits: 0 }].slice(-500))
    return { result: `Saved [${id}]` }
  }).catch(() => ({ deny: 'econome: memory tool failed.' }))

  on('tool.call', { tool: 'mcp__econome__mem_find' }, async ($, e) => {
    const input = (e as any).input ?? e
    const q = String(input.query ?? '')
    const hits = best(await getMems($), q, 5, 1).map(m => `[${m.id}] ${m.text}`)
    const past = best(await getArchive($), q, 6, 2).map(m => `[archive] ${m.text}`)
    const all = [...hits, ...past]
    return { result: all.length ? all.join('\n') : 'No match.' }
  }).catch(() => ({ deny: 'econome: memory tool failed.' }))

  on('tool.call', { tool: 'mcp__econome__mem_forget' }, async ($, e) => {
    const input = (e as any).input ?? e
    const mems = await getMems($)
    const left = mems.filter(m => m.id !== String(input.id))
    await $.store.set('mems', left)
    return { result: left.length < mems.length ? 'Deleted.' : 'No such id.' }
  }).catch(() => ({ deny: 'econome: memory tool failed.' }))

  // /eco command.
  on('command.run', { command: 'eco' }, async ($, e) => {
    const [sub = 'stats', arg = ''] = e.args.trim().split(/\s+/)
    const later = 'Effet au prochain fil (nouvelle session ou /compact).'

    if (sub === 'style') {
      if (!['off', 'court', 'ultra'].includes(arg)) return { text: `Style actuel: ${cfg.style}. Usage: /eco style off|court|ultra` }
      await saveCfg($, { ...cfg, style: arg as Style })
      return { text: `Style: ${arg}. ${later}` }
    }
    if (sub === 'effort') {
      if (!['auto', 'off'].includes(arg)) return { text: `Effort: ${cfg.effort}. Usage: /eco effort auto|off` }
      await saveCfg($, { ...cfg, effort: arg as EffortMode })
      return { text: `Effort: ${arg}. Effet immédiat.` }
    }
    if (sub === 'dedup') {
      if (!['on', 'off'].includes(arg)) return { text: `Dédup: ${cfg.dedup ? 'on' : 'off'}. Usage: /eco dedup on|off` }
      await saveCfg($, { ...cfg, dedup: arg === 'on' })
      return { text: `Dédup: ${arg}. Effet immédiat.` }
    }
    if (sub === 'compact') {
      if (!['journal', 'off'].includes(arg)) return { text: `Compaction: ${cfg.compact}. Usage: /eco compact journal|off` }
      await saveCfg($, { ...cfg, compact: arg as CompactMode })
      return { text: `Compaction: ${arg}.` }
    }
    if (sub === 'seuil' || sub === 'garder') {
      const n = Number(arg)
      const ok = sub === 'seuil' ? n >= 30 && n <= 900 : n >= 1 && n <= 10
      if (!ok) return { text: sub === 'seuil' ? `Seuil: ${cfg.seuil}k. Usage: /eco seuil 30-900 (milliers de tokens)` : `Garder: ${cfg.garder}. Usage: /eco garder 1-10 (échanges gardés entiers)` }
      await saveCfg($, { ...cfg, [sub]: n })
      return { text: sub === 'seuil' ? `Seuil: ${n}k tokens.` : `Garder: ${n} échanges.` }
    }
    if (sub === 'outils' || sub === 'agents') {
      if (!['auto', 'off'].includes(arg)) return { text: `${sub}: ${cfg[sub]}. Usage: /eco ${sub} auto|off` }
      await saveCfg($, { ...cfg, [sub]: arg as OnOff })
      return { text: `${sub}: ${arg}. ${sub === 'outils' ? 'Effet au prochain fil (nouvelle session ou /clear).' : 'Effet immédiat.'}` }
    }
    if (sub === 'deleguer') {
      if (!['auto', 'off'].includes(arg)) return { text: `Délégation: ${cfg.deleguer} (après ${cfg.echanges} échanges; ${exchanges} dans cette session). Usage: /eco deleguer auto|off` }
      await saveCfg($, { ...cfg, deleguer: arg as OnOff })
      if (arg === 'off') delegShown = false
      return { text: `Délégation: ${arg}. Effet au prochain message.` }
    }
    if (sub === 'echanges') {
      const n = Number(arg)
      if (!(n >= 3 && n <= 100)) return { text: `Échanges: ${cfg.echanges}. Usage: /eco echanges 3-100 (échanges avant de déléguer aux sous-agents)` }
      await saveCfg($, { ...cfg, echanges: n })
      return { text: `Délégation après ${n} échanges.` }
    }
    if (sub === 'jours') {
      const n = Number(arg)
      if (!(n >= 1 && n <= 90)) return { text: `Jours: ${cfg.jours}. Usage: /eco jours 1-90 (outil inutilisé depuis N jours = chargé à la demande)` }
      await saveCfg($, { ...cfg, jours: n })
      return { text: `Jours: ${n}. Effet au prochain fil.` }
    }
    if (sub === 'compacte') {
      // compact can't run under this command's turn: run it just after.
      $.clock.after(500, () => {
        void forceCompact($)
      })
      return { text: 'Compaction lancée. Vérifie avec /context dans quelques secondes.' }
    }
    if (sub === 'reset') {
      await $.store.set('stats', EMPTY_STATS)
      await $.store.set('usage', {})
      await $.store.set('meter', EMPTY_METER)
      await showStatus($)
      return { text: 'Stats remises à zéro.' }
    }
    if (sub === 'hide' || sub === 'show') {
      if (!arg) return { text: `Usage: /eco ${sub} <préfixe d'outil, ex. mcp__slack>` }
      const h = await getHidden($)
      const list = sub === 'hide' ? [...new Set([...h, arg])] : h.filter(p => p !== arg)
      await $.store.set('hidden', list)
      await $.ui.invalidate('tool.list')
      return { text: `Masqués: ${list.join(', ') || 'aucun'}. ${later}` }
    }
    if (sub === 'audit') {
      const tools = await $.tool.list()
      const fam = new Map<string, number>()
      for (const t of tools) {
        const k = t.name.startsWith('mcp__') ? t.name.split('__').slice(0, 2).join('__') : '(intégrés)'
        fam.set(k, (fam.get(k) ?? 0) + 1)
      }
      const famLines = [...fam].sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${n}\t${k}`)
      const secLines = [...lastSections]
        .sort((a, b) => b.chars - a.chars)
        .map(s => `  ~${Math.round(s.chars / 4)} tok\t${s.id}`)
      const total = lastSections.reduce((n, s) => n + s.chars, 0)
      return {
        text: [
          total ? `Prompt système: ~${Math.round(total / 4)} tokens` : 'Prompt système: pas encore mesuré.',
          ...secLines,
          `Outils par famille (${tools.length}):`,
          ...famLines,
          `Masqués: ${(await getHidden($)).join(', ') || 'aucun'}`,
        ].join('\n'),
        isTextDisplayOnly: true,
      }
    }
    if (sub === 'mem') {
      const mems = await getMems($)
      return {
        text: mems.length ? mems.map(m => `[${m.id}] (${m.hits}) ${m.text}`).join('\n') : 'Mémoire vide.',
        isTextDisplayOnly: true,
      }
    }
    const st = await getStats($)
    const err = await $.store.get('lastError')
    const lastCompact = await $.store.get('lastCompact')
    return {
      text: [
        err ? String(err) : '',
        `Réglages: style ${cfg.style}, effort ${cfg.effort}, dédup ${cfg.dedup ? 'on' : 'off'}, outils ${cfg.outils} (${cfg.jours} j), agents ${cfg.agents}`,
        ...fmtMeter((MEASURE = await getMeter($))),
        `Outils chargés à la demande ce fil: ${deferredNow.size}${deferredNow.size ? ` (${[...deferredNow].slice(0, 12).join(', ')}${deferredNow.size > 12 ? '…' : ''})` : ''}`,
        `Sous-agents passés sur un modèle moins cher: ${st.agentsCheap}`,
        `Délégation ${cfg.deleguer} (après ${cfg.echanges} échanges, ${exchanges} dans cette session): consigne donnée ${st.delegNotices ?? 0} fois`,
        `Sorties d'outils: ${st.cuts} coupées, ~${Math.round(st.cutChars / 4)} tokens évités`,
        `Total évité (sorties + rappels + contexte compacté non renvoyé): ~${Math.round((st.cutChars + st.dedupChars) / 4 + st.reuseTok)} tokens`,
        (() => {
          const m = MEASURE
          const ev = Math.round((st.cutChars + st.dedupChars) / 4 + st.reuseTok)
          const tot = m.inp + m.cr + m.cw
          return tot ? `Mesure: entrée réelle ~${tot} tokens, sans econome ~${tot + ev} → ${Math.round((100 * ev) / (tot + ev))}% évités` : ''
        })(),
        `Rappels répétés: ${st.dedups} raccourcis, ~${Math.round(st.dedupChars / 4)} tokens évités`,
        `Effort baissé à low: ${st.effortCaps} requêtes`,
        `Compaction ${cfg.compact} (seuil ${cfg.seuil}k, garde ${cfg.garder}): ${st.compactions} faites, ~${st.compactSavedTok} tokens retirés du contexte${lastCompact ? ` (dernière: ${lastCompact})` : ''}`,
        ...fmtUsage(await getUsage($)),
        `Mémoire: ${(await getMems($)).length} faits`,
      ]
        .filter(Boolean)
        .join('\n'),
      isTextDisplayOnly: true,
    }
  })
}
