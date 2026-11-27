// d:\Project\cubeduel\src\components\CameraVerification.tsx — Auto-capture Calibration, 6-face Scanner & Evidence/Report modal
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Flag,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Video,
  X,
} from "lucide-react";
import { playBeep } from "@/lib/audio";
import {
  classifyGridStickers,
  GRID_BOX_WIDTH_RATIO,
  labDistance,
  listCameraDevices,
  openVerifiedCameraStream,
  rgbToLab,
  sampleGridRgbFromVideo,
  saveCalibration,
  type CameraDeviceOption,
  type CubeCalibrationMap,
} from "@/lib/cameraVision";
import { FACE_COLORS, FACE_ORDER } from "@/lib/cube";
import type {
  CubeState,
  FaceKey,
  MatchEvidenceSummary,
} from "@/lib/types";

const FACE_SCAN_GUIDES: Record<
  FaceKey,
  { title: string; orientationHint: string }
> = {
  U: {
    title: "U — Top Face (White Center)",
    orientationHint: "Hold White center toward camera with Green (F) at BOTTOM",
  },
  R: {
    title: "R — Right Face (Red Center)",
    orientationHint: "Hold Red center toward camera with White (U) at TOP",
  },
  F: {
    title: "F — Front Face (Green Center)",
    orientationHint: "Hold Green center toward camera with White (U) at TOP",
  },
  D: {
    title: "D — Bottom Face (Yellow Center)",
    orientationHint: "Hold Yellow center toward camera with Green (F) at TOP",
  },
  L: {
    title: "L — Left Face (Orange Center)",
    orientationHint: "Hold Orange center toward camera with White (U) at TOP",
  },
  B: {
    title: "B — Back Face (Blue Center)",
    orientationHint: "Hold Blue center toward camera with White (U) at TOP",
  },
};

function FaceMiniGrid({
  stickers,
  highlightError,
}: {
  stickers: FaceKey[];
  highlightError?: boolean;
}) {
  return (
    <div
      className={`grid grid-cols-3 gap-1 rounded-lg bg-zinc-950 p-1.5 ring-1 ${
        highlightError ? "ring-rose-500" : "ring-zinc-800"
      }`}
    >
      {stickers.map((f, idx) => (
        <span
          key={idx}
          className="h-5 w-5 rounded-[3px] sm:h-6 sm:w-6"
          style={{ backgroundColor: FACE_COLORS[f].hex }}
        />
      ))}
    </div>
  );
}

interface CameraSetupPanelProps {
  stream: MediaStream | null;
  cameraLabel: string | null;
  calibration: CubeCalibrationMap | null;
  onStreamReady: (stream: MediaStream, label: string) => void;
  onCalibrationComplete: (map: CubeCalibrationMap) => void;
  onClose?: () => void;
}

