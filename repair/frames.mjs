import { readFileSync } from 'node:fs'
import { SourceMap } from 'node:module'

// The map and the TypeScript snapshot must belong to the very same deployment.
const payload = JSON.parse(readFileSync('/app/index.js.map', 'utf8'))
const map = new SourceMap(payload)
const approved = new Map()
for (const [index, source] of payload.sources.entries()) {
  const file = source.replaceAll('\\', '/').match(/^(?:\.\.?\/)*(src\/[a-z-]+\.ts)$/)?.[1]
  if (!file || !payload.sourcesContent?.[index]) continue
  const text = readFileSync(`/app/${file}`, 'utf8')
  if (text.replaceAll('\r\n', '\n') === payload.sourcesContent[index].replaceAll('\r\n', '\n')) {
    approved.set(source, file)
  }
}
const result = []
for (const frame of JSON.parse(readFileSync(0, 'utf8'))) {
  if (frame.path === 'index.js') {
    const entry = map.findEntry(frame.line - 1, frame.column - 1)
    const path = approved.get(entry.originalSource)
    if (path && entry.generatedLine === frame.line - 1) {
      result.push({ path, line: entry.originalLine + 1, column: entry.originalColumn + 1 })
    }
  } else if ([...approved.values()].includes(frame.path)) {
    result.push(frame)
  }
}
process.stdout.write(JSON.stringify(result))
