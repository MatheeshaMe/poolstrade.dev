export const EXPLORER = "https://robinhoodchain.blockscout.com";

export function explorerAddress(addr: string): string {
  return `${EXPLORER}/address/${addr}`;
}

export function explorerTx(hash: string): string {
  return `${EXPLORER}/tx/${hash}`;
}

export function explorerToken(addr: string): string {
  return `${EXPLORER}/token/${addr}`;
}
