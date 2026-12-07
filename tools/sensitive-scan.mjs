#!/usr/bin/env node
/**
 * Sensitive-information scan for the public repository.
 *
 * Why this exists: this plugin was extracted from a working deployment. A
 * deployment is exactly the thing that accumulates machine paths, account names
 * and vendor ids. Publishing it verbatim would leak configuration, so the check
 * is mechanical rather than "I looked at it and it seemed fine".
 *
 * What it flags
 * -------------
 *   1. absolute Windows / POSIX paths (`E:\...`, `C:/...`, `/home/<name>/...`)
 *   2. anything shaped like a credential (`sk-...`, `Bearer <long>`,
 *      `api_key: "..."`, private key blocks)
 *   3. **the provider ids of the machine it runs on** — read from the local
 *      state file, never hardcoded here, so this script stays publishable.
 *
 * Usage
 * -----
 *   node tools/sensitive-scan.mjs            # scan this repo, exit 1 on findings
 *   node tools/sensitive-scan.mjs --list     # also print the dynamic blacklist
 *
 * The detector does not scan itself (it necessarily contains the patterns).
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = relative(root, fileURLToPath(import.meta.url)).replace(/\\/g, '/')

const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', '.local'])
const SKIP_FILES = new Set([SELF, 'LOCAL-NOTES.md', 'RESTART-OP.md'])
const TEXT_EXT = /\.(js|mjs|cjs|ts|json|yml|yaml|md|txt|svg|css|html)$/i
const MAX_BYTES = 2 * 1024 * 1024

/** Structural rules. Each pattern describes a shape, not a specific secret. */
const RULES = [
  { name: 'absolute path', re: /(^|[\s'"`(])(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+[\\/])/ },
  { name: 'home directory', re: /(Users[\\/]{1,2}[A-Za-z0-9._-]+|Users[\\/]{1,2}%|(?:\/home|\/Users)\/[A-Za-z0-9._-]{2,})/ },
  { name: 'env-var user path', re: /%USERPROFILE%|\$HOME\/[A-Za-z0-9._-]{2,}/ },
  { name: 'credential-like token', re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/ },
  { name: 'assigned secret', re: /\b(?:api[_-]?key|apikey|secret|token|password|passwd)\b\s*[:=]\s*["'][^"'\s]{12,}["']/i },
  { name: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
]

/** Provider ids live on this machine only; read them at runtime. */
function localProviderIds() {
  const paths = [
    join(homedir(), '.dsh', 'model-health', 'state.json'),
    join(process.env.APPDATA ?? '', '@deepseek-ai', 'dsh-desktop', 'model-health', 'state.json'),
  ]
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      const ids = Object.keys(parsed?.providers ?? {})
      if (ids.length) return ids.filter((id) => /^[A-Za-z0-9._-]{3,}$/.test(id))
    } catch {
      // Unreadable state is not a reason to abort the scan.
    }
  }
  return []
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const path = join(dir, entry)
    let stat
    try {
      stat = statSync(path)
    } catch {
      continue
    }
    if (stat.isDirectory()) walk(path, out)
    else if (stat.isFile()) out.push(path)
  }
  return out
}

const findings = []
const record = (file, line, name, text) => {
  const trimmed = text.trim().slice(0, 100)
  findings.push({ file, line, name, text: trimmed })
}

const providers = localProviderIds()
const providerRules = providers.map((id) => ({
  name: `configured provider id`,
  re: new RegExp(`(^|[^A-Za-z0-9_.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_.-]|$)`, 'i'),
}))

if (process.argv.includes('--list')) {
  console.log(`dynamic blacklist (${providers.length}): ${providers.join(', ') || '(none found)'}`)
}

for (const path of walk(root)) {
  const rel = relative(root, path).replace(/\\/g, '/')
  if (SKIP_FILES.has(rel)) continue
  if (!TEXT_EXT.test(path)) continue
  let text
  try {
    if (statSync(path).size > MAX_BYTES) continue
    text = readFileSync(path, 'utf8')
  } catch {
    continue
  }
  const lines = text.split(/\r?\n/)
  for (let index = 1; index <= lines.length; index += 1) {
    const line = lines[index - 1]
    for (const rule of RULES) {
      if (rule.re.test(line)) record(rel, index, rule.name, line)
    }
    for (const rule of providerRules) {
      if (rule.re.test(line)) record(rel, index, rule.name, line)
    }
  }
}

if (findings.length === 0) {
  console.log(`sensitive-scan: clean (${providers.length} provider ids checked, ${walk(root).length} files scanned)`)
  process.exit(0)
}

console.error(`sensitive-scan: ${findings.length} finding(s)`)
for (const item of findings.slice(0, 100)) {
  console.error(`  ${item.file}:${item.line}  [${item.name}]  ${item.text}`)
}
if (findings.length > 100) console.error(`  ... and ${findings.length - 100} more`)
process.exit(1)
