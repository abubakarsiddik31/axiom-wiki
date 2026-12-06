// Bundles the extension into apps/extension/dist, ready for "Load unpacked".
// `node scripts/build.mjs` builds once; add `--watch` to rebuild on change.
import { build, context } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const watch = process.argv.includes('--watch')

const options = {
  entryPoints: {
    background: path.join(root, 'src/background.ts'),
    popup: path.join(root, 'src/popup/popup.ts'),
    options: path.join(root, 'src/options/options.ts'),
    article: path.join(root, 'src/page/article.ts'),
  },
  outdir: dist,
  bundle: true,
  format: 'iife',
  target: 'chrome116',
  platform: 'browser',
  // Readable output: the page functions that are injected with `executeScript`
  // are serialized from their source, so nothing may be minified or renamed.
  minify: false,
  keepNames: false,
  sourcemap: false,
  logLevel: 'info',
}

function copyStatic() {
  fs.mkdirSync(dist, { recursive: true })
  for (const file of ['manifest.json', 'popup.html', 'options.html', 'styles.css']) {
    fs.copyFileSync(path.join(root, file), path.join(dist, file))
  }
  fs.cpSync(path.join(root, 'icons'), path.join(dist, 'icons'), { recursive: true })
}

fs.rmSync(dist, { recursive: true, force: true })
copyStatic()

if (watch) {
  const ctx = await context(options)
  await ctx.watch()
  fs.watch(root, { recursive: false }, () => copyStatic())
  console.log('Watching apps/extension. Reload the extension in chrome://extensions after a change.')
} else {
  await build(options)
  console.log(`Built the extension in ${path.relative(process.cwd(), dist) || dist}`)
}
