// d:\Project\cubeduel\src\components\DuelArena.tsx — Main CubeDuel client (Lobby, Matchmaking, WCA Timer & ELO)
"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { io, type Socket } from "socket.io-client";
import {
  Check,
  Copy,
  Flame,
  History,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  Trophy,
  Users,
  Volume2,
  VolumeX,
  Zap,
} from "lucide-react";
import { CubeNet } from "./CubeNet";
import { playBeep, playDoubleBeep } from "@/lib/audio";
import { formatSolveTime } from "@/lib/cube";
import type {
  MatchHistoryItem,
  Penalty,
  PlayerRoundStatus,
  PlayerSummary,
  PrivateRoundTokenPayload,
  RoomStatePayload,
  SolveFinishedAck,
  SolveStartedAck,
} from "@/lib/types";

const HOLD_ARM_MS = 250;

type LocalTimerMode =
  | "IDLE"
  | "INSPECTING"
  | "HOLDING"
  | "ARMED"
  | "SOLVING"
  | "FINISHED";

interface LeaderboardPlayer {
  id: string;
  username: string;
  elo: number;
  wins: number;
  losses: number;
  draws: number;
  bestTimeMs: number | null;
}

function getOrCreateClientId(): string {
  if (typeof window === "undefined") return "server";
  const existing = window.localStorage.getItem("cubeduel_client_id");
  if (existing) return existing;
  const generated =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `cd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  window.localStorage.setItem("cubeduel_client_id", generated);
  return generated;
}

function getStoredUsername(): string {
  if (typeof window === "undefined") return "Cuber";
  return (
    window.localStorage.getItem("cubeduel_username") ||
    `Cuber${Math.floor(100 + Math.random() * 900)}`
  );
}

function statusBadgeMeta(status: PlayerRoundStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "WAITING":
      return {
        label: "Waiting",
        className: "bg-zinc-800 text-zinc-300 border-zinc-700",
      };
    case "READY":
      return {
        label: "Ready",
        className: "bg-sky-500/15 text-sky-300 border-sky-500/30",
      };
    case "INSPECTING":
      return {
        label: "Inspecting",
        className: "bg-amber-500/15 text-amber-300 border-amber-500/30",
      };
    case "SOLVING":
      return {
        label: "Solving",
        className: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
      };
    case "FINISHED":
      return {
        label: "Finished",
        className: "bg-violet-500/15 text-violet-300 border-violet-500/30",
      };
  }
}

export function DuelArena({ initialRoomCode }: { initialRoomCode?: string }) {
  const socketRef = useRef<Socket | null>(null);

  const [connected, setConnected] = useState(false);
  const [player, setPlayer] = useState<PlayerSummary | null>(null);
  const [usernameInput, setUsernameInput] = useState("");
  const [joinCodeInput, setJoinCodeInput] = useState(initialRoomCode ?? "");
  const [queued, setQueued] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);

  const [roomState, setRoomState] = useState<RoomStatePayload | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(null);

  // Local high-precision timer state
  const [timerMode, setTimerMode] = useState<LocalTimerMode>("IDLE");
  const [displayMs, setDisplayMs] = useState(0);
  const [inspectSecondsLeft, setInspectSecondsLeft] = useState(15);
  const [inspectWarning, setInspectWarning] = useState<Penalty>("NONE");
  const [ownFinishedAck, setOwnFinishedAck] = useState<SolveFinishedAck | null>(
    null
  );
  const [activePenalty, setActivePenalty] = useState<Penalty>("NONE");
  const [holdHint, setHoldHint] = useState<string | null>(null);

  // Lobby data
  const [activeTab, setActiveTab] = useState<"leaderboard" | "history">(
    "leaderboard"
  );
  const [leaderboard, setLeaderboard] = useState<LeaderboardPlayer[]>([]);
  const [matches, setMatches] = useState<MatchHistoryItem[]>([]);
  const [loadingStats, setLoadingStats] = useState(false);

  // Monotonic refs (never stale inside key/pointer handlers)
  const timerModeRef = useRef<LocalTimerMode>("IDLE");
  const roomStateRef = useRef<RoomStatePayload | null>(null);
  const sessionTokenRef = useRef<string | null>(null);
  const playerRef = useRef<PlayerSummary | null>(null);
  const soundEnabledRef = useRef(true);

  const inspectStartPerfRef = useRef<number>(0);
  const solveStartPerfRef = useRef<number>(0);
  const holdTimeoutRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const beep8PlayedRef = useRef(false);
  const beep12PlayedRef = useRef(false);
  const ignoreKeyUntilUpRef = useRef(false);
  const pointerActiveRef = useRef(false);
  const autoJoinedInitialRef = useRef(false);

  useEffect(() => {
    timerModeRef.current = timerMode;
  }, [timerMode]);

  useEffect(() => {
    roomStateRef.current = roomState;
  }, [roomState]);

  useEffect(() => {
    sessionTokenRef.current = sessionToken;
  }, [sessionToken]);

  useEffect(() => {
    playerRef.current = player;
  }, [player]);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const stopLoops = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (holdTimeoutRef.current !== null) {
      window.clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }
  }, []);

  const fetchLobbyStats = useCallback(async () => {
    setLoadingStats(true);
    try {
      const [lbRes, matchRes] = await Promise.all([
        fetch("/api/leaderboard", { cache: "no-store" }),
        fetch("/api/matches", { cache: "no-store" }),
      ]);
      if (lbRes.ok) {
        const data = await lbRes.json();
        setLeaderboard(data.players ?? []);
      }
      if (matchRes.ok) {
        const data = await matchRes.json();
        setMatches(data.matches ?? []);
      }
    } catch {
      // Ignore transient fetch errors
    } finally {
      setLoadingStats(false);
    }
  }, []);

  // Connect Socket.io once
  useEffect(() => {
    const clientId = getOrCreateClientId();
    const storedName = getStoredUsername();
    setUsernameInput(storedName);

    const socket = io({
      transports: ["websocket", "polling"],
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      setConnected(true);
      setErrorMsg(null);
      socket.emit("player:identify", {
        clientId,
        username: window.localStorage.getItem("cubeduel_username") || storedName,
      });
    });

    socket.on("disconnect", () => {
      setConnected(false);
    });

    socket.on("player:identified", (summary: PlayerSummary) => {
      setPlayer(summary);
      setUsernameInput(summary.username);
      window.localStorage.setItem("cubeduel_username", summary.username);

      if (initialRoomCode && !autoJoinedInitialRef.current) {
        autoJoinedInitialRef.current = true;
        socket.emit("room:join", { roomCode: initialRoomCode });
      }
    });

    socket.on("queue:status", (payload: { queued: boolean }) => {
      setQueued(payload.queued);
    });

    socket.on("room:left", () => {
      stopLoops();
      setRoomState(null);
      setSessionToken(null);
      setTimerMode("IDLE");
      setOwnFinishedAck(null);
      setDisplayMs(0);
      setHoldHint(null);
      void fetchLobbyStats();
    });

    socket.on("error:message", (payload: { message: string }) => {
      setErrorMsg(payload.message);
    });

    socket.on("match:token", (payload: PrivateRoundTokenPayload) => {
      stopLoops();
      setSessionToken(payload.sessionToken);
      setTimerMode("IDLE");
      setDisplayMs(0);
      setInspectSecondsLeft(15);
      setInspectWarning("NONE");
      setActivePenalty("NONE");
      setOwnFinishedAck(null);
      setHoldHint(null);
      beep8PlayedRef.current = false;
      beep12PlayedRef.current = false;
      ignoreKeyUntilUpRef.current = false;
      pointerActiveRef.current = false;
    });

    socket.on("match:solve_started", (ack: SolveStartedAck) => {
      setActivePenalty(ack.penalty);
    });

    socket.on("match:finished_ack", (ack: SolveFinishedAck) => {
      stopLoops();
      setTimerMode("FINISHED");
      setOwnFinishedAck(ack);
      if (ack.rawTimeMs !== null) {
        setDisplayMs(ack.rawTimeMs);
      }
      setActivePenalty(ack.penalty);
    });

    socket.on("room:state", (nextRoom: RoomStatePayload) => {
      setRoomState(nextRoom);
      setQueued(false);
      setErrorMsg(null);

      if (nextRoom.phase === "COMPLETED") {
        stopLoops();
        setTimerMode("FINISHED");
        void fetchLobbyStats();
      }
    });

    void fetchLobbyStats();

    return () => {
      stopLoops();
      socket.disconnect();
    };
  }, [fetchLobbyStats, initialRoomCode, stopLoops]);

  const selfParticipant = useMemo(() => {
    if (!roomState || !player) return null;
    return roomState.participants.find((p) => p.playerId === player.id) ?? null;
  }, [roomState, player]);

  const opponentParticipant = useMemo(() => {
    if (!roomState || !player) return null;
    return roomState.participants.find((p) => p.playerId !== player.id) ?? null;
  }, [roomState, player]);

  // Animation loop for Inspection and Solving
  useEffect(() => {
    if (
      timerMode !== "INSPECTING" &&
      timerMode !== "HOLDING" &&
      timerMode !== "ARMED" &&
      timerMode !== "SOLVING"
    ) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    const tick = () => {
      const now = performance.now();
      const mode = timerModeRef.current;

      if (mode === "INSPECTING" || mode === "HOLDING" || mode === "ARMED") {
        const elapsed = now - inspectStartPerfRef.current;
        if (elapsed >= 8000 && !beep8PlayedRef.current) {
          beep8PlayedRef.current = true;
          if (soundEnabledRef.current) playBeep(880, 90, 0.08);
        }
        if (elapsed >= 12000 && !beep12PlayedRef.current) {
          beep12PlayedRef.current = true;
          if (soundEnabledRef.current) playDoubleBeep();
        }

        if (elapsed > 17000) {
          setInspectSecondsLeft(0);
          setInspectWarning("DNF");
        } else if (elapsed > 15000) {
          setInspectSecondsLeft(0);
          setInspectWarning("+2");
        } else {
          setInspectSecondsLeft(Math.ceil((15000 - elapsed) / 1000));
          setInspectWarning("NONE");
        }
      } else if (mode === "SOLVING") {
        setDisplayMs(now - solveStartPerfRef.current);
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [timerMode]);

  const startInspection = useCallback(() => {
    const room = roomStateRef.current;
    const token = sessionTokenRef.current;
    if (!room || !token || room.phase !== "ACTIVE") return;
    if (timerModeRef.current !== "IDLE") return;

    inspectStartPerfRef.current = performance.now();
    beep8PlayedRef.current = false;
    beep12PlayedRef.current = false;
    setInspectSecondsLeft(15);
    setInspectWarning("NONE");
    setHoldHint(null);
    setTimerMode("INSPECTING");
    timerModeRef.current = "INSPECTING";

    socketRef.current?.emit("match:inspect", {
      roomCode: room.roomCode,
      sessionToken: token,
    });
  }, []);

  const beginArmHold = useCallback(() => {
    if (timerModeRef.current !== "INSPECTING") return;
    setHoldHint(null);
    setTimerMode("HOLDING");
    timerModeRef.current = "HOLDING";

    if (holdTimeoutRef.current !== null) {
      window.clearTimeout(holdTimeoutRef.current);
    }

    holdTimeoutRef.current = window.setTimeout(() => {
      if (timerModeRef.current === "HOLDING") {
        setTimerMode("ARMED");
        timerModeRef.current = "ARMED";
      }
    }, HOLD_ARM_MS);
  }, []);

  const releaseArmHold = useCallback(() => {
    const mode = timerModeRef.current;
    if (holdTimeoutRef.current !== null) {
      window.clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }

    if (mode === "HOLDING") {
      setTimerMode("INSPECTING");
      timerModeRef.current = "INSPECTING";
      setHoldHint("Hold for 0.25s until green before releasing");
      return;
    }

    if (mode === "ARMED") {
      const room = roomStateRef.current;
      const token = sessionTokenRef.current;
      if (!room || !token) return;

      const inspectElapsed = performance.now() - inspectStartPerfRef.current;
      if (inspectElapsed > 17000) {
        // Let server enforce DNF cleanly
        socketRef.current?.emit("match:start", {
          roomCode: room.roomCode,
          sessionToken: token,
        });
        setTimerMode("FINISHED");
        timerModeRef.current = "FINISHED";
        return;
      }

      solveStartPerfRef.current = performance.now();
      setDisplayMs(0);
      setActivePenalty(inspectElapsed > 15000 ? "+2" : "NONE");
      setTimerMode("SOLVING");
      timerModeRef.current = "SOLVING";

      if (soundEnabledRef.current) playBeep(1320, 45, 0.05);

      socketRef.current?.emit("match:start", {
        roomCode: room.roomCode,
        sessionToken: token,
      });
    }
  }, []);

  const stopSolve = useCallback(() => {
    if (timerModeRef.current !== "SOLVING") return;
    const elapsedMs = performance.now() - solveStartPerfRef.current;
    const room = roomStateRef.current;
    const token = sessionTokenRef.current;

    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    setDisplayMs(elapsedMs);
    setTimerMode("FINISHED");
    timerModeRef.current = "FINISHED";

    if (soundEnabledRef.current) playBeep(660, 60, 0.07);

    if (room && token) {
      socketRef.current?.emit("match:stop", {
        roomCode: room.roomCode,
        sessionToken: token,
        clientSolveMs: elapsedMs,
      });
    }
  }, []);

  // Desktop keyboard controls (Spacebar & any-key stop)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;

      const room = roomStateRef.current;
      if (!room || room.phase !== "ACTIVE") return;

      const mode = timerModeRef.current;

      if (mode === "SOLVING") {
        e.preventDefault();
        if (e.repeat) return;
        ignoreKeyUntilUpRef.current = true;
        stopSolve();
        return;
      }

      if (e.code === "Space") {
        e.preventDefault();
        if (e.repeat || ignoreKeyUntilUpRef.current) return;

        if (mode === "IDLE") {
          ignoreKeyUntilUpRef.current = true;
          startInspection();
        } else if (mode === "INSPECTING") {
          beginArmHold();
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;

      if (ignoreKeyUntilUpRef.current) {
        ignoreKeyUntilUpRef.current = false;
        return;
      }

      if (e.code === "Space") {
        e.preventDefault();
        const mode = timerModeRef.current;
        if (mode === "HOLDING" || mode === "ARMED") {
          releaseArmHold();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [beginArmHold, releaseArmHold, startInspection, stopSolve]);

  // Mobile & mouse pointer handlers for the timer pad
  const handlePadPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const room = roomStateRef.current;
    if (!room || room.phase !== "ACTIVE") return;

    e.preventDefault();
    const mode = timerModeRef.current;

    if (mode === "SOLVING") {
      pointerActiveRef.current = false;
      stopSolve();
      return;
    }

    if (mode === "IDLE") {
      pointerActiveRef.current = false;
      startInspection();
      return;
    }

    if (mode === "INSPECTING") {
      pointerActiveRef.current = true;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture unsupported
      }
      beginArmHold();
    }
  };

  const handlePadPointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointerActiveRef.current) return;
    pointerActiveRef.current = false;
    e.preventDefault();
    releaseArmHold();
  };

  const handleSaveUsername = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = usernameInput.trim().slice(0, 20);
    if (!cleaned || !socketRef.current) return;
    const clientId = getOrCreateClientId();
    window.localStorage.setItem("cubeduel_username", cleaned);
    socketRef.current.emit("player:identify", {
      clientId,
      username: cleaned,
    });
  };

  const handleCopyInvite = async () => {
    if (!roomState) return;
    const shareUrl = `${window.location.origin}/?room=${roomState.roomCode}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setCopiedCode(false);
    }
  };

  const renderTimerText = () => {
    if (timerMode === "IDLE") return "READY";
    if (
      timerMode === "INSPECTING" ||
      timerMode === "HOLDING" ||
      timerMode === "ARMED"
    ) {
      if (inspectWarning === "DNF") return "DNF";
      if (inspectWarning === "+2") return "+2";
      return String(inspectSecondsLeft);
    }
    if (timerMode === "SOLVING") {
      return formatSolveTime(displayMs, "NONE");
    }
    if (ownFinishedAck) {
      return formatSolveTime(ownFinishedAck.finalTimeMs, ownFinishedAck.penalty);
    }
    if (selfParticipant && roomState?.phase === "COMPLETED") {
      return formatSolveTime(
        selfParticipant.finalTimeMs,
        selfParticipant.penalty
      );
    }
    return formatSolveTime(displayMs, activePenalty);
  };

  const timerColorClass = useMemo(() => {
    if (timerMode === "HOLDING") return "text-rose-400";
    if (timerMode === "ARMED") return "text-emerald-400";
    if (timerMode === "INSPECTING") {
      if (inspectWarning === "DNF") return "text-rose-500";
      if (inspectWarning === "+2") return "text-amber-400";
      return "text-amber-300";
    }
    if (timerMode === "SOLVING") return "text-zinc-50";
    if (timerMode === "FINISHED") {
      if (ownFinishedAck?.penalty === "DNF") return "text-rose-400";
      return "text-emerald-300";
    }
    return "text-zinc-200";
  }, [inspectWarning, ownFinishedAck?.penalty, timerMode]);

  const padBorderClass = useMemo(() => {
    if (timerMode === "HOLDING")
      return "border-rose-500/60 bg-rose-950/20 shadow-[0_0_40px_-12px_rgba(244,63,94,0.35)]";
    if (timerMode === "ARMED")
      return "border-emerald-400 bg-emerald-950/30 shadow-[0_0_50px_-10px_rgba(16,185,129,0.45)]";
    if (timerMode === "SOLVING")
      return "border-zinc-700 bg-zinc-900/90";
    if (timerMode === "INSPECTING")
      return "border-amber-500/40 bg-amber-950/10";
    return "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700";
  }, [timerMode]);

  return (
    <div className="mx-auto flex min-h-screen max-w-5xl flex-col px-4 py-4 sm:px-6 sm:py-6">
      {/* Top Navbar */}
      <header className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 pb-4">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 font-mono text-sm font-bold text-zinc-950 shadow">
            3x3
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
                CubeDuel
              </h1>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  connected
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-rose-500/15 text-rose-300"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    connected ? "bg-emerald-400" : "bg-rose-400"
                  }`}
                />
                {connected ? "Live" : "Reconnecting"}
              </span>
            </div>
            <p className="text-xs text-zinc-500">
              Server-authoritative 1v1 speedcubing arena
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setSoundEnabled((v) => !v)}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-200"
            title={soundEnabled ? "Mute inspection cues" : "Enable inspection cues"}
          >
            {soundEnabled ? (
              <Volume2 className="h-4 w-4" />
            ) : (
              <VolumeX className="h-4 w-4" />
            )}
          </button>

          {player && (
            <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/90 px-3 py-1.5 text-xs">
              <span className="font-medium text-zinc-200">{player.username}</span>
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono font-semibold text-emerald-300">
                {player.elo} ELO
              </span>
            </div>
          )}
        </div>
      </header>

      {errorMsg && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-sm text-rose-200">
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-xs text-rose-300 underline hover:text-rose-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ARENA VIEW (When inside a room) */}
      {roomState ? (
        <main className="flex flex-1 flex-col gap-4">
          {/* Room Header & Players Status */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {/* You */}
            <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/70 px-4 py-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs uppercase tracking-wider text-zinc-500">
                    You
                  </span>
                  <span className="font-mono text-xs text-emerald-400">
                    {selfParticipant?.elo ?? player?.elo ?? 1200}
                  </span>
                </div>
                <p className="font-medium text-zinc-100">
                  {selfParticipant?.username ?? player?.username}
                </p>
              </div>
              {selfParticipant && (
                <span
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium ${
                    statusBadgeMeta(selfParticipant.status).className
                  }`}
                >
                  {statusBadgeMeta(selfParticipant.status).label}
                </span>
              )}
            </div>

            {/* Room Code Center Card */}
            <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/70 px-4 py-3">
              <div>
                <p className="text-[11px] uppercase tracking-wider text-zinc-500">
                  Room {roomState.roomCode} · Round #{Math.max(1, roomState.roundNumber)}
                </p>
                <div className="mt-0.5 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopyInvite}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-300 hover:text-white"
                  >
                    {copiedCode ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                        Copied link
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        Copy invite
                      </>
                    )}
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={() => socketRef.current?.emit("room:leave")}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700/80 px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-rose-500/40 hover:bg-rose-950/30 hover:text-rose-200"
              >
                <LogOut className="h-3.5 w-3.5" />
                Leave
              </button>
            </div>

            {/* Opponent */}
            <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/70 px-4 py-3">
              {opponentParticipant ? (
                <>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs uppercase tracking-wider text-zinc-500">
                        Opponent
                      </span>
                      <span className="font-mono text-xs text-amber-400">
                        {opponentParticipant.elo}
                      </span>
                      {!opponentParticipant.connected && (
                        <span className="text-[11px] text-rose-400">
                          (offline)
                        </span>
                      )}
                    </div>
                    <p className="font-medium text-zinc-100">
                      {opponentParticipant.username}
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <span
                      className={`rounded-full border px-2.5 py-1 text-xs font-medium ${
                        statusBadgeMeta(opponentParticipant.status).className
                      }`}
                    >
                      {statusBadgeMeta(opponentParticipant.status).label}
                    </span>
                    {roomState.phase !== "COMPLETED" && (
                      <span className="font-mono text-[11px] text-zinc-500">
                        {opponentParticipant.status === "FINISHED"
                          ? "Time hidden"
                          : "—"}
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex w-full items-center justify-between text-sm text-zinc-400">
                  <span>Waiting for opponent...</span>
                  <span className="font-mono text-xs text-zinc-500">
                    Code: {roomState.roomCode}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Waiting for Opponent Screen */}
          {roomState.phase === "WAITING_OPPONENT" && (
            <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center">
              <Users className="mb-3 h-10 w-10 text-emerald-400" />
              <h2 className="text-lg font-semibold text-zinc-100">
                Share room code with your opponent
              </h2>
              <p className="mt-1 text-sm text-zinc-400">
                The 20-move scramble and 15s WCA inspection start as soon as both players are in.
              </p>
              <div className="mt-5 flex items-center gap-3 rounded-xl border border-zinc-700 bg-zinc-950 px-5 py-3">
                <span className="font-mono text-2xl font-bold tracking-[0.25em] text-emerald-300">
                  {roomState.roomCode}
                </span>
                <button
                  type="button"
                  onClick={handleCopyInvite}
                  className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                >
                  {copiedCode ? "Copied" : "Copy Link"}
                </button>
              </div>
            </div>
          )}

          {/* Active or Completed Match */}
          {roomState.phase !== "WAITING_OPPONENT" && roomState.scramble && (
            <>
              {/* Scramble + 2D Cube Net */}
              <div className="flex flex-col items-center justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:flex-row sm:px-6">
                <div className="flex-1 text-center sm:text-left">
                  <p className="text-[11px] font-medium uppercase tracking-widest text-zinc-500">
                    Official 3x3 Scramble · 20 Moves
                  </p>
                  <p className="mt-1.5 font-mono text-base font-medium leading-relaxed tracking-wide text-zinc-100 sm:text-lg">
                    {roomState.scramble}
                  </p>
                </div>
                {roomState.cubeState && (
                  <div className="shrink-0">
                    <CubeNet cubeState={roomState.cubeState} compact />
                  </div>
                )}
              </div>

              {/* Completed Match Results */}
              {roomState.phase === "COMPLETED" && selfParticipant && opponentParticipant ? (
                <div className="flex flex-1 flex-col justify-center gap-5 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6">
                  <div className="text-center">
                    {roomState.isDraw ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-800 px-3.5 py-1 text-xs font-semibold uppercase tracking-wider text-zinc-200">
                        Match Draw
                      </span>
                    ) : roomState.winnerId === selfParticipant.playerId ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 px-4 py-1 text-xs font-semibold uppercase tracking-wider text-emerald-300">
                        <Trophy className="h-3.5 w-3.5" />
                        Victory
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/20 px-4 py-1 text-xs font-semibold uppercase tracking-wider text-rose-300">
                        Defeat
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {[
                      { label: "You", p: selfParticipant },
                      { label: "Opponent", p: opponentParticipant },
                    ].map(({ label, p }) => {
                      const isWinner = roomState.winnerId === p.playerId;
                      const eloDelta =
                        p.eloAfter !== null && p.eloBefore !== null
                          ? p.eloAfter - p.eloBefore
                          : 0;
                      return (
                        <div
                          key={p.playerId}
                          className={`rounded-xl border p-5 ${
                            isWinner
                              ? "border-emerald-500/50 bg-emerald-950/20"
                              : "border-zinc-800 bg-zinc-950/60"
                          }`}
                        >
                          <div className="flex items-center justify-between">
                            <div>
                              <p className="text-xs text-zinc-500">{label}</p>
                              <p className="text-base font-semibold text-zinc-100">
                                {p.username}
                              </p>
                            </div>
                            <div className="text-right font-mono text-xs">
                              <span className="text-zinc-400">
                                {p.eloBefore ?? p.elo} → {p.eloAfter ?? p.elo}
                              </span>
                              <span
                                className={`ml-1.5 font-semibold ${
                                  eloDelta > 0
                                    ? "text-emerald-400"
                                    : eloDelta < 0
                                      ? "text-rose-400"
                                      : "text-zinc-400"
                                }`}
                              >
                                ({eloDelta >= 0 ? `+${eloDelta}` : eloDelta})
                              </span>
                            </div>
                          </div>

                          <div className="mt-4 flex items-baseline justify-between">
                            <span className="font-mono text-4xl font-bold tabular-nums text-zinc-50">
                              {formatSolveTime(p.finalTimeMs, p.penalty)}
                            </span>
                            {p.penalty && p.penalty !== "NONE" && (
                              <span className="rounded bg-amber-500/20 px-2 py-0.5 font-mono text-xs font-semibold text-amber-300">
                                Penalty: {p.penalty}
                              </span>
                            )}
                          </div>
                          {p.rawTimeMs !== null && p.penalty === "+2" && (
                            <p className="mt-1 font-mono text-xs text-zinc-500">
                              Raw: {formatSolveTime(p.rawTimeMs, "NONE")} + 2.00s
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                    <button
                      type="button"
                      disabled={selfParticipant.wantsRematch}
                      onClick={() =>
                        socketRef.current?.emit("match:rematch", {
                          roomCode: roomState.roomCode,
                        })
                      }
                      className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-6 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-400"
                    >
                      <RefreshCw className="h-4 w-4" />
                      {selfParticipant.wantsRematch
                        ? "Waiting for opponent rematch..."
                        : opponentParticipant.wantsRematch
                          ? "Accept Rematch (1/2 Ready)"
                          : "Play Next Round"}
                    </button>

                    <button
                      type="button"
                      onClick={() => socketRef.current?.emit("room:leave")}
                      className="rounded-xl border border-zinc-700 px-5 py-3 text-sm font-medium text-zinc-300 hover:bg-zinc-800"
                    >
                      Back to Lobby
                    </button>
                  </div>
                </div>
              ) : (
                /* Interactive Monotonic Timer Pad */
                <div
                  onPointerDown={handlePadPointerDown}
                  onPointerUp={handlePadPointerUpOrCancel}
                  onPointerCancel={handlePadPointerUpOrCancel}
                  className={`timer-pad flex min-h-[300px] flex-1 cursor-pointer flex-col items-center justify-center rounded-2xl border-2 p-6 text-center transition-colors sm:min-h-[360px] ${padBorderClass}`}
                >
                  {activePenalty === "+2" && timerMode === "SOLVING" && (
                    <span className="mb-2 rounded-full bg-amber-500/20 px-3 py-0.5 font-mono text-xs font-semibold text-amber-300">
                      +2 Inspection Penalty Active
                    </span>
                  )}

                  <div
                    className={`font-mono text-6xl font-bold tracking-tight tabular-nums sm:text-8xl ${timerColorClass}`}
                  >
                    {renderTimerText()}
                  </div>

                  <div className="mt-5 max-w-md space-y-1.5 text-sm text-zinc-400">
                    {timerMode === "IDLE" && (
                      <>
                        <p className="font-medium text-zinc-200">
                          Tap here or press <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs">Space</kbd> to start 15s WCA Inspection
                        </p>
                        <p className="text-xs text-zinc-500">
                          15–17s = +2 penalty · &gt;17s = DNF
                        </p>
                      </>
                    )}

                    {timerMode === "INSPECTING" && (
                      <>
                        <p className="font-medium text-amber-200">
                          Hold <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs">Space</kbd> or Touch &amp; Hold screen (0.25s) to arm
                        </p>
                        {holdHint && (
                          <p className="text-xs text-rose-400">{holdHint}</p>
                        )}
                      </>
                    )}

                    {timerMode === "HOLDING" && (
                      <p className="font-medium text-rose-300">
                        Keep holding...
                      </p>
                    )}

                    {timerMode === "ARMED" && (
                      <p className="font-semibold text-emerald-300">
                        READY — Release to start solve!
                      </p>
                    )}

                    {timerMode === "SOLVING" && (
                      <p className="font-medium text-zinc-300">
                        Press any key or tap screen to STOP
                      </p>
                    )}

                    {timerMode === "FINISHED" && (
                      <div className="space-y-1">
                        <p className="font-medium text-zinc-200">
                          Solve locked &amp; verified by server
                        </p>
                        <p className="text-xs text-zinc-400">
                          Waiting for{" "}
                          <span className="text-zinc-200">
                            {opponentParticipant?.username ?? "opponent"}
                          </span>{" "}
                          ({opponentParticipant ? statusBadgeMeta(opponentParticipant.status).label : "Working"})...
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </main>
      ) : (
        /* LOBBY VIEW */
        <main className="flex flex-1 flex-col gap-6">
          {/* Profile + Matchmaking Grid */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Player Card */}
            <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 lg:col-span-5">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">
                  Your Cuber Profile
                </h2>
                {player && (
                  <span className="font-mono text-xs text-zinc-500">
                    {player.wins}W / {player.losses}L / {player.draws}D
                  </span>
                )}
              </div>

              <form onSubmit={handleSaveUsername} className="mt-4 flex gap-2">
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  maxLength={20}
                  placeholder="Enter nickname"
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-2 text-sm text-zinc-100 outline-none focus:border-emerald-500"
                />
                <button
                  type="submit"
                  className="shrink-0 rounded-xl border border-zinc-700 bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                >
                  Save
                </button>
              </form>

              <div className="mt-5 grid grid-cols-3 gap-2.5">
                <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-3">
                  <p className="text-[11px] text-zinc-500">ELO Rating</p>
                  <p className="mt-0.5 font-mono text-xl font-bold text-emerald-400">
                    {player?.elo ?? 1200}
                  </p>
                </div>
                <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-3">
                  <p className="text-[11px] text-zinc-500">Best Single</p>
                  <p className="mt-0.5 font-mono text-xl font-bold text-zinc-100">
                    {player?.bestTimeMs
                      ? formatSolveTime(player.bestTimeMs, "NONE")
                      : "—"}
                  </p>
                </div>
                <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-3">
                  <p className="text-[11px] text-zinc-500">Matches</p>
                  <p className="mt-0.5 font-mono text-xl font-bold text-zinc-100">
                    {player ? player.wins + player.losses + player.draws : 0}
                  </p>
                </div>
              </div>
            </section>

            {/* Matchmaking & Rooms Card */}
            <section className="flex flex-col justify-between gap-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 lg:col-span-7">
              <div>
                <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">
                  1v1 Matchmaking
                </h2>
                <p className="mt-1 text-sm text-zinc-400">
                  Race identical 20-move scrambles with WCA 15s inspection and live ELO stakes.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {queued ? (
                  <button
                    type="button"
                    onClick={() => socketRef.current?.emit("queue:leave")}
                    className="flex items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-4 py-3.5 text-sm font-semibold text-amber-200 transition hover:bg-amber-500/25"
                  >
                    <Search className="h-4 w-4 animate-pulse" />
                    Searching Opponent... (Cancel)
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!connected || !player}
                    onClick={() => socketRef.current?.emit("queue:join")}
                    className="flex items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-50"
                  >
                    <Zap className="h-4 w-4" />
                    Quick Match (1v1 Random)
                  </button>
                )}

                <button
                  type="button"
                  disabled={!connected || !player || queued}
                  onClick={() => socketRef.current?.emit("room:create")}
                  className="flex items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-3.5 text-sm font-semibold text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" />
                  Create Private Room
                </button>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!joinCodeInput.trim()) return;
                  socketRef.current?.emit("room:join", {
                    roomCode: joinCodeInput.trim().toUpperCase(),
                  });
                }}
                className="flex gap-2 border-t border-zinc-800/80 pt-4"
              >
                <input
                  type="text"
                  value={joinCodeInput}
                  onChange={(e) => setJoinCodeInput(e.target.value.toUpperCase())}
                  maxLength={8}
                  placeholder="Enter 6-char room code (e.g. A7K9P2)"
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 font-mono text-sm uppercase tracking-wider text-zinc-100 outline-none focus:border-emerald-500"
                />
                <button
                  type="submit"
                  disabled={!connected || !player || !joinCodeInput.trim()}
                  className="shrink-0 rounded-xl bg-zinc-100 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-40"
                >
                  Join Room
                </button>
              </form>
            </section>
          </div>

          {/* Leaderboard & Match History */}
          <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab("leaderboard")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    activeTab === "leaderboard"
                      ? "bg-zinc-100 text-zinc-950"
                      : "bg-zinc-800/80 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <Flame className="h-3.5 w-3.5" />
                  ELO Leaderboard
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("history")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    activeTab === "history"
                      ? "bg-zinc-100 text-zinc-950"
                      : "bg-zinc-800/80 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <History className="h-3.5 w-3.5" />
                  Recent Matches
                </button>
              </div>

              <button
                type="button"
                onClick={() => void fetchLobbyStats()}
                className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-zinc-200"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loadingStats ? "animate-spin" : ""}`}
                />
                Refresh
              </button>
            </div>

            {activeTab === "leaderboard" ? (
              leaderboard.length === 0 ? (
                <p className="py-6 text-center text-sm text-zinc-500">
                  No ranked players yet. Start a duel to claim #1!
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-zinc-800 text-xs uppercase text-zinc-500">
                      <tr>
                        <th className="py-2 pr-4">#</th>
                        <th className="py-2 pr-4">Cuber</th>
                        <th className="py-2 pr-4">ELO</th>
                        <th className="py-2 pr-4">W / L / D</th>
                        <th className="py-2">Best</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60">
                      {leaderboard.map((row, idx) => (
                        <tr key={row.id} className="text-zinc-200">
                          <td className="py-2.5 pr-4 font-mono text-xs text-zinc-500">
                            {idx + 1}
                          </td>
                          <td className="py-2.5 pr-4 font-medium">
                            {row.username}
                          </td>
                          <td className="py-2.5 pr-4 font-mono font-semibold text-emerald-400">
                            {row.elo}
                          </td>
                          <td className="py-2.5 pr-4 font-mono text-xs text-zinc-400">
                            {row.wins} / {row.losses} / {row.draws}
                          </td>
                          <td className="py-2.5 font-mono text-xs">
                            {row.bestTimeMs
                              ? formatSolveTime(row.bestTimeMs, "NONE")
                              : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : matches.length === 0 ? (
              <p className="py-6 text-center text-sm text-zinc-500">
                No completed duels recorded yet.
              </p>
            ) : (
              <div className="space-y-2.5">
                {matches.map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-col justify-between gap-2 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-4 py-3 sm:flex-row sm:items-center"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span
                        className={`font-medium ${
                          m.winnerId === m.player1.id
                            ? "text-emerald-300"
                            : "text-zinc-200"
                        }`}
                      >
                        {m.player1.username}
                      </span>
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-xs">
                        {formatSolveTime(m.player1.finalMs, m.player1.penalty)}
                      </span>
                      <span className="text-xs text-zinc-500">vs</span>
                      <span
                        className={`font-medium ${
                          m.winnerId === m.player2.id
                            ? "text-emerald-300"
                            : "text-zinc-200"
                        }`}
                      >
                        {m.player2.username}
                      </span>
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-xs">
                        {formatSolveTime(m.player2.finalMs, m.player2.penalty)}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-zinc-500">
                      Room {m.roomCode} · R{m.roundNumber}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </main>
      )}
    </div>
  );
}
