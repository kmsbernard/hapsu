import type { AdapterRef, ProtocolHarness, Runtime, ServiceHarness } from "./types.ts";

/**
 * Generic registry for protocols, services, and runtimes.
 * Contains no hardcoded protocol, vendor, or sender names (§3 rule 4, §6).
 */
export class HarnessRegistry {
  private readonly protocols = new Map<string, ProtocolHarness>();
  private readonly services = new Map<string, ServiceHarness>();
  private readonly runtimes = new Map<string, Runtime>();

  registerProtocol(manifest: ProtocolHarness): this {
    if (this.protocols.has(manifest.protocol)) {
      throw new Error(`Protocol manifest already registered: ${manifest.protocol}`);
    }
    this.protocols.set(manifest.protocol, manifest);
    return this;
  }

  registerService(service: ServiceHarness): this {
    if (this.services.has(service.service)) {
      throw new Error(`Service module already registered: ${service.service}`);
    }
    this.services.set(service.service, service);
    return this;
  }

  registerRuntime(runtime: Runtime): this {
    if (this.runtimes.has(runtime.id)) {
      throw new Error(`Runtime already registered: ${runtime.id}`);
    }
    this.runtimes.set(runtime.id, runtime);
    return this;
  }

  getProtocol(protocol: string): ProtocolHarness | undefined {
    return this.protocols.get(protocol);
  }

  listProtocols(): readonly ProtocolHarness[] {
    return [...this.protocols.values()];
  }

  getService(service: string): ServiceHarness | undefined {
    return this.services.get(service);
  }

  listServices(): readonly ServiceHarness[] {
    return [...this.services.values()];
  }

  getRuntime(id: string): Runtime | undefined {
    return this.runtimes.get(id);
  }

  listRuntimes(): readonly Runtime[] {
    return [...this.runtimes.values()];
  }
}

/**
 * Attaches Worker adapters to protocol manifests by matching `adapter.protocol === manifest.protocol`.
 * Returns new manifest objects without mutating the originals.
 */
export function attachAdapters(
  manifests: readonly ProtocolHarness[],
  adapters: readonly AdapterRef[],
): readonly ProtocolHarness[] {
  const byProtocol = new Map(adapters.map((a) => [a.protocol, a]));
  return manifests.map((manifest) => {
    const adapter = byProtocol.get(manifest.protocol);
    return adapter ? { ...manifest, adapter } : manifest;
  });
}

/**
 * Matches a concrete request path against a Hono-style path pattern (e.g. `/v1/projects/:writeKey/settings`).
 */
export function matchRoutePattern(pattern: string, path: string): Record<string, string> | null {
  const patternParts = pattern.split("/");
  const pathParts = path.split("/");
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i++) {
    const pat = patternParts[i] as string;
    const actual = pathParts[i] as string;
    if (pat.startsWith(":")) {
      if (actual.length === 0) return null;
      params[pat.slice(1)] = actual;
    } else if (pat !== actual) {
      return null;
    }
  }
  return params;
}
