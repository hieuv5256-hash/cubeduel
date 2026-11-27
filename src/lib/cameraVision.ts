// d:\Project\cubeduel\src\lib\cameraVision.ts — Browser WebRTC camera check, virtual cam filter, CIELAB calibration & 3x3 scanner

import { isVirtualCameraLabel } from "./anticheat";
import { FACE_ORDER } from "./cube";
import type { FaceKey } from "./types";

export interface LabColor {
  L: number;
  a: number;
  b: number;
}

export interface CalibratedColorSample {
  face: FaceKey;
  rgb: [number, number, number];
  lab: LabColor;
}

export type CubeCalibrationMap = Record<FaceKey, CalibratedColorSample>;

export const CALIBRATION_STORAGE_KEY = "cubeduel_camera_calibration_v1";

export const GRID_BOX_WIDTH_RATIO = 0.44;

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
  blocked: boolean;
}

/**
 * Lists video input devices and marks known virtual cameras as blocked.
 */
export async function listCameraDevices(): Promise<CameraDeviceOption[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((d) => d.kind === "videoinput")
    .map((d, idx) => {
      const label = d.label || `Camera ${idx + 1}`;
      return {
        deviceId: d.deviceId,
        label,
        blocked: isVirtualCameraLabel(label),
      };
    });
}

/**
 * Opens a physical camera stream via MediaDevices and immediately rejects virtual cameras.
 */
export async function openVerifiedCameraStream(
  deviceId?: string
): Promise<{ stream: MediaStream; label: string }> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Camera API (getUserMedia) is not supported in this browser.");
  }

  const videoConstraints: MediaTrackConstraints = deviceId
    ? {
        deviceId: { exact: deviceId },
        width: { ideal: 640 },
        height: { ideal: 480 },
      }
    : {
        facingMode: { ideal: "environment" },
        width: { ideal: 640 },
        height: { ideal: 480 },
      };

  const stream = await navigator.mediaDevices.getUserMedia({
    video: videoConstraints,
    audio: false,
  });

  const track = stream.getVideoTracks()[0];
  if (!track || track.readyState !== "live") {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error("Camera video track is not live.");
  }

  const label = track.label || "Camera";
  if (isVirtualCameraLabel(label)) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error(
      `Virtual camera blocked ("${label}"). Please use a real physical webcam or phone camera.`
    );
  }

  return { stream, label };
}

/**
 * Converts sRGB [0..255] to CIE L*a*b* for lighting-resilient color matching.
 */
export function rgbToLab(r: number, g: number, b: number): LabColor {
  const sr = r / 255;
  const sg = g / 255;
  const sb = b / 255;

  const lin = (c: number) =>
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

  const rl = lin(sr);
  const gl = lin(sg);
  const bl = lin(sb);

  // D65 reference white
  const x = (rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375) / 0.95047;
  const y = (rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750) / 1.0;
  const z = (rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041) / 1.08883;

  const f = (t: number) =>
    t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;

  const fx = f(x);
  const fy = f(y);
  const fz = f(z);

  return {
    L: 116 * fy - 16,
    a: 500 * (fx - fy),
    b: 200 * (fy - fz),
  };
}

export function labDistance(c1: LabColor, c2: LabColor): number {
  const dL = c1.L - c2.L;
  const da = c1.a - c2.a;
  const db = c1.b - c2.b;
  return Math.sqrt(dL * dL + da * da + db * db);
}

/**
 * Samples average RGB for each of the 9 cells inside the centered 3x3 ROI square.
 */
export function sampleGridRgbFromVideo(
  video: HTMLVideoElement,
  scratchCanvas: HTMLCanvasElement
): [number, number, number][] | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) return null;

  scratchCanvas.width = vw;
  scratchCanvas.height = vh;
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, vw, vh);

  const side = Math.min(vw * GRID_BOX_WIDTH_RATIO, vh * 0.85);
  const startX = (vw - side) / 2;
  const startY = (vh - side) / 2;
  const cell = side / 3;
  const patchRadius = Math.max(2, Math.floor(cell * 0.16));

  const results: [number, number, number][] = [];

  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const cx = Math.round(startX + (col + 0.5) * cell);
      const cy = Math.round(startY + (row + 0.5) * cell);
      const px = Math.max(0, cx - patchRadius);
      const py = Math.max(0, cy - patchRadius);
      const pw = Math.min(vw - px, patchRadius * 2 + 1);
      const ph = Math.min(vh - py, patchRadius * 2 + 1);

      const img = ctx.getImageData(px, py, pw, ph).data;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      const count = img.length / 4;

      for (let i = 0; i < img.length; i += 4) {
        rSum += img[i];
        gSum += img[i + 1];
        bSum += img[i + 2];
      }

      results.push([
        Math.round(rSum / Math.max(1, count)),
        Math.round(gSum / Math.max(1, count)),
        Math.round(bSum / Math.max(1, count)),
      ]);
    }
  }

  return results;
}

export function classifyRgbToFace(
  rgb: [number, number, number],
  calibration: CubeCalibrationMap
): FaceKey {
  const sampleLab = rgbToLab(rgb[0], rgb[1], rgb[2]);
  let bestFace: FaceKey = "U";
  let bestDist = Number.POSITIVE_INFINITY;

  for (const face of FACE_ORDER) {
    const ref = calibration[face];
    if (!ref) continue;
    const dist = labDistance(sampleLab, ref.lab);
    if (dist < bestDist) {
      bestDist = dist;
      bestFace = face;
    }
  }

  return bestFace;
}

export function classifyGridStickers(
  gridRgb: [number, number, number][],
  calibration: CubeCalibrationMap
): FaceKey[] {
  return gridRgb.map((rgb) => classifyRgbToFace(rgb, calibration));
}

export function loadStoredCalibration(): CubeCalibrationMap | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CALIBRATION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CubeCalibrationMap>;
    for (const face of FACE_ORDER) {
      if (!parsed[face] || !parsed[face]?.lab || !parsed[face]?.rgb) {
        return null;
      }
    }
    return parsed as CubeCalibrationMap;
  } catch {
    return null;
  }
}

export function saveCalibration(map: CubeCalibrationMap): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(CALIBRATION_STORAGE_KEY, JSON.stringify(map));
}

/**
 * Captures a compact downscaled JPEG data URL (max width 400px) from the live video element.
 */
export function captureJpegDataUrl(
  video: HTMLVideoElement,
  maxWidth = 400,
  quality = 0.65
): string | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) return null;

  const scale = Math.min(1, maxWidth / vw);
  const w = Math.round(vw * scale);
  const h = Math.round(vh * scale);

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", quality);
}

/**
 * Samples a tiny 32x24 grayscale buffer and returns normalized pixel motion diff [0..1]
 * relative to the previous frame buffer.
 */
export function sampleMotionFrame(
  video: HTMLVideoElement,
  motionCanvas: HTMLCanvasElement,
  prevLuma: Uint8Array | null
): { luma: Uint8Array; motionScore: number } | null {
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
    return null;
  }
  const w = 32;
  const h = 24;
  motionCanvas.width = w;
  motionCanvas.height = h;
  const ctx = motionCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const luma = new Uint8Array(w * h);

  let diffSum = 0;
  for (let i = 0; i < luma.length; i++) {
    const px = i * 4;
    const val = Math.round(
      0.299 * data[px] + 0.587 * data[px + 1] + 0.114 * data[px + 2]
    );
    luma[i] = val;
    if (prevLuma) {
      diffSum += Math.abs(val - prevLuma[i]);
    }
  }

  const motionScore = prevLuma ? diffSum / (luma.length * 255) : 0;
  return { luma, motionScore };
}
