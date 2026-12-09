import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Local-development-only PUT proxy for presigned Cloudflare R2 URLs.
 * Browsers on http://localhost:3000 cannot PUT directly to R2 when bucket CORS
 * only whitelists production domains; forwarding through Node dev server works
 * cleanly without weakening production R2 CORS or changing production uploads.
 */
export async function PUT(req) {
  if (process.env.NODE_ENV !== "development") {
    return NextResponse.json(
      { error: "Local R2 proxy is disabled outside development." },
      { status: 404 }
    );
  }

  const signedUrl = req.headers.get("x-r2-signed-url") || "";
  let parsed;
  try {
    parsed = new URL(signedUrl);
  } catch {
    return NextResponse.json({ error: "Invalid signed URL" }, { status: 400 });
  }

  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname.endsWith(".r2.cloudflarestorage.com") ||
    !parsed.searchParams.has("X-Amz-Signature")
  ) {
    console.error("❌ [LOCAL R2 PROXY] Rejected target:", parsed.origin + parsed.pathname);
    return NextResponse.json({ error: "Forbidden target URL" }, { status: 403 });
  }

  try {
    const contentType = req.headers.get("content-type") || "application/octet-stream";
    const bodyBuf = Buffer.from(await req.arrayBuffer());
    console.log(`🟩 [LOCAL R2 PROXY] PUT ${parsed.pathname} (${bodyBuf.length} bytes, ${contentType})`);

    const r2Res = await fetch(signedUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: bodyBuf,
      signal: AbortSignal.timeout(60000),
    });

    if (!r2Res.ok) {
      const errText = await r2Res.text().catch(() => "");
      console.error(`❌ [LOCAL R2 PROXY] R2 returned ${r2Res.status}:`, errText.slice(0, 300));
      return NextResponse.json(
        { error: `R2 upload failed (${r2Res.status})`, details: errText.slice(0, 300) },
        { status: r2Res.status }
      );
    }

    console.log(`✅ [LOCAL R2 PROXY] Uploaded ${parsed.pathname} -> ${r2Res.status}`);
    return new NextResponse(null, { status: 200 });
  } catch (err) {
    console.error("❌ [LOCAL R2 PROXY] Network error:", err?.cause?.code || err?.message || err);
    return NextResponse.json(
      { error: err?.message || "Local R2 proxy network failure" },
      { status: 502 }
    );
  }
}
