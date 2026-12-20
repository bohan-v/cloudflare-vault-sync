const LOCAL_HTTP_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

function parseValidatedBaseUrl(serverUrl: string): URL {
  const trimmed = serverUrl.trim();
  if (trimmed.length === 0) {
    throw new RangeError("Server URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`Invalid server URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new RangeError(`Unsupported server URL protocol "${parsed.protocol}"`);
  }
  if (parsed.protocol === "http:" && !LOCAL_HTTP_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    throw new RangeError("Cleartext HTTP server URLs are only allowed for local loopback hosts");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new RangeError("Server URL must not embed credentials");
  }
  return parsed;
}

export function resolveServerHttpUrl(
  serverUrl: string,
  endpointPath: string,
  query?: Readonly<Record<string, string>>,
): string {
  const parsed = parseValidatedBaseUrl(serverUrl);
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const suffix = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  parsed.pathname = `${basePath}${suffix}`;
  parsed.search = "";
  parsed.hash = "";
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      parsed.searchParams.set(key, value);
    }
  }
  return parsed.toString();
}

export function resolveServerWsUrl(
  serverUrl: string,
  endpointPath: string,
  query?: Readonly<Record<string, string>>,
): string {
  const httpUrl = resolveServerHttpUrl(serverUrl, endpointPath, query);
  const parsed = new URL(httpUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return parsed.toString();
}
