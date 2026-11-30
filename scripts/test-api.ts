import "../backend/src/env.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  ApiErrorSchema,
  ChatResponseSchema,
  ListDocumentsResponseSchema,
  UploadDocumentResponseSchema,
} from "@rag/shared";
import { app } from "../backend/src/api/server.js";
import { pool } from "../backend/src/db/pool.js";

const SAMPLE_PDF_PATH = "scripts/sample-pdfs/IT-and-Cyber-Security-Policy.pdf";
const POLL_INTERVAL_MS = 500;
const POLL_TIMEOUT_MS = 60_000;

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error("Failed to acquire ephemeral port for test server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
    server.on("error", reject);
  });
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function main(): Promise<void> {
  let server: Server | null = null;
  let uploadedId: string | null = null;

  try {
    const started = await startTestServer();
    server = started.server;
    const { baseUrl } = started;
    console.log(`Test API server listening on ${baseUrl}`);

    // 1. GET /api/health -> 200
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200, "Expected 200 from GET /api/health");
    const healthJson = await healthRes.json();
    assert.deepEqual(healthJson, { status: "ok", db: "connected" });
    console.log("1. GET /api/health: PASS (200 ok)");

    // 2. POST /api/documents with no file -> 400
    const noFileRes = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      body: new FormData(),
    });
    assert.equal(noFileRes.status, 400, "Expected 400 when no file is uploaded");
    ApiErrorSchema.parse(await noFileRes.json());
    console.log("2. POST /api/documents (no file): PASS (400 ApiErrorSchema)");

    // 3. POST /api/documents with fake .pdf -> 400
    const fakeForm = new FormData();
    fakeForm.append(
      "file",
      new Blob(["not a real pdf"], { type: "application/pdf" }),
      "fake.pdf"
    );
    const fakePdfRes = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      body: fakeForm,
    });
    assert.equal(fakePdfRes.status, 400, "Expected 400 for fake PDF magic bytes");
    ApiErrorSchema.parse(await fakePdfRes.json());
    console.log("3. POST /api/documents (fake PDF): PASS (400 ApiErrorSchema)");

    // 4. POST /api/chat with empty question -> 400
    const emptyChatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "   " }),
    });
    assert.equal(emptyChatRes.status, 400, "Expected 400 for empty chat question");
    ApiErrorSchema.parse(await emptyChatRes.json());
    console.log("4. POST /api/chat (empty question): PASS (400 ApiErrorSchema)");

    // 5. DELETE /api/documents/not-a-uuid -> 400
    const badIdRes = await fetch(`${baseUrl}/api/documents/not-a-uuid`, {
      method: "DELETE",
    });
    assert.equal(badIdRes.status, 400, "Expected 400 for malformed UUID");
    ApiErrorSchema.parse(await badIdRes.json());
    console.log("5. DELETE /api/documents/not-a-uuid: PASS (400 ApiErrorSchema)");

    // 6. DELETE /api/documents/00000000-0000-4000-8000-000000000000 -> 404
    const missingIdRes = await fetch(
      `${baseUrl}/api/documents/00000000-0000-4000-8000-000000000000`,
      { method: "DELETE" }
    );
    assert.equal(missingIdRes.status, 404, "Expected 404 for unknown UUID");
    ApiErrorSchema.parse(await missingIdRes.json());
    console.log("6. DELETE unknown UUID: PASS (404 ApiErrorSchema)");

    // 7. Full Live Lifecycle
    const pdfPath = path.resolve(SAMPLE_PDF_PATH);
    const pdfFilename = path.basename(pdfPath);
    const pdfBuffer = await readFile(pdfPath);

    const uploadForm = new FormData();
    uploadForm.append(
      "file",
      new Blob([new Uint8Array(pdfBuffer)], { type: "application/pdf" }),
      pdfFilename
    );

    const uploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      body: uploadForm,
    });
    assert.equal(uploadRes.status, 202, "Expected 202 Accepted for valid PDF upload");
    const uploadParsed = UploadDocumentResponseSchema.parse(await uploadRes.json());
    uploadedId = uploadParsed.document.id;
    assert.equal(
      uploadParsed.document.status,
      "processing",
      "Expected initial uploaded status 'processing'"
    );
    console.log(
      `7a. POST /api/documents: PASS (202, id=${uploadedId}, status=${uploadParsed.document.status})`
    );

    // Poll GET /api/documents every 500ms up to 60s until status === 'ready'
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    let readyDoc = null;
    while (Date.now() < deadline) {
      const listRes = await fetch(`${baseUrl}/api/documents`);
      assert.equal(listRes.status, 200, "Expected 200 from GET /api/documents");
      const listParsed = ListDocumentsResponseSchema.parse(await listRes.json());
      const found = listParsed.documents.find((d) => d.id === uploadedId);
      assert.ok(found, `Uploaded document ${uploadedId} disappeared during polling`);
      if (found.status === "failed") {
        throw new Error(`Uploaded document failed ingestion: ${found.errorMessage}`);
      }
      if (found.status === "ready") {
        readyDoc = found;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    assert.ok(readyDoc, `Timed out waiting for document ${uploadedId} to become ready`);
    assert.equal(readyDoc.pageCount, 25, `Expected pageCount=25, got ${readyDoc.pageCount}`);
    assert.ok(readyDoc.chunkCount > 0, `Expected chunkCount > 0, got ${readyDoc.chunkCount}`);
    console.log(
      `7b. Polling GET /api/documents: PASS (status=ready, pages=${readyDoc.pageCount}, chunks=${readyDoc.chunkCount})`
    );

    // 7c. Zero-Quota POST /api/chat route contract check (unknown documentIds -> fast-path abstention)
    const zeroQuotaChatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: "What is Format No. SMIL/IT/F0003 used for?",
        documentIds: ["00000000-0000-4000-8000-000000000000"],
      }),
    });
    assert.equal(
      zeroQuotaChatRes.status,
      200,
      "Expected 200 from zero-quota POST /api/chat route contract check"
    );
    const zeroQuotaChat = ChatResponseSchema.parse(await zeroQuotaChatRes.json());
    assert.equal(zeroQuotaChat.abstained, true, "Expected abstained === true");
    assert.equal(zeroQuotaChat.citations.length, 0, "Expected 0 citations");
    assert.equal(typeof zeroQuotaChat.latencyMs, "number", "Expected numeric latencyMs");
    console.log(
      `7c. Zero-quota POST /api/chat contract check: PASS (200, abstained=true, latencyMs=${zeroQuotaChat.latencyMs})`
    );

    // 7d. DELETE /api/documents/:id -> 204
    const deleteRes = await fetch(`${baseUrl}/api/documents/${uploadedId}`, {
      method: "DELETE",
    });
    assert.equal(deleteRes.status, 204, "Expected 204 from DELETE /api/documents/:id");
    console.log("7d. DELETE /api/documents/:id: PASS (204)");

    // 7e. Verify gone from GET /api/documents and 0 rows in document_chunks
    const afterListRes = await fetch(`${baseUrl}/api/documents`);
    assert.equal(afterListRes.status, 200);
    const afterList = ListDocumentsResponseSchema.parse(await afterListRes.json());
    assert.ok(
      !afterList.documents.some((d) => d.id === uploadedId),
      `Expected ${uploadedId} to be absent from GET /api/documents`
    );

    const chunkCheck = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM document_chunks WHERE document_id = $1`,
      [uploadedId]
    );
    assert.equal(
      chunkCheck.rows[0].count,
      0,
      "Expected 0 remaining rows in document_chunks after delete"
    );
    console.log("7e. Post-delete verification: PASS (0 docs & 0 chunks remain)");

    // 7f. Second DELETE -> 404
    const secondDeleteRes = await fetch(`${baseUrl}/api/documents/${uploadedId}`, {
      method: "DELETE",
    });
    assert.equal(secondDeleteRes.status, 404, "Expected 404 on second DELETE");
    ApiErrorSchema.parse(await secondDeleteRes.json());
    uploadedId = null;
    console.log("7f. Second DELETE /api/documents/:id: PASS (404)");

    // 8. Live Gemini POST /api/chat probe against seeded IT-and-Cyber-Security-Policy.pdf
    const seededListRes = await fetch(`${baseUrl}/api/documents`);
    assert.equal(seededListRes.status, 200);
    const seededList = ListDocumentsResponseSchema.parse(await seededListRes.json());
    const seededDoc = seededList.documents.find(
      (d) => d.filename === "IT-and-Cyber-Security-Policy.pdf" && d.status === "ready"
    );
    assert.ok(
      seededDoc,
      "Expected pre-seeded ready document 'IT-and-Cyber-Security-Policy.pdf' for Step 8 probe"
    );

    const liveChatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: "What is Format No. SMIL/IT/F0003 used for?",
        documentIds: [seededDoc.id],
        topK: 5,
      }),
    });

    if (liveChatRes.status === 200) {
      const liveChat = ChatResponseSchema.parse(await liveChatRes.json());
      assert.equal(liveChat.abstained, false, "Expected abstained === false");
      const hasPage8Citation = liveChat.citations.some(
        (c) => c.documentId === seededDoc.id && c.pageNumber === 8
      );
      assert.ok(
        hasPage8Citation,
        `Expected at least 1 citation pointing to ${seededDoc.id} Page 8`
      );
      console.log(
        `8. Live Gemini POST /api/chat probe: PASS (200 live Gemini, citations=${liveChat.citations.length}, latencyMs=${liveChat.latencyMs})`
      );
      console.log(`   Answer: ${liveChat.answer}`);
      for (const c of liveChat.citations) {
        console.log(`   [${c.citationIndex}] ${c.documentName} (p. ${c.pageNumber}): ${c.excerpt}`);
      }
    } else if (liveChatRes.status === 429) {
      const rateLimitErr = ApiErrorSchema.parse(await liveChatRes.json());
      console.log(
        `8. Live Gemini POST /api/chat probe: PASS (429 ApiErrorSchema verified — Free Tier daily quota exhausted: "${rateLimitErr.error}")`
      );
    } else {
      const bodyText = await liveChatRes.text();
      assert.fail(
        `Step 8 expected HTTP 200 or 429 from POST /api/chat, got ${liveChatRes.status}: ${bodyText}`
      );
    }

    console.log("\nAll API end-to-end tests PASSED.");
  } finally {
    // Best-effort cleanup if test failed after upload but before delete.
    if (uploadedId) {
      await pool.query(`DELETE FROM documents WHERE id = $1`, [uploadedId]).catch(() => {});
    }
    await stopTestServer(server);
    await pool.end();
  }
}

main().catch((err) => {
  console.error("API end-to-end test FAILED:", err);
  process.exit(1);
});
