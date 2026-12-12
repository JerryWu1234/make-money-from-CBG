import type { Server, Socket } from "node:net";
export function bridgeAddress(project: string, platform?: NodeJS.Platform): string;
export function registeredKey(address: string, local?: string): Buffer | null;
export function pipeServer(
  address: string,
  accept: (peer: Socket) => void,
  key?: (address: string) => Buffer | null,
): Server;
export function connectPipe(address: string, secret: string): Socket;
