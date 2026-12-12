export interface Installation {
  windows?: boolean;
  state: "missing" | "update" | "repair" | "current";
  revision: string;
  version: string;
  extension: string;
  extensionId: string;
  extensionBuild: string;
  hostBuild: string;
  chrome: boolean;
  node: string;
  blocked: string | null;
  socketPath: string;
  otherId: boolean;
  previousSocket: string | null;
  previousId: string | null;
}
export function unpackedId(directory: string, platform?: NodeJS.Platform): string;
export function createInstaller(options?: {
  project?: string;
  userHome?: string;
  local?: string;
  registry?: { read: () => string | null; write: (value: string | null) => void };
  windowsLauncher?: string;
  node?: string;
  platform?: NodeJS.Platform;
  manual?: { extensionId: string; socketPath: string };
  buildHelper?: (src: string, out: string) => Promise<void>;
  replace?: (from: string, to: string) => void;
}): {
  inspect: () => Installation;
  install: (revision: string, confirmMigration?: boolean) => Promise<Installation>;
};