export function CameraSetupPanel({
  stream,
  cameraLabel,
  calibration,
  onStreamReady,
  onCalibrationComplete,
  onClose,
}: CameraSetupPanelProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [devices, setDevices] = useState<CameraDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [loadingCam, setLoadingCam] = useState(false);

  const [autoCalibrate, setAutoCalibrate] = useState(true);
  const [calibratingIdx, setCalibratingIdx] = useState<number>(0);
  const [draftCalibration, setDraftCalibration] = useState<
    Partial<CubeCalibrationMap>
  >(() => calibration ?? {});
  const [liveCenterRgb, setLiveCenterRgb] = useState<[number, number, number]>([
    120, 120, 120,
  ]);
  const [liveGridStickers, setLiveGridStickers] = useState<FaceKey[] | null>(
    null
  );
  const [holdProgress, setHoldProgress] = useState(0);
  const [autoCalibHint, setAutoCalibHint] = useState<string>(
    "Move the target center sticker into the yellow box and hold still"
  );

  // Refs for stable auto-calibration sampling
  const prevRgbRef = useRef<[number, number, number] | null>(null);
  const steadyCountRef = useRef(0);
  const sawMotionSinceStepRef = useRef(false);
  const cooldownUntilRef = useRef(0);
  const calibratingIdxRef = useRef(0);
  const draftCalibRef = useRef<Partial<CubeCalibrationMap>>(calibration ?? {});

  useEffect(() => {
    calibratingIdxRef.current = calibratingIdx;
  }, [calibratingIdx]);

  useEffect(() => {
    draftCalibRef.current = draftCalibration;
  }, [draftCalibration]);

  const refreshDevices = async () => {
    const list = await listCameraDevices();
    setDevices(list);
  };

  useEffect(() => {
    void refreshDevices();
  }, []);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.srcObject = stream;
    if (stream) {
      void v.play().catch(() => {});
    }
  }, [stream]);

  const captureColorForIndex = useCallback(
    (idx: number, rgb: [number, number, number]) => {
      const face = FACE_ORDER[idx];
      const next: Partial<CubeCalibrationMap> = {
        ...draftCalibRef.current,
        [face]: {
          face,
          rgb,
          lab: rgbToLab(rgb[0], rgb[1], rgb[2]),
        },
      };
      draftCalibRef.current = next;
      setDraftCalibration(next);
      playBeep(980, 45, 0.04);

      steadyCountRef.current = 0;
      sawMotionSinceStepRef.current = false;
      cooldownUntilRef.current = Date.now() + 700;
      setHoldProgress(0);

      if (idx < FACE_ORDER.length - 1) {
        setCalibratingIdx(idx + 1);
      } else {
        const complete = next as CubeCalibrationMap;
        saveCalibration(complete);
        onCalibrationComplete(complete);
      }
    },
    [onCalibrationComplete]
  );

  // Sample live video center pixel + auto-capture steady distinct colors
  useEffect(() => {
    if (!stream) return;
    const id = window.setInterval(() => {
      const v = videoRef.current;
      if (!v) return;
      if (!canvasRef.current) {
        canvasRef.current = document.createElement("canvas");
      }
      const grid = sampleGridRgbFromVideo(v, canvasRef.current);
      if (!grid) return;

      const rgb = grid[4];
      setLiveCenterRgb(rgb);

      const activeMap =
        Object.keys(draftCalibRef.current).length === 6
          ? (draftCalibRef.current as CubeCalibrationMap)
          : calibration;
      if (activeMap) {
        setLiveGridStickers(classifyGridStickers(grid, activeMap));
      }

      if (!autoCalibrate || Date.now() < cooldownUntilRef.current) {
        setHoldProgress(0);
        prevRgbRef.current = rgb;
        return;
      }

      const prev = prevRgbRef.current;
      prevRgbRef.current = rgb;
      if (!prev) return;

      const frameDelta = Math.hypot(
        rgb[0] - prev[0],
        rgb[1] - prev[1],
        rgb[2] - prev[2]
      );

      if (frameDelta > 10) {
        sawMotionSinceStepRef.current = true;
        steadyCountRef.current = 0;
        setHoldProgress(0);
        setAutoCalibHint("Hold cube still to lock color...");
        return;
      }

      const idx = calibratingIdxRef.current;
      const target = FACE_ORDER[idx];
      const currentLab = rgbToLab(rgb[0], rgb[1], rgb[2]);

      // Avoid auto-capturing dark/empty background on step 1 (White) or repeating an already-sampled face
      if (idx === 0 && currentLab.L < 48) {
        steadyCountRef.current = 0;
        setHoldProgress(0);
        setAutoCalibHint("Place bright White center sticker in the yellow box");
        return;
      }

      const capturedEarlier = FACE_ORDER.slice(0, idx)
        .map((f) => draftCalibRef.current[f]?.lab)
        .filter(Boolean);
      const tooCloseToPrevious = capturedEarlier.some(
        (lab) => lab && labDistance(currentLab, lab) < 16
      );

      if (tooCloseToPrevious) {
        steadyCountRef.current = 0;
        setHoldProgress(0);
        setAutoCalibHint(
          `Rotate cube to ${FACE_COLORS[target].label} center (still seeing previous color)`
        );
        return;
      }

      // Require seeing either sticker movement first (for step 0) or distinct new color (for steps 1..5)
      if (idx === 0 && !sawMotionSinceStepRef.current && currentLab.L < 65) {
        setAutoCalibHint("Move White sticker into the yellow box...");
        return;
      }

      steadyCountRef.current += 1;
      const needed = 7; // ~1.05s at 150ms interval
      const pct = Math.min(100, Math.round((steadyCountRef.current / needed) * 100));
      setHoldProgress(pct);
      setAutoCalibHint(`Locking ${FACE_COLORS[target].label}... ${pct}%`);

      if (steadyCountRef.current >= needed) {
        captureColorForIndex(idx, rgb);
      }
    }, 150);

    return () => window.clearInterval(id);
  }, [autoCalibrate, calibration, captureColorForIndex, stream]);

  const handleStartCamera = async (deviceId?: string) => {
    setLoadingCam(true);
    setCameraError(null);
    try {
      const res = await openVerifiedCameraStream(deviceId || undefined);
      onStreamReady(res.stream, res.label);
      await refreshDevices();
    } catch (err) {
      setCameraError(
        err instanceof Error ? err.message : "Unable to access camera."
      );
    } finally {
      setLoadingCam(false);
    }
  };

  const targetFace = FACE_ORDER[calibratingIdx];

  return (
    <div className="rounded-2xl border border-zinc-800 bg-zinc-900/90 p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-5 w-5 text-emerald-400" />
          <div>
            <h3 className="text-sm font-semibold text-zinc-100">
              Ranked Camera &amp; Color Calibration
            </h3>
            <p className="text-xs text-zinc-400">
              Virtual cameras are blocked. Hold each center sticker in the yellow box — auto-captures in 1s.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoCalibrate((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${
              autoCalibrate
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-700 bg-zinc-800 text-zinc-400"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            Auto-Capture: {autoCalibrate ? "ON" : "OFF"}
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {cameraError && (
        <div className="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{cameraError}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <div className="relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
            {stream ? (
              <div className="relative w-full">
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  className="block h-auto w-full"
                />
                <div
                  className="pointer-events-none absolute left-1/2 top-1/2 grid -translate-x-1/2 -translate-y-1/2 grid-cols-3 gap-1 rounded-lg border-2 border-emerald-400/80 p-1 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]"
                  style={{
                    width: `${GRID_BOX_WIDTH_RATIO * 100}%`,
                    aspectRatio: "1 / 1",
                  }}
                >
                  {Array.from({ length: 9 }).map((_, idx) => {
                    const detected = liveGridStickers?.[idx];
                    const isCenter = idx === 4;
                    return (
                      <div
                        key={idx}
                        className={`relative flex items-center justify-center rounded border ${
                          isCenter
                            ? "border-2 border-amber-300"
                            : "border-white/40"
                        }`}
                      >
                        {detected && (
                          <span
                            className="h-3 w-3 rounded-full border border-black/50 shadow"
                            style={{
                              backgroundColor: FACE_COLORS[detected].hex,
                            }}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="absolute left-3 top-3 rounded-md bg-black/70 px-2 py-1 text-[11px] font-medium text-emerald-300">
                  LIVE · {cameraLabel}
                </div>
              </div>
            ) : (
              <div className="flex aspect-video flex-col items-center justify-center gap-3 p-6 text-center">
                <Camera className="h-10 w-10 text-zinc-600" />
                <p className="text-sm text-zinc-400">
                  Enable your physical camera to verify Ranked mode
                </p>
                <button
                  type="button"
                  disabled={loadingCam}
                  onClick={() => void handleStartCamera(selectedDeviceId)}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Video className="h-4 w-4" />
                  {loadingCam ? "Connecting..." : "Enable Camera"}
                </button>
              </div>
            )}
          </div>

          {devices.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <select
                value={selectedDeviceId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedDeviceId(nextId);
                  void handleStartCamera(nextId);
                }}
                className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 outline-none focus:border-emerald-500"
              >
                <option value="">Default Physical Camera</option>
                {devices.map((d) => (
                  <option
                    key={d.deviceId}
                    value={d.deviceId}
                    disabled={d.blocked}
                  >
                    {d.label} {d.blocked ? "(Blocked Virtual Cam)" : ""}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void handleStartCamera(selectedDeviceId)}
                className="rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-2 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                Switch
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-col justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 lg:col-span-5">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Step {calibratingIdx + 1} / 6 · Align Center Sticker
            </p>
            <div className="mt-3 flex items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/80 p-3">
              <span
                className="h-10 w-10 shrink-0 rounded-lg border border-zinc-700"
                style={{ backgroundColor: FACE_COLORS[targetFace].hex }}
              />
              <div>
                <p className="text-sm font-semibold text-zinc-100">
                  {FACE_COLORS[targetFace].label} ({targetFace})
                </p>
                <p className="text-xs text-zinc-400">
                  Put {FACE_COLORS[targetFace].label} center sticker inside the yellow center box.
                </p>
              </div>
            </div>

            {autoCalibrate && stream && (
              <div className="mt-3 space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2.5">
                <div className="flex items-center justify-between text-[11px] text-zinc-300">
                  <span>{autoCalibHint}</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className="h-full bg-emerald-400 transition-all duration-150"
                    style={{ width: `${holdProgress}%` }}
                  />
                </div>
              </div>
            )}

            <div className="mt-3 flex items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 text-xs">
              <span className="text-zinc-400">Live Center RGB:</span>
              <div className="flex items-center gap-2">
                <span
                  className="h-5 w-5 rounded border border-white/30"
                  style={{
                    backgroundColor: `rgb(${liveCenterRgb[0]}, ${liveCenterRgb[1]}, ${liveCenterRgb[2]})`,
                  }}
                />
                <span className="font-mono text-[11px] text-zinc-400">
                  {liveCenterRgb.join(", ")}
                </span>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-6 gap-1.5">
              {FACE_ORDER.map((face, idx) => {
                const sampled = draftCalibration[face];
                const active = idx === calibratingIdx;
                return (
                  <button
                    key={face}
                    type="button"
                    onClick={() => {
                      steadyCountRef.current = 0;
                      sawMotionSinceStepRef.current = false;
                      setHoldProgress(0);
                      setCalibratingIdx(idx);
                    }}
                    className={`flex flex-col items-center gap-1 rounded-lg border p-1.5 text-[11px] ${
                      active
                        ? "border-emerald-400 bg-emerald-500/10"
                        : "border-zinc-800 bg-zinc-900"
                    }`}
                  >
                    <span
                      className="h-4 w-4 rounded-sm border border-black/40"
                      style={{
                        backgroundColor: sampled
                          ? `rgb(${sampled.rgb.join(",")})`
                          : FACE_COLORS[face].hex,
                        opacity: sampled ? 1 : 0.3,
                      }}
                    />
                    <span className="font-mono text-zinc-300">{face}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              disabled={!stream}
              onClick={() => captureColorForIndex(calibratingIdx, liveCenterRgb)}
              className="w-full rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-40"
            >
              Capture Now ({FACE_COLORS[targetFace].label} {calibratingIdx + 1}/6)
            </button>
            {calibration && (
              <p className="flex items-center justify-center gap-1.5 text-xs text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Saved calibration ready
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

interface CubeFaceScannerProps {
  mode: "SCRAMBLE" | "SOLVED";
  stream: MediaStream | null;
  calibration: CubeCalibrationMap | null;
  expectedCube: CubeState;
  rejectionInfo: { mismatchedFaces: FaceKey[]; message?: string } | null;
  onSubmitCube: (cube: CubeState) => void;
  onAbortDnf?: () => void;
  onNeedRecalibrate: () => void;
}

export function CubeFaceScanner({
  mode,
  stream,
  calibration,
  expectedCube,
  rejectionInfo,
  onSubmitCube,
  onAbortDnf,
  onNeedRecalibrate,
}: CubeFaceScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [autoScan, setAutoScan] = useState(true);
  const [faceIdx, setFaceIdx] = useState(0);
  const [scanned, setScanned] = useState<Partial<CubeState>>({});
  const [liveStickers, setLiveStickers] = useState<FaceKey[]>(
    Array(9).fill("U") as FaceKey[]
  );
  const [lockProgress, setLockProgress] = useState(0);
  const [lockStatusText, setLockStatusText] = useState(
    "Align face in grid — auto-captures when matched"
  );

  // Refs for stable auto-capture inside timer loop
  const faceIdxRef = useRef(0);
  const scannedRef = useRef<Partial<CubeState>>({});
  const matchStreakRef = useRef(0);
  const mismatchStreakRef = useRef(0);
  const prevStickersKeyRef = useRef<string>("");
  const cooldownUntilRef = useRef(0);

  useEffect(() => {
    faceIdxRef.current = faceIdx;
  }, [faceIdx]);

  useEffect(() => {
    scannedRef.current = scanned;
  }, [scanned]);

  const currentFace = FACE_ORDER[faceIdx];

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !stream) return;
    v.srcObject = stream;
    void v.play().catch(() => {});
  }, [stream]);

  // Jump back to first mismatched face when server rejects
  useEffect(() => {
    if (rejectionInfo?.mismatchedFaces?.length) {
      const firstIdx = FACE_ORDER.indexOf(rejectionInfo.mismatchedFaces[0]);
      if (firstIdx !== -1) {
        matchStreakRef.current = 0;
        mismatchStreakRef.current = 0;
        cooldownUntilRef.current = Date.now() + 550;
        setLockProgress(0);
        setFaceIdx(firstIdx);
      }
    }
  }, [rejectionInfo]);

  const commitFaceAndAdvance = useCallback(
    (idx: number, stickers: FaceKey[]) => {
      const face = FACE_ORDER[idx];
      const nextScanned: Partial<CubeState> = {
        ...scannedRef.current,
        [face]: [...stickers],
      };
      scannedRef.current = nextScanned;
      setScanned(nextScanned);
      playBeep(1140, 45, 0.05);

      matchStreakRef.current = 0;
      mismatchStreakRef.current = 0;
      prevStickersKeyRef.current = "";
      cooldownUntilRef.current = Date.now() + 500;
      setLockProgress(0);

      const nextMissing = FACE_ORDER.findIndex(
        (f, i) => i > idx && !nextScanned[f]
      );
      if (nextMissing !== -1) {
        setFaceIdx(nextMissing);
        return;
      }

      const anyMissing = FACE_ORDER.findIndex((f) => !nextScanned[f]);
      if (anyMissing !== -1) {
        setFaceIdx(anyMissing);
        return;
      }

      onSubmitCube(nextScanned as CubeState);
    },
    [onSubmitCube]
  );

  useEffect(() => {
    if (!stream || !calibration) return;
    const id = window.setInterval(() => {
      const v = videoRef.current;
      if (!v) return;
      if (!canvasRef.current) {
        canvasRef.current = document.createElement("canvas");
      }
      const gridRgb = sampleGridRgbFromVideo(v, canvasRef.current);
      if (!gridRgb) return;
      const detected = classifyGridStickers(gridRgb, calibration);
      setLiveStickers(detected);

      if (!autoScan || Date.now() < cooldownUntilRef.current) {
        setLockProgress(0);
        return;
      }

      const idx = faceIdxRef.current;
      const face = FACE_ORDER[idx];
      const expectedFace = expectedCube[face];
      const key = detected.join("");
      const exactMatch = detected.every((s, i) => s === expectedFace[i]);

      if (exactMatch) {
        mismatchStreakRef.current = 0;
        matchStreakRef.current += 1;
        const pct = Math.min(100, Math.round((matchStreakRef.current / 3) * 100));
        setLockProgress(pct);
        setLockStatusText(`Matched ${face} face — locking (${pct}%)`);
        if (matchStreakRef.current >= 3) {
          commitFaceAndAdvance(idx, detected);
        }
        return;
      }

      matchStreakRef.current = 0;
      // If user holds a steady face with matching center sticker that differs from expected scramble/solved
      if (detected[4] === face && key === prevStickersKeyRef.current) {
        mismatchStreakRef.current += 1;
        const pct = Math.min(
          100,
          Math.round((mismatchStreakRef.current / 14) * 100)
        );
        setLockProgress(pct);
        setLockStatusText(
          `Pattern differs from Target ${face} — hold steady to submit or adjust cube`
        );
        if (mismatchStreakRef.current >= 14) {
          commitFaceAndAdvance(idx, detected);
        }
      } else {
        mismatchStreakRef.current = 0;
        prevStickersKeyRef.current = key;
        setLockProgress(0);
        setLockStatusText(`Align ${face} face to Target ${face}...`);
      }
    }, 120);

    return () => window.clearInterval(id);
  }, [autoScan, calibration, commitFaceAndAdvance, expectedCube, stream]);

  const allCaptured = FACE_ORDER.every((f) => Boolean(scanned[f]));

  return (
    <div className="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300">
            <Camera className="h-3.5 w-3.5" />
            {mode === "SCRAMBLE"
              ? "Pre-Inspection Scramble Verification"
              : "Post-Solve Verification"}
          </span>
          <h3 className="mt-1 text-base font-semibold text-zinc-100">
            {FACE_SCAN_GUIDES[currentFace].title}
          </h3>
          <p className="text-xs text-zinc-400">
            {FACE_SCAN_GUIDES[currentFace].orientationHint}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoScan((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${
              autoScan
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-zinc-700 bg-zinc-800 text-zinc-400"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            Auto-Scan: {autoScan ? "ON" : "OFF"}
          </button>
          <button
            type="button"
            onClick={onNeedRecalibrate}
            className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Recalibrate
          </button>
        </div>
      </div>

      {rejectionInfo?.message && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200">
          <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
          <span>{rejectionInfo.message}</span>
        </div>
      )}

      {!stream || !calibration ? (
        <div className="rounded-xl border border-dashed border-zinc-700 p-6 text-center">
          <p className="text-sm text-zinc-300">
            Physical camera &amp; color calibration required for Ranked verification.
          </p>
          <button
            type="button"
            onClick={onNeedRecalibrate}
            className="mt-3 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-400"
          >
            Open Camera Setup
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <div className="relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                className="block h-auto w-full"
              />
              <div
                className="pointer-events-none absolute left-1/2 top-1/2 grid -translate-x-1/2 -translate-y-1/2 grid-cols-3 gap-1 rounded-lg border-2 border-emerald-400/80 p-1 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]"
                style={{
                  width: `${GRID_BOX_WIDTH_RATIO * 100}%`,
                  aspectRatio: "1 / 1",
                }}
              >
                {liveStickers.map((faceKey, idx) => (
                  <div
                    key={idx}
                    className="flex items-center justify-center rounded border border-white/40"
                  >
                    <span
                      className="h-4 w-4 rounded-sm border border-black/60 shadow"
                      style={{ backgroundColor: FACE_COLORS[faceKey].hex }}
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 lg:col-span-5">
            <div className="flex items-center justify-around gap-3">
              <div className="flex flex-col items-center gap-1.5">
                <span className="text-[11px] uppercase tracking-wider text-zinc-500">
                  Target ({currentFace})
                </span>
                <FaceMiniGrid
                  stickers={expectedCube[currentFace]}
                  highlightError={rejectionInfo?.mismatchedFaces.includes(currentFace)}
                />
              </div>

              <div className="flex flex-col items-center gap-1.5">
                <span className="text-[11px] uppercase tracking-wider text-zinc-500">
                  Live Read
                </span>
                <FaceMiniGrid stickers={liveStickers} />
              </div>
            </div>

            {autoScan && (
              <div className="space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2.5">
                <p className="text-[11px] text-zinc-300">{lockStatusText}</p>
                <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className="h-full bg-emerald-400 transition-all duration-100"
                    style={{ width: `${lockProgress}%` }}
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-6 gap-1.5">
              {FACE_ORDER.map((face, idx) => {
                const captured = Boolean(scanned[face]);
                const hasMismatch = rejectionInfo?.mismatchedFaces.includes(face);
                const isActive = idx === faceIdx;
                return (
                  <button
                    key={face}
                    type="button"
                    onClick={() => {
                      matchStreakRef.current = 0;
                      mismatchStreakRef.current = 0;
                      setLockProgress(0);
                      setFaceIdx(idx);
                    }}
                    className={`rounded-lg border py-1.5 font-mono text-xs font-semibold transition ${
                      isActive
                        ? "border-emerald-400 bg-emerald-500/20 text-emerald-200"
                        : hasMismatch
                          ? "border-rose-500/60 bg-rose-950/40 text-rose-300"
                          : captured
                            ? "border-emerald-500/30 bg-emerald-950/30 text-emerald-300"
                            : "border-zinc-800 bg-zinc-900 text-zinc-400"
                    }`}
                  >
                    {face} {captured ? "✓" : ""}
                  </button>
                );
              })}
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => commitFaceAndAdvance(faceIdx, liveStickers)}
                className="w-full rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400"
              >
                Capture {currentFace} Manually ({faceIdx + 1}/6)
              </button>

              {allCaptured && (
                <button
                  type="button"
                  onClick={() => onSubmitCube(scanned as CubeState)}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/50 bg-emerald-500/15 px-4 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Verify All 6 Faces with Server
                </button>
              )}

              {mode === "SOLVED" && onAbortDnf && (
                <button
                  type="button"
                  onClick={onAbortDnf}
                  className="w-full rounded-xl border border-rose-500/30 bg-rose-950/20 px-4 py-2 text-xs font-medium text-rose-300 hover:bg-rose-950/40"
                >
                  Cube Not Solved — Claim DNF
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface EvidenceModalProps {
  matchId: string;
  playerNames: Record<string, string>;
  selfClientId: string;
  canReport: boolean;
  initialFlagged: boolean;
  initialFlagReason: string | null;
  onFlagged: (flagReason: string) => void;
  onClose: () => void;
}

export function MatchEvidenceModal({
  matchId,
  playerNames,
  selfClientId,
  canReport,
  initialFlagged,
  initialFlagReason,
  onFlagged,
  onClose,
}: EvidenceModalProps) {
  const [evidences, setEvidences] = useState<MatchEvidenceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [reason, setReason] = useState("Cube not properly scrambled");
  const [details, setDetails] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reportedMsg, setReportedMsg] = useState<string | null>(null);
  const [flagged, setFlagged] = useState(initialFlagged);
  const [flagReason, setFlagReason] = useState(initialFlagReason);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(`/api/evidence?matchId=${encodeURIComponent(matchId)}`, {
          cache: "no-store",
        });
        if (res.ok && active) {
          const data = await res.json();
          setEvidences(data.evidences ?? []);
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [matchId]);

  const handleReport = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reporterClientId: selfClientId,
          reason,
          details,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setFlagged(true);
        setFlagReason(data.flagReason ?? reason);
        setReportedMsg("Match flagged and report recorded.");
        onFlagged(data.flagReason ?? reason);
      } else {
        setReportedMsg(data.error || "Unable to submit report.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl">
        <div className="mb-4 flex items-center justify-between border-b border-zinc-800 pb-3">
          <div>
            <h3 className="text-base font-semibold text-zinc-100">
              Match Evidence &amp; Verification Log
            </h3>
            <p className="font-mono text-xs text-zinc-500">Match ID: {matchId}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {flagged && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200">
            <Flag className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <span className="font-semibold">FLAGGED: </span>
              <span>{flagReason || "Under anti-cheat review"}</span>
            </div>
          </div>
        )}

        {loading ? (
          <p className="py-8 text-center text-sm text-zinc-400">
            Loading camera evidence...
          </p>
        ) : evidences.length === 0 ? (
          <p className="rounded-xl border border-zinc-800 bg-zinc-900/50 py-6 text-center text-sm text-zinc-500">
            No camera clips or snapshots recorded for this match.
          </p>
        ) : (
          <div className="space-y-5">
            {evidences.map((ev) => (
              <div
                key={ev.playerId}
                className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4"
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-zinc-100">
                    {playerNames[ev.playerId] || ev.playerId}
                  </span>
                  <div className="flex items-center gap-2 text-xs">
                    {typeof ev.motionScore === "number" && (
                      <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-zinc-300">
                        Motion: {(ev.motionScore * 100).toFixed(1)}%
                      </span>
                    )}
                    {ev.warnings.length > 0 && (
                      <span className="rounded bg-rose-500/20 px-2 py-0.5 font-mono text-rose-300">
                        {ev.warnings.join(", ")}
                      </span>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {[
                    { label: "Pre-Solve", src: ev.preSolveImg },
                    { label: "At Timer Stop", src: ev.atStopImg },
                    { label: "Post-Solve Verified", src: ev.postSolveImg },
                  ].map((snap) => (
                    <div
                      key={snap.label}
                      className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950"
                    >
                      <p className="border-b border-zinc-800 px-2 py-1 text-[11px] text-zinc-400">
                        {snap.label}
                      </p>
                      {snap.src ? (
                        <img
                          src={snap.src}
                          alt={snap.label}
                          className="h-32 w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-32 items-center justify-center text-xs text-zinc-600">
                          No snapshot
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {ev.clipDataUrl && (
                  <div className="mt-3">
                    <p className="mb-1.5 text-xs font-medium text-zinc-400">
                      Recorded Solve Clip (WebM)
                    </p>
                    <video
                      src={ev.clipDataUrl}
                      controls
                      playsInline
                      className="max-h-60 w-full rounded-lg border border-zinc-800 bg-black"
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {canReport && (
          <form
            onSubmit={handleReport}
            className="mt-5 space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-4"
          >
            <div className="flex items-center gap-2 text-sm font-semibold text-zinc-200">
              <Flag className="h-4 w-4 text-rose-400" />
              Report Suspected Cheating
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
              >
                <option value="Cube not properly scrambled">
                  Cube not properly scrambled
                </option>
                <option value="Cube swapped or solved off-camera">
                  Cube swapped or solved off-camera
                </option>
                <option value="Virtual camera / pre-recorded video">
                  Virtual camera / pre-recorded video
                </option>
                <option value="Impossible solve time vs skill">
                  Impossible solve time vs skill
                </option>
              </select>
              <input
                type="text"
                value={details}
                onChange={(e) => setDetails(e.target.value)}
                maxLength={200}
                placeholder="Optional note..."
                className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-200"
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-zinc-400">{reportedMsg ?? ""}</span>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-lg bg-rose-500 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50"
              >
                {submitting ? "Submitting..." : "Submit Report"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
