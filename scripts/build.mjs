import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = join(root, 'src')
const outputDir = join(root, 'lib')

// `build` starts from a clean JavaScript output; declaration emission follows.
rmSync(outputDir, { recursive: true, force: true })
mkdirSync(outputDir, { recursive: true })

for (const fileName of readdirSync(sourceDir).filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))) {
  const source = readFileSync(join(sourceDir, fileName), 'utf8')
  const javascript = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: fileName })
  writeFileSync(join(outputDir, fileName.replace(/\.ts$/, '.js')), javascript)
}

console.log('Built JavaScript into lib/')
