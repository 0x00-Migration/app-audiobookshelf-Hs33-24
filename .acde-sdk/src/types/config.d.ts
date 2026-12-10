import type { AppManifest, Capabilities, IconName, ShellModule } from './manifest'

export type AcdeConfig = AppConfig | DesktopConfig

export interface ConfigCommon {
  readonly $schema?: string
  readonly name?: string
  readonly version?: string
  readonly apiLevel?: number
  readonly public?: string
}

export interface WindowAppConfig {
  readonly id?: string
  readonly label?: string
  readonly icon?: IconName
  readonly entry?: string
  readonly capabilities?: Capabilities
  readonly optional?: readonly string[]
  readonly services?: readonly string[]
  readonly heapMb?: number
  readonly size?: readonly [number, number]
  readonly multiple?: boolean
  readonly frame?: AppManifest['frame']
  readonly window?: AppManifest['window']
  readonly lifecycle?: AppManifest['lifecycle']
  readonly actions?: AppManifest['actions']
  readonly mimeTypes?: readonly string[]
  readonly backend?: false | BackendConfig
}

export interface BackendConfig {
  readonly entry?: string
  readonly port?: number
  readonly lifetime?: import('./manifest').BackendLifetime
  readonly files?: readonly string[]
  /**
   * Loopback ports on the user's machine the backend may reach, such as its own database's: inside the backend
   * 127.0.0.1:<port> reaches the machine's 127.0.0.1:<port>, and nothing else on it. At most 8, each 1024 or higher,
   * not 3128, 3129 or 5252, not the backend's own port and not in the ephemeral range 32768-60999. acdev check names
   * a port that breaks these rules; the runtime drops it with a warning and installs the app anyway.
   */
  readonly localPorts?: readonly number[]
}

export interface ServiceConfig {
  readonly module: string
  readonly modules?: readonly ShellModule[]
}

export type Framework = 'auto' | 'none' | 'next' | 'nuxt' | 'sveltekit' | 'astro' | 'react-router' | 'remix' | 'angular' | 'vite' | 'cra' | 'script'

export interface AppConfig extends ConfigCommon, WindowAppConfig {
  readonly type: 'app'
  readonly framework?: Framework
}

export interface DesktopConfig extends ConfigCommon {
  readonly type: 'desktop'
  readonly id?: string
  readonly label?: string
  readonly description?: string
  readonly entry?: string
  readonly heapMb?: number
  readonly services?: Readonly<Record<string, string | ServiceConfig>>
  readonly apps?: readonly (WindowAppConfig & { readonly id: string; readonly entry: string })[]
}
