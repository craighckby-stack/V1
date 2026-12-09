"use client";

import { useEffect, useRef } from "react";
import { io, Socket } from "socket.io-client";
import { usePipelineStore, LoopState } from "@/lib/pipeline-store";

/**
 * Hook that connects to the Loop WebSocket mini-service on port 3003
 * via the Caddy gateway. The gateway requires the URL format:
 *     io("/?XTransformPort=3003")
 * and the path MUST be "/" so Caddy can route to port 3003.
 *
 * On receiving a "state" event, it pushes the new LoopState into the
 * Zustand store so every dashboard component re-renders in real time.
 */
export function useLoopSocket() {
  const setLoopState = usePipelineStore((s) => s.setLoopState);
  const setWsConnected = usePipelineStore((s) => s.setWsConnected);
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    const socket = io("/?XTransformPort=3003", {
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: 1000,
      // Cap the reconnect storm: Infinity used to retry forever (every 1s)
      // against a dead WS mini-service, compounding load during an outage.
      // 10 attempts, backed off up to 10s, then it gives up — the HTTP
      // polls keep the dashboard alive meanwhile.
      reconnectionAttempts: 10,
      reconnectionDelayMax: 10000,
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      setWsConnected(true);
    });

    socket.on("disconnect", () => {
      setWsConnected(false);
    });

    socket.on("connect_error", () => {
      setWsConnected(false);
    });

    socket.on("state", (state: LoopState) => {
      setLoopState(state);
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [setLoopState, setWsConnected]);
}
