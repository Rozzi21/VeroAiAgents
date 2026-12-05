// Token storage lives in ./authToken (validated, expiry-aware). Re-exported
// below so existing callers keep working unchanged. Note: setCustomerAccessToken
// is intentionally NOT imported here — refresh writes go through
// refreshCoordinator (cross-tab safe); login/register/OAuth import it directly.
import {
  clearCustomerAccessToken,
  getCustomerAccessToken,
} from "./authToken.ts";
import { coordinatedRefresh, markSessionAnonymous } from "./refreshCoordinator.ts";

const SERVER_API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8081";

function resolveApiBase() {
  if (typeof window !== "undefined") {
    return "";
  }
  return SERVER_API_BASE_URL;
}

export type TripPackage = {
  id: string;
  title: string;
  slug: string;
  destination: string;
  location: string;
  category: string;
  status: string;
  summary: string;
  overview: string;
  duration: string;
  adult_pax?: number;
  child_pax?: number;
  image_url: string;
  media?: Array<{ url: string; type: string; alt_text?: string }>;
  highlights?: string[];
  amenities_included?: string[];
  amenities_excluded?: string[];
  base_price: number;
  estimated_price: number;
  discount_price?: number;
  discount_enabled?: boolean;
  child_price?: number;
  child_discount_price?: number;
  child_discount_enabled?: boolean;
  package_start_date?: string;
  package_end_date?: string;
  itineraries?: Array<{ day: number; title: string; description: string }>;
};

export type BookingOrder = {
  id: string;
  user_id: string;
  trip_id: string;
  booking_status: string;
  payment_status: string;
  total_price: number;
  booking_date: string;
  adult_pax: number;
  child_pax: number;
  contact_name: string;
  contact_email: string;
  contact_phone: string;
  travel_date: string;
  trip?: TripPackage;
};

export type ChatResponse = {
  session_id: string;
  message: string;
  // Stable server-owned id of the persisted assistant message
  // (ChatMessage.ID). Present on `done`; older backends may omit it, so
  // callers fall back to their local placeholder id.
  message_id?: string;
  workflow?: Record<string, unknown>[];
  show_recommendations: boolean;
  recommendation_reason: "initial" | "alternative" | "";
  recommended_packages?: TripPackage[];
  // Structured outcome of the ordering step of this turn (backend:
  // services.ChatOrderGate). Absent when the turn did not run create_booking.
  // This is the ONLY thing the UI may branch on for the guest-order rule — the
  // assistant's prose is display text, never a signal.
  order_gate?: ChatOrderGate;
  // Backend-authoritative selected package of the chat session
  // (chat_sessions.selected_trip_id), echoed on every finalized turn. This is
  // the ONLY source the UI may use for the selected/active card state. Absent
  // when nothing is selected.
  selected_trip_id?: string;
};

// ChatOrderGate is the chat-transport twin of `error.code` on the REST
// endpoints. `code` is stable and backend-owned; `auth_required` is true only
// when the backend refused a guest order because the one-order allowance is
// spent; `order_id` is present only when THIS chat session owns an order, so
// tracking survives the sign-in prompt.
export type ChatOrderGate = {
  code: string;
  auth_required: boolean;
  order_id?: string;
};

// ChatRecommendation is the persisted recommendation metadata attached to one
// assistant message (backend: models.ChatRecommendation). Presence means the
// Travel Package cards of THAT message must be reconstructed on reload —
// without calling search_trips or the LLM again. Absent on old messages.
export type ChatRecommendation = {
  show_recommendations: boolean;
  recommendation_reason: "initial" | "alternative" | "";
  recommended_packages?: TripPackage[];
};

export type GuestChatHistoryResponse = {
  messages: Array<{
    // Stable server-owned message id (ChatMessage.ID).
    id?: string;
    role: "user" | "assistant";
    content: string;
    recommendation?: ChatRecommendation;
  }>;
  // Persisted package selection of the session (chat_sessions.selected_trip_id)
  // so a reload restores the selected/active card state WITHOUT any
  // search_trips or LLM call. Absent when nothing is selected.
  selected_trip_id?: string;
};

