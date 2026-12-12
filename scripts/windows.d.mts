export function chromeExecutable(
  env?: NodeJS.ProcessEnv,
  exists?: (file: string) => boolean,
): string | undefined;
export function windowsOpenFiles(directory: string, timeoutMs?: number): Promise<string[]>;
export function windowsCodex(
  cli: string,
  env: NodeJS.ProcessEnv,
): { executable: string; env: Record<string, string> };
export function ensureRuntime(project?: string): string;
