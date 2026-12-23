const LOOPBACK = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[?::1?\]?|host\.docker\.internal)$/i;

/** Whether a host, with a port or without, names this machine wherever it is asked. */
export function isLoopback(host: string): boolean {
  return LOOPBACK.test(host) || LOOPBACK.test(host.replace(/:\d*$/, ''));
}

/** The scheme, host and port of an address, which is all of it that is printed or recorded; null for no full address. */
export function originOf(address: string): string | null {
  if (!URL.canParse(address)) return null;
  const { protocol, host } = new URL(address);
  return host === '' && protocol !== 'file:' ? null : `${protocol}//${host}`;
}
