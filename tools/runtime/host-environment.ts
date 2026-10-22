import { homedir } from 'node:os'
import { join } from 'node:path'

export function prepareNativeEnvironment(): void {
  const configured = process.env.DSH_HOME
  if (!configured || configured.trim().length === 0) process.env.DSH_HOME = join(homedir(), '.dsh-native')
}
