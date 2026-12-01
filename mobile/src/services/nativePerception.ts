import { API_BASE_URL } from '../config/api';
import type { CapturePhotoResult } from '../perception/contracts';
import {
  capturePhotoFromCameraViaBridge,
  getPerceptionCapabilities,
  resolvePerceptionReadiness,
  saveReportFileViaBridge,
} from './nativePerceptionBridge';

export type { CapturePhotoResult };
export { getPerceptionCapabilities, resolvePerceptionReadiness };

/**
 * Save report content (e.g. CSV or TXT) to device storage and present the native share sheet.
 */
export async function saveReportFile(
  fileName: string,
  content: string,
  mimeType: string = 'text/csv'
): Promise<string> {
  return await saveReportFileViaBridge(fileName, content, mimeType);
}

/**
 * Capture a cropped/centered profile photo directly from the active camera session in memory.
 */
export async function capturePhotoFromCamera(viewTag: number): Promise<CapturePhotoResult> {
  return await capturePhotoFromCameraViaBridge(viewTag);
}

/**
 * Upload a profile photograph to the backend for a specific user ID.
 */
export async function uploadProfilePhoto(
  userId: string,
  base64Jpg: string,
  token?: string | null
): Promise<{ photo_url: string }> {
  const url = `${API_BASE_URL}/api/v1/users/${userId}/profile-photo`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ photo_base64: base64Jpg }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Profile photo upload failed (${res.status}): ${errText}`);
  }

  return await res.json();
}

/** Upload a full-resolution photo captured by react-native-vision-camera. */
export async function uploadProfilePhotoFile(
  userId: string,
  photoPath: string,
  token?: string | null
): Promise<{ photo_url: string }> {
  const photoUri = photoPath.startsWith('file://') ? photoPath : `file://${photoPath}`;
  const form = new FormData();
  form.append('file', {
    uri: photoUri,
    name: 'profile-photo.jpg',
    type: 'image/jpeg',
  } as any);

  const res = await fetch(`${API_BASE_URL}/api/v1/users/${userId}/profile-photo`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: form,
  });
  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`Profile photo upload failed (${res.status}): ${errorBody}`);
  }
  return await res.json();
}

/**
 * Get the public/authenticated URL for a user's profile photograph.
 */
export function getProfilePhotoUrl(userId: string): string {
  return `${API_BASE_URL}/api/v1/users/${userId}/profile-photo`;
}