type Envelope<T> = {
  success: boolean;
  message: string;
  data: T;
  error?: unknown;
};

export class APIError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "APIError";
  }
}

export {
  clearCustomerAccessToken,
  getCustomerAccessToken,
  setCustomerAccessToken,
} from "./authToken.ts";

type RefreshResponse = { access_token: string; expires_in?: number };

// Refresh outcome. The Google session is a NORMAL Vero session, so the same
// refresh cookie + rotation machinery applies identically to password logins.
export type CustomerSessionState = "active" | "anonymous";

type EnsureCustomerSessionOptions = {
  // Callers that need the refresh transport/parse error itself opt in here;
  // default callers retain the active/anonymous contract and graceful guest
  // fallback.
  throwOnRefreshFailure?: boolean;
};

type CustomerSessionResolution = {
  state: CustomerSessionState;
  refreshFailure?: unknown;
};

// ensureCustomerSession guarantees a usable access token for an authenticated
// customer. If a token is already stored it is returned as-is; otherwise the
// HttpOnly refresh cookie (set at login/Google callback, path /api/v1/auth) is
// exchanged once for a fresh access token via POST /auth/refresh (atomic
// rotation, same as password login). Returns "active" when a token is
// available, "anonymous" when there is no session (never logged in, or the
// refresh session was revoked/expired/reused — e.g. after logout).
//
// Concurrent callers IN THIS TAB share ONE in-flight refresh; across tabs the
// refresh is serialized by coordinatedRefresh (Web Locks, or a localStorage
// mutex with stale TTL as fallback) so two tabs never race the single-use
// rotation — the loser reuses the winner's token from shared storage, and a
// 401/logout marker makes every tab converge to logged-out. Only meaningful
// client-side (needs localStorage + cookies).
let refreshInFlight: Promise<CustomerSessionResolution> | null = null;

export async function ensureCustomerSession(
  options: EnsureCustomerSessionOptions = {}
): Promise<CustomerSessionState> {
  if (typeof window === "undefined") return Promise.resolve("anonymous");
  if (getCustomerAccessToken()) return Promise.resolve("active");
  if (!refreshInFlight) {
    refreshInFlight = (async (): Promise<CustomerSessionResolution> => {
      let refreshFailure: unknown;
      try {
        const state = await coordinatedRefresh(async () => {
          try {
            const result = await apiFetch<RefreshResponse>("/api/v1/auth/refresh", {
              method: "POST",
            });
            if (result && result.access_token) {
              return {
                kind: "success",
                accessToken: result.access_token,
                expiresIn: result.expires_in,
              };
            }
            return { kind: "failed" };
          } catch (err) {
            // 401 clears the stale token and marks every tab anonymous. Other
            // failures leave coordinator markers untouched and are retained
            // for the caller's original request.
            if (err instanceof APIError && err.status === 401) {
              return { kind: "unauthorized" };
            }
            refreshFailure = err;
            return { kind: "failed" };
          }
        });
        return { state, refreshFailure };
      } finally {
        refreshInFlight = null;
      }
    })();
  }

  const resolution = await refreshInFlight;
  if (options.throwOnRefreshFailure && resolution.refreshFailure !== undefined) {
    throw resolution.refreshFailure;
  }
  return resolution.state;
}

// customerLogout performs a REAL sign-out: it revokes the server-side refresh
// session (POST /auth/logout reads the HttpOnly cookie and revokes its JTI,
// exactly like a password-login logout) and clears the stored access token.
// Works identically for Google-authenticated sessions (same AuthSession). Safe
// to call when already anonymous. Returns after the local token is cleared.
// The anonymous marker tells every OTHER tab (and any in-flight refresh) that
// the session is gone, so all tabs converge to logged-out.
export async function customerLogout(): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    await apiFetch("/api/v1/auth/logout", { method: "POST" });
  } catch {
    // Network/parse failure — still clear the local token so the client is not
    // stuck appearing logged-in; the server session expires on its own.
  } finally {
    refreshInFlight = null;
    clearCustomerAccessToken();
    markSessionAnonymous();
  }
}

