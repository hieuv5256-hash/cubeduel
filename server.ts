// d:\Project\cubeduel\server.ts — Integrated Node.js HTTP + Next.js App Router + Socket.io server

import http from "node:http";
import next from "next";
import { Server as SocketIOServer } from "socket.io";
import { MatchManager } from "./src/server/matchManager";

const dev =
  process.env.NODE_ENV !== "production" && !process.argv.includes("--prod");
const hostname = process.env.HOST || "0.0.0.0";
const port = Number.parseInt(process.env.PORT || "3000", 10);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

async function bootstrap(): Promise<void> {
  await app.prepare();

  const httpServer = http.createServer((req, res) => {
    void handle(req, res);
  });

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
  });

  const manager = new MatchManager(io);

  io.on("connection", (socket) => {
    socket.on(
      "player:identify",
      async (payload: { clientId: string; username: string }) => {
        try {
          await manager.identifyPlayer(
            socket,
            payload?.clientId ?? "",
            payload?.username ?? "Cuber"
          );
        } catch (err) {
          console.error("player:identify error:", err);
          socket.emit("error:message", { message: "Failed to identify player." });
        }
      }
    );

    socket.on("room:create", () => {
      void manager.createRoom(socket);
    });

    socket.on("room:join", (payload: { roomCode: string }) => {
      void manager.joinRoom(socket, payload?.roomCode ?? "");
    });

    socket.on("room:leave", () => {
      void manager.leaveCurrentRoom(socket, true);
    });

    socket.on("queue:join", () => {
      void manager.joinQueue(socket);
    });

    socket.on("queue:leave", () => {
      manager.leaveQueue(socket);
    });

    socket.on(
      "match:inspect",
      (payload: { roomCode: string; sessionToken: string }) => {
        manager.handleInspect(socket, payload);
      }
    );

    socket.on(
      "match:start",
      (payload: { roomCode: string; sessionToken: string }) => {
        manager.handleStart(socket, payload);
      }
    );

    socket.on(
      "match:stop",
      (payload: {
        roomCode: string;
        sessionToken: string;
        clientSolveMs?: number;
      }) => {
        manager.handleStop(socket, payload);
      }
    );

    socket.on("match:rematch", (payload: { roomCode: string }) => {
      manager.requestRematch(socket, payload?.roomCode ?? "");
    });

    socket.on("disconnect", () => {
      manager.handleDisconnect(socket);
    });
  });

  httpServer.listen(port, hostname, () => {
    console.log(`CubeDuel ready on http://localhost:${port} (dev=${dev})`);
  });
}

bootstrap().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
