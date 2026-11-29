/** omp's settings registry, resolved by omp's extension loader onto the host binary (see omp docs/extensions.md, "Runtime setting overrides"). */
declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  type SettingHandle = { isConfigured(scope: unknown): boolean; override(scope: unknown, value: unknown): void };
  export function lookup(id: string): SettingHandle | undefined;
}