// CustomerProfile is the minimal shape of GET /api/v1/auth/me used by the UI
// to know WHO is signed in (display name/email). Password and Google sessions
// return the same shape.
export type CustomerProfile = {
  id: string;
  name: string;
  email: string;
};

// fetchCurrentCustomer loads the signed-in customer's profile. Call
// ensureCustomerSession() first so an expired 15-minute token is renewed from
// the refresh cookie before this request; a 401 here means the session is gone
// (treat as anonymous, never retry-loop).
export function fetchCurrentCustomer(): Promise<CustomerProfile> {
  return apiFetch<CustomerProfile>("/api/v1/auth/me");
}

export type SelectPackageResponse = {
  selected_trip_id: string;
};

// selectPackage is the deterministic "Select Package" action of a Travel
// Package recommendation card. The backend endpoint runs the SAME
// select_package tool logic the LLM uses: it validates the trip, persists
// chat_sessions.selected_trip_id, and returns it. An APIError (validation,
// unknown trip, expired session) means the selection did NOT happen — the
// caller must leave the UI selection state unchanged. Opening the detail
// panel never calls this. Selection is not booking: no order is created here.
export function selectPackage(tripId: string): Promise<SelectPackageResponse> {
  return apiFetch<SelectPackageResponse>("/api/v1/chat/select-package", {
    method: "POST",
    body: JSON.stringify({ trip_id: tripId }),
  });
}

// Abort requests that hang so the UI does not stay in a loading state forever.
const REQUEST_TIMEOUT_MS = 35_000; // slightly above the max AI workflow timeout

function hasIdempotentMutationContract(
  path: string,
  method: string,
  headers: Headers
): boolean {
  // Only existing order-create endpoints guarantee Idempotency-Key semantics.
  // Header presence alone cannot make arbitrary mutation safe to replay.
  return (
    method === "POST" &&
    (path === "/api/v1/bookings" || path === "/api/v1/orders") &&
    headers.has("Idempotency-Key")
  );
}

