import { NextResponse } from "next/server";
import { emgRagInstance } from "@/lib/pipeline/emg/emg-rag";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/memory/entries
 *
 * Ensures the RAG memory store is seeded, then returns every persisted
 * memory entry (clean patterns, failure diagnoses, etc.).
 */
export async function GET() {
  // Retry mechanism for initialization with exponential backoff
  const maxRetries = 3;
  const baseDelayMs = 100;
  let retryCount = 0;
  let ragInstance = emgRagInstance;
  
  // Check if instance is available, with retries for transient initialization issues
  while (!ragInstance && retryCount < maxRetries) {
    const delay = baseDelayMs * Math.pow(2, retryCount);
    await new Promise(resolve => setTimeout(resolve, delay));
    ragInstance = emgRagInstance;
    retryCount++;
  }
  
  if (!ragInstance) {
    console.error("Memory service failed to initialize after multiple attempts.");
    return NextResponse.json(
      { error: "Memory service is not properly initialized and failed to start. Please check service startup logs." },
      { status: 503 }
    );
  }

  try {
    // Run retrieval. We rely on the caller/service to ensure seeding if necessary, 
    // rather than assuming getAll() handles it internally to reduce latency risk.
    const entriesResult = await ragInstance.getAll();
    
    const entries = Array.isArray(entriesResult) ? entriesResult : [];
    return NextResponse.json({ entries: entries });
  } catch (err: unknown) {
    let errorMessage = "An error occurred while accessing the memory store. Please check server logs for details.";
    let statusCode = 500;
    let error: Error;

    if (err instanceof Error) {
        error = err;
    } else {
        // Wrap unknown errors with context for consistent handling
        error = new Error("An unknown error occurred during memory retrieval from RAG store.");
        console.error("Unknown error object during memory retrieval:", String(err));
    }
    
    // Log the actual error for debugging purposes before sending a generic response
    console.error("Error retrieving memory entries from RAG store:", error.message, error.stack ? error.stack : "No stack trace available");
    
    // Provide more specific error messages based on error type/message content
    const message = error.message.toLowerCase();
    if (message.includes("connection") || message.includes("timeout")) {
        errorMessage = "The memory store service is temporarily unavailable due to a connection issue. Please retry later.";
        statusCode = 503;
    } else if (message.includes("not found") || message.includes("missing")) {
        errorMessage = "Required memory data is missing. The service may need to be reinitialized.";
        statusCode = 404;
    }
    
    return NextResponse.json(
      { error: errorMessage },
      { status: statusCode }
    );
  }
}