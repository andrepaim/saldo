// The server refuses state-changing requests without this header. A page on
// another site cannot add it without a CORS preflight the server never answers.
export const REQUEST_MARKER = { "X-Saldo-Request": "1" } as const;

export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    cache: "no-store",
    headers: { ...REQUEST_MARKER, ...(options?.body ? { "Content-Type": "application/json" } : {}), ...options?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body as T;
}

export function query(params: Record<string, string | number | boolean | string[] | undefined>) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === "") return;
    if (Array.isArray(value)) value.forEach((item) => item !== "" && search.append(key, item));
    else search.set(key, String(value));
  });
  return search.toString();
}
