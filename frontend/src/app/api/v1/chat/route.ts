import { NextRequest } from "next/server";
import { forwardedChatHeaders, forwardedChatResponseHeaders } from "@/lib/chatProxy";

// Bypass the rewrite proxy so SSE deltas reach the browser without buffering.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BACKEND_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:8081";

export async function POST(request: NextRequest) {
  const body = await request.text();

  const headers = forwardedChatHeaders(request.headers);

  let backendResponse: Response;
  try {
    backendResponse = await fetch(`${BACKEND_URL}/api/v1/chat`, {
      method: "POST",
      headers,
      body,
      signal: request.signal,
    });
  } catch {
    return new Response(
      JSON.stringify({
        success: false,
        message: `Tidak dapat terhubung ke server. Pastikan backend berjalan di ${BACKEND_URL}.`,
        data: null,
      }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  const responseHeaders = new Headers(forwardedChatResponseHeaders(backendResponse.headers));
  responseHeaders.set("Content-Type", backendResponse.headers.get("Content-Type") || "text/event-stream");
  responseHeaders.set("Cache-Control", "no-cache");
  responseHeaders.set("Connection", "keep-alive");
  // Hint reverse proxies (Nginx/Caddy) not to buffer the stream.
  responseHeaders.set("X-Accel-Buffering", "no");

  for (const cookie of backendResponse.headers.getSetCookie()) {
    responseHeaders.append("Set-Cookie", cookie);
  }

  if (!backendResponse.body) {
    return new Response(
      JSON.stringify({
        success: false,
        message: "Backend returned an empty response.",
        data: null,
      }),
      {
        status: 502,
        headers: { "Content-Type": "application/json" },
      }
    );
  }

  return new Response(backendResponse.body, {
    status: backendResponse.status,
    headers: responseHeaders,
  });
}