async function parseJsonEnvelope<T>(response: Response): Promise<Envelope<T>> {
  const contentType = response.headers.get("content-type") || "";
  // Proxy errors (e.g. 502/504 from Next.js rewrite or nginx) often return HTML.
  // Detect that early and surface a clearer message instead of "invalid JSON".
  const raw = await response.text();
  if (!contentType.includes("application/json") || !raw.trim().startsWith("{")) {
    // SECURITY: never log the response BODY. Auth endpoints (/auth/login,
    // /auth/refresh) return the access token in the body, and console output
    // is captured by error-reporting tooling. Log metadata only.
    // eslint-disable-next-line no-console
    console.error("[api] non-JSON response", {
      status: response.status,
      contentType,
      bodyLength: raw.length,
    });
    if (!response.ok) {
      throw new Error(
        `Server mengalami gangguan (${response.status}). Coba beberapa saat lagi.`
      );
    }
    throw new Error("Server merespons dengan format yang tidak dikenal.");
  }
  try {
    return JSON.parse(raw) as Envelope<T>;
  } catch (err) {
    // SECURITY: same rule as above — the raw body may carry an access token
    // (malformed auth responses), so only metadata is logged.
    // eslint-disable-next-line no-console
    console.error("[api] failed to parse JSON response", {
      status: response.status,
      bodyLength: raw.length,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new Error("Gagal membaca respons dari server. Coba refresh halaman.");
  }
}

export async function apiFetch<T>(path: string, options: RequestInit = {}) {
  const configuredHeaders = new Headers(options.headers);
  const usesCustomerAuth = !configuredHeaders.has("Authorization");
  const method = (options.method ?? "GET").toUpperCase();
  const safeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const bodyIsStream =
    typeof ReadableStream !== "undefined" && options.body instanceof ReadableStream;
  // Unsafe mutations replay only for known existing idempotency contracts.
  // Stream bodies remain one-shot even with key.
  const mayRetryAfterRefresh =
    safeMethod ||
    (hasIdempotentMutationContract(path, method, configuredHeaders) && !bodyIsStream);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headers = new Headers(options.headers);
    const accessToken = getCustomerAccessToken();
    if (accessToken && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${accessToken}`);
    }
    if (!(options.body instanceof FormData)) {
      headers.set("Content-Type", "application/json");
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(`${resolveApiBase()}${path}`, {
        ...options,
        headers,
        credentials: options.credentials ?? "include",
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error(
          "Server terlalu lama merespons. Pastikan backend berjalan dan coba lagi."
        );
      }
      throw new Error(
        `Tidak dapat terhubung ke server. Pastikan backend berjalan di ${SERVER_API_BASE_URL}.`
      );
    } finally {
      clearTimeout(timeoutId);
    }

    const payload = await parseJsonEnvelope<T>(response);
    if (response.ok && payload.success) {
      return payload.data;
    }

    const details = payload.error as { code?: string } | undefined;
    const requestError = new APIError(
      payload.message || "Request failed",
      response.status,
      details?.code,
      payload.error
    );
    if (
      response.status !== 401 ||
      attempt > 0 ||
      !usesCustomerAuth ||
      !mayRetryAfterRefresh
    ) {
      throw requestError;
    }

    // Clear only token rejected by THIS request. Another concurrent 401 may
    // already have stored newer token; never erase winner.
    if (accessToken && getCustomerAccessToken() === accessToken) {
      clearCustomerAccessToken();
    }
    const session = await ensureCustomerSession({ throwOnRefreshFailure: true });
    if (session !== "active") {
      throw requestError;
    }
    // Loop performs exactly one replay. Headers rebuild with fresh token;
    // second 401 exits without another refresh.
  }

  throw new Error("Request failed");
}

// ChatStreamHandlers describes the callbacks used while consuming the SSE
// streaming chat endpoint. onDelta fires for each text fragment as it
// arrives (append to the in-flight assistant message), onDone fires once with
// the final ChatResult (packages/recommendation flags), onError fires if the
// stream fails mid-flight.
export type ChatStreamHandlers = {
  requestID?: string;
  onRequestStart?: () => void;
  onResponseHeaders?: (requestID: string) => void;
  onFirstEvent?: () => void;
  onDelta: (text: string) => void;
  onRecommendation?: (result: Pick<ChatResponse, "show_recommendations" | "recommendation_reason" | "recommended_packages">) => void;
  onDone: (result: ChatResponse) => void;
  onError: (message: string) => void;
};

// parseSSEBlock splits a single raw SSE block (the text between two blank-line
// separators) into its `event` and `data` fields per the SSE wire format.
function parseSSEBlock(raw: string): { event: string; data: string } {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    }
  }
  return { event, data: dataLines.join("\n") };
}

function nextSSESeparator(buffer: string): { index: number; length: number } | null {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf < 0 && crlf < 0) return null;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

// streamChat POSTs a chat request with `stream: true` and consumes the SSE
// response incrementally. Unlike apiFetch, this does NOT apply the 35s abort
// timeout: a streaming response is expected to stay open while tokens flow,
// and the backend caps the whole workflow via AI_TIMEOUT_SECONDS + the request
// context. A client disconnect (AbortController) still propagates and cancels
// the upstream stream.
export async function streamChat(
  path: string,
  payload: Record<string, unknown>,
  handlers: ChatStreamHandlers,
  options: RequestInit = {}
): Promise<void> {
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json");
  if (handlers.requestID) headers.set("X-Request-ID", handlers.requestID);
  // Attach the customer access token when present (same rule as apiFetch):
  // POST /chat accepts an optional Bearer token (OptionalAuth) so a signed-in
  // customer — password or Google — creates chat orders on their ACCOUNT,
  // beyond the one-order guest limit. Callers should run
  // ensureCustomerSession() first so an expired 15-minute token is renewed
  // from the refresh cookie before the stream opens.
  const accessToken = getCustomerAccessToken();
  if (accessToken && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${accessToken}`);

  let response: Response;
  try {
    handlers.onRequestStart?.();
    response = await fetch(`${resolveApiBase()}${path}`, {
      ...options,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      credentials: options.credentials ?? "include",
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      handlers.onError("Permintaan dibatalkan.");
      return;
    }
    handlers.onError(
      `Tidak dapat terhubung ke server. Pastikan backend berjalan di ${SERVER_API_BASE_URL}.`
    );
    return;
  }
  handlers.onResponseHeaders?.(response.headers.get("X-Request-ID") ?? handlers.requestID ?? "");

  if (!response.ok || !response.body) {
    // Non-2xx streaming responses are not expected (errors surface as an SSE
    // `error` event), but guard against a proxy returning HTML/JSON anyway.
    let message = `Server mengalami gangguan (${response.status}). Coba beberapa saat lagi.`;
    try {
      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const envelope = (await response.json()) as Envelope<unknown>;
        if (envelope.message) {
          message = envelope.message;
        }
      }
    } catch {
      // ignore parse error; keep generic message
    }
    handlers.onError(message);
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let receivedDone = false;
  let reportedError = false;
  let receivedFirstEvent = false;
  const reportError = (message: string) => {
    if (reportedError || receivedDone) {
      return;
    }
    reportedError = true;
    handlers.onError(message);
  };
  const processBlock = (rawBlock: string) => {
    if (rawBlock.trim() === "") return;
    const { event, data } = parseSSEBlock(rawBlock);
    if (!data) return;
    try {
      if (!receivedFirstEvent) {
        receivedFirstEvent = true;
        handlers.onFirstEvent?.();
      }
      if (event === "delta") {
        const parsed = JSON.parse(data) as { content?: string };
        if (parsed.content) handlers.onDelta(parsed.content);
      } else if (event === "recommendation") {
        handlers.onRecommendation?.(JSON.parse(data));
      } else if (event === "done") {
        const result = JSON.parse(data) as ChatResponse;
        if (typeof result?.message !== "string") return;
        receivedDone = true;
        handlers.onDone(result);
      } else if (event === "error") {
        const parsed = JSON.parse(data) as { message?: string };
        reportError(parsed.message ?? "Maaf, Vero belum bisa memproses permintaan ini.");
      }
    } catch {
      // Skip malformed event payloads without aborting the stream.
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      // SSE events are separated by a blank line. Process every complete block
      // in the buffer; keep the trailing partial block for the next iteration.
      let separator: ReturnType<typeof nextSSESeparator>;
      while ((separator = nextSSESeparator(buffer)) !== null) {
        const rawBlock = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator.length);
        processBlock(rawBlock);
        if (receivedDone || reportedError) {
          void reader.cancel().catch(() => {});
          return;
        }
      }
    }
  } catch {
    reportError(options.signal?.aborted
      ? "Permintaan dibatalkan."
      : "Koneksi terputus saat memuat respons. Coba lagi.");
    return;
  }
  buffer += decoder.decode();
  if (buffer.trim() !== "") processBlock(buffer);

  // A successful HTTP response can still end before the backend's terminal
  // `done` event reaches this client. Tell the UI exactly once so it can
  // recover the already-persisted turn from history without retrying chat.
  if (!receivedDone) {
    reportError("Koneksi terputus saat memuat respons. Coba lagi.");
  }
}

export function assetURL(path?: string) {
  if (!path) {
    return "";
  }
  if (path.startsWith("http")) {
    return path;
  }
  return `${SERVER_API_BASE_URL}${path}`;
}
