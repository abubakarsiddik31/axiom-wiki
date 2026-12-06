#!/usr/bin/env node
// Launcher. It only checks the Node.js version and then loads the real CLI
// (bin/cli.ts) with a dynamic import. A static import would be hoisted above
// the check, and an unsupported Node would crash inside a dependency before we
// could explain anything.
import { checkNodeVersion } from '../src/node-version.js'

if (!checkNodeVersion()) {
  process.exit(1)
}

await import('./cli.js')
