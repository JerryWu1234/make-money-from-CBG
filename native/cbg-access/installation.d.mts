export interface Installation {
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
export function unpackedId(directory: string): string;
export function createInstaller(options?: {
  project?: string;
  userHome?: string;
  node?: string;
  platform?: NodeJS.Platform;
  manual?: { extensionId: string; socketPath: string };
  buildHelper?: (src: string, out: string) => Promise<void>;
  replace?: (from: string, to: string) => void;
}): {
  inspect: () => Installation;
  install: (revision: string, confirmMigration?: boolean) => Promise<Installation>;
};
