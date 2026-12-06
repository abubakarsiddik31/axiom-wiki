import type { Check } from './context.js'
import { captureChecks } from './checks-capture.js'
import { miscChecks } from './checks-misc.js'
import { pairingChecks } from './checks-pairing.js'

export const allChecks: Check[] = [...pairingChecks, ...captureChecks, ...miscChecks]
