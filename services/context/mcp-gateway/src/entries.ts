import { SERVER_ID, type Server } from "@bae6/context-mcp";

export interface EntriesOptions {
  registryUrl: string;
  ttlMs: number;
  timeoutMs: number;
  maxBytes: number;
  maxEntries: number;
  now?: () => number;
}

export class RegistryUnavailable extends Error {}
export class RegistryDenied extends Error {}

export interface EntriesCaller {
  organization: string;
  subject: string;
  /** The caller's own header, so the registry decides what this caller may see. */
  authorization: string;
}

/** The registry's view of one server for one caller, cached for `ttlMs`. */
export type Entries = (
  caller: EntriesCaller,
  serverId: string,
) => Promise<Server | null>;

export function createEntries(o: EntriesOptions): Entries {
  const now = o.now ?? Date.now;
  const base = o.registryUrl.replace(/\/+$/, "");
  const cache = new Map<string, { server: Server; expires: number }>();

  async function fetchServer(
    { organization, authorization }: EntriesCaller,
    serverId: string,
  ): Promise<Server | null> {
    let res: Response;
    try {
      res = await fetch(`${base}/v1/servers/${encodeURIComponent(serverId)}`, {
        headers: { authorization },
        redirect: "error",
        signal: AbortSignal.timeout(o.timeoutMs),
      });
    } catch {
      throw new RegistryUnavailable("registry unreachable");
    }
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new RegistryDenied(`registry answered ${res.status}`);
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new RegistryUnavailable(`registry answered ${res.status}`);
    }
    return parse(await readBounded(res, o.maxBytes), organization, serverId);
  }

  return async (caller, serverId) => {
    const key = `${caller.organization}/${caller.subject}/${serverId}`;
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return hit.server;
    cache.delete(key);
    const server = await fetchServer(caller, serverId);
    if (!server) return null;
    if (cache.size >= o.maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { server, expires: now() + o.ttlMs });
    return server;
  };
}

export async function readBounded(
  res: Response,
  maxBytes: number,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new RegistryUnavailable("reply too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parse(text: string, organization: string, serverId: string): Server {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RegistryUnavailable("registry reply is not JSON");
  }
  const s = raw as Partial<Server> | null;
  if (
    typeof s !== "object" ||
    s === null ||
    s.id !== serverId ||
    !SERVER_ID.test(s.id) ||
    s.organization !== organization ||
    !Array.isArray(s.versions)
  ) {
    throw new RegistryUnavailable("registry reply is not the requested server");
  }
  return s as Server;
}